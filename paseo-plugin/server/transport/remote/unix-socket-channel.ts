/**
 * Unix-socket carrier for the remote transport.
 *
 * The Host side (`dsh-paseo-host`) listens on
 * `<DSH_HOME>/paseo-remote.sock` with mode 0600. This carrier speaks the same
 * newline-delimited JSON protocol as `RemoteTransport` expects, so no HTTP,
 * WebRTC or pairing is involved.
 *
 * @module dsh-paseo/server/transport/remote/unix-socket-channel
 */
import { connect, type Socket } from "node:net";
import type { RemoteChannel, RemoteFrameListener } from "./channel";
import type { RemoteServerFrame } from "./protocol";

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class UnixSocketChannel implements RemoteChannel {
  readonly #socketPath: string;
  readonly #timeoutMs: number;
  #socket: Socket | undefined;
  #buffer = "";
  #nextId = 1;
  #closed = false;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #listeners = new Set<RemoteFrameListener>();

  constructor(socketPath: string, timeoutMs = 60_000) {
    this.#socketPath = socketPath;
    this.#timeoutMs = timeoutMs;
  }

  /** Whether a usable socket is present; a dead peer clears it. */
  get connected(): boolean {
    return this.#closed === false && this.#socket !== undefined;
  }

  connect(): Promise<void> {
    if (this.#socket !== undefined) return Promise.resolve();
    if (this.#closed) return Promise.reject(new Error("remote channel is closed"));
    return new Promise((resolve, reject) => {
      const socket = connect(this.#socketPath);
      const onError = (error: Error): void => {
        socket.destroy();
        reject(error);
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        this.#socket = socket;
        socket.setEncoding("utf8");
        socket.on("data", chunk => this.#consume(String(chunk)));
        socket.on("error", error => {
          this.#socket = undefined;
          this.#failAll(error);
        });
        socket.on("close", () => {
          this.#socket = undefined;
          this.#failAll(new Error("remote host socket closed"));
        });
        resolve();
      });
    });
  }

  request<TResult = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<TResult> {
    const socket = this.#socket;
    if (socket === undefined || this.#closed) {
      return Promise.reject(new Error("remote channel is not connected"));
    }
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
    const id = String(this.#nextId);
    this.#nextId += 1;
    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`remote request timed out: ${method}`));
      }, this.#timeoutMs);
      this.#pending.set(id, {
        resolve: value => resolve(value as TResult),
        reject,
        timer,
      });
      const onAbort = (): void => {
        const pending = this.#pending.get(id);
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        this.#pending.delete(id);
        reject(signal?.reason ?? new Error("aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        socket.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  subscribe(listener: RemoteFrameListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Drop the current connection so the next `connect()` opens a fresh one.
   *
   * Desktop restarts kill the host process behind this unix socket; the old
   * socket stays writable long enough to swallow a request, which used to hang
   * a Paseo session for the full request timeout. Transport calls this before
   * reconnecting.
   */
  disconnect(message = "remote channel disconnected"): void {
    this.#failAll(new Error(message));
    try {
      this.#socket?.end();
    } catch {
      /* already closed */
    }
    this.#socket = undefined;
    this.#buffer = "";
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.disconnect("remote channel closed");
  }

  #consume(chunk: string): void {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line !== "") this.#onMessage(line);
      newline = this.#buffer.indexOf("\n");
    }
  }

  #onMessage(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message === null || typeof message !== "object") return;
    const record = message as Record<string, unknown>;
    if (typeof record.id === "string") {
      const pending = this.#pending.get(record.id);
      if (pending === undefined) return;
      this.#pending.delete(record.id);
      clearTimeout(pending.timer);
      if (record.error !== undefined) {
        const error = record.error as { code?: unknown; message?: unknown };
        pending.reject(new Error(typeof error.message === "string" ? error.message : "remote request failed"));
      } else {
        pending.resolve(record.result);
      }
      return;
    }
    if (record.frame !== undefined) {
      for (const listener of [...this.#listeners]) listener(record.frame as RemoteServerFrame);
    }
  }

  #failAll(error: Error): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(id);
    }
  }
}
