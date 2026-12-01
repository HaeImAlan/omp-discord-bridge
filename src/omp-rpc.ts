import type { Subprocess } from "bun";
import { isRecord, type Rec } from "./guards";

/** One decoded stdout frame from `omp --mode rpc`. Shapes: omp docs `rpc.md`. */
export type Frame = Rec & { type: string };

function toFrame(value: unknown): Frame | null {
	return isRecord(value) && typeof value.type === "string" ? (value as Frame) : null;
}

export interface RpcResponse {
	type: "response";
	id?: string;
	command: string;
	success: boolean;
	data?: unknown;
	error?: string;
	code?: string;
}

interface Pending {
	resolve: (r: RpcResponse) => void;
	reject: (e: Error) => void;
}

interface ChunkState {
	id: string;
	count: number;
	byteLength: number;
	parts: Uint8Array[];
}

const STDERR_TAIL_BYTES = 4096;

/**
 * Minimal client for omp's JSONL RPC mode: request/response correlation,
 * protocol v2 negotiation, and `rpc_chunk` reassembly. Everything that is not
 * a response to one of our requests goes to `onFrame`.
 */
export class OmpRpc {
	onFrame: (frame: Frame) => void = () => {};
	readonly exited: Promise<number>;
	private readonly proc: Subprocess<"pipe", "pipe", "pipe">;
	private readonly pending = new Map<string, Pending>();
	private readonly ready: Promise<Frame>;
	private readonly resolveReady: (f: Frame) => void;
	private seq = 0;
	private chunk: ChunkState | null = null;
	private stderr = "";
	private closed = false;

	constructor(opts: { bin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }) {
		const { promise, resolve } = Promise.withResolvers<Frame>();
		this.ready = promise;
		this.resolveReady = resolve;
		this.proc = Bun.spawn([opts.bin, ...opts.args], {
			cwd: opts.cwd,
			env: opts.env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		void this.readStdout();
		void this.readStderr();
		this.exited = this.proc.exited.then(code => {
			this.closed = true;
			const err = new Error(`omp exited with code ${code}`);
			for (const p of this.pending.values()) p.reject(err);
			this.pending.clear();
			return code;
		});
	}

	get stderrTail(): string {
		return this.stderr;
	}

	/** Waits for the ready frame and upgrades to protocol v2 when offered. */
	async start(): Promise<void> {
		const ready = await Promise.race([
			this.ready,
			this.exited.then(code => {
				throw new Error(`omp exited with code ${code} before ready${this.stderr ? `:\n${this.stderr}` : ""}`);
			}),
		]);
		if (Array.isArray(ready.supportedProtocolVersions) && ready.supportedProtocolVersions.includes(2)) {
			await this.request({ type: "negotiate_protocol", protocolVersion: 2 });
		}
	}

	request(command: Record<string, unknown> & { type: string }): Promise<RpcResponse> {
		if (this.closed) return Promise.reject(new Error("omp process is not running"));
		const id = `b${++this.seq}`;
		const { promise, resolve, reject } = Promise.withResolvers<RpcResponse>();
		this.pending.set(id, { resolve, reject });
		this.write({ ...command, id });
		return promise;
	}

	/** Fire-and-forget frame (extension UI responses). */
	send(frame: Record<string, unknown>): void {
		if (!this.closed) this.write(frame);
	}

	/** Graceful shutdown: omp drains and exits when stdin closes. */
	close(): void {
		if (this.closed) return;
		try {
			this.proc.stdin.end();
		} catch {
			// already closed
		}
	}

	kill(): void {
		this.proc.kill();
	}

	private write(frame: Record<string, unknown>): void {
		this.proc.stdin.write(`${JSON.stringify(frame)}\n`);
		this.proc.stdin.flush();
	}

	private async readStdout(): Promise<void> {
		const decoder = new TextDecoder();
		let buf = "";
		for await (const bytes of this.proc.stdout) {
			buf += decoder.decode(bytes, { stream: true });
			let nl: number;
			while ((nl = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (line) this.handleLine(line);
			}
		}
	}

	private async readStderr(): Promise<void> {
		const decoder = new TextDecoder();
		for await (const bytes of this.proc.stderr) {
			this.stderr = (this.stderr + decoder.decode(bytes, { stream: true })).slice(-STDERR_TAIL_BYTES);
		}
	}

	private handleLine(line: string): void {
		let frame: Frame | null = null;
		try {
			frame = toFrame(JSON.parse(line));
		} catch {
			// reported below
		}
		if (!frame) {
			console.warn("[omp-rpc] unparseable stdout line:", line.slice(0, 200));
			return;
		}
		if (frame.type === "rpc_chunk") {
			const whole = this.reassemble(frame);
			if (whole) this.dispatch(whole);
			return;
		}
		this.dispatch(frame);
	}

	private dispatch(frame: Frame): void {
		if (frame.type === "ready") {
			this.resolveReady(frame);
			return;
		}
		if (frame.type === "response" && typeof frame.id === "string") {
			const pending = this.pending.get(frame.id);
			if (pending) {
				this.pending.delete(frame.id);
				pending.resolve({
					type: "response",
					id: frame.id,
					command: typeof frame.command === "string" ? frame.command : "unknown",
					success: frame.success === true,
					data: frame.data,
					error: typeof frame.error === "string" ? frame.error : undefined,
					code: typeof frame.code === "string" ? frame.code : undefined,
				});
				return;
			}
		}
		this.onFrame(frame);
	}

	private reassemble(frame: Frame): Frame | null {
		const { chunkId, index, count, byteLength, data } = frame;
		if (
			typeof chunkId !== "string" ||
			typeof index !== "number" ||
			typeof count !== "number" ||
			typeof byteLength !== "number" ||
			typeof data !== "string"
		) {
			console.warn("[omp-rpc] malformed rpc_chunk frame");
			this.chunk = null;
			return null;
		}
		if (index === 0) {
			this.chunk = { id: chunkId, count, byteLength, parts: [] };
		}
		const state = this.chunk;
		if (!state || state.id !== chunkId || state.count !== count || state.parts.length !== index) {
			console.warn("[omp-rpc] dropping interrupted rpc_chunk sequence", chunkId);
			this.chunk = null;
			return null;
		}
		state.parts.push(Buffer.from(data, "base64"));
		if (state.parts.length < state.count) return null;
		this.chunk = null;
		const bytes = Buffer.concat(state.parts);
		if (bytes.length !== state.byteLength) {
			console.warn("[omp-rpc] rpc_chunk byte length mismatch", chunkId);
			return null;
		}
		try {
			return toFrame(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
		} catch {
			console.warn("[omp-rpc] invalid reassembled frame", chunkId);
			return null;
		}
	}
}
