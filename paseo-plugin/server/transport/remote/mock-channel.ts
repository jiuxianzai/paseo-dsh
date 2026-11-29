/**
 * In-memory channel for the spike and the contract tests.
 *
 * It behaves like a well-formed host: answers `hello` and `session/open`,
 * records every request, and lets a test push server frames.
 *
 * @module dsh-paseo/server/transport/remote/mock-channel
 */
import type { DshCommand } from "../../dsh-process";
import type { RemoteChannel, RemoteFrameListener } from "./channel";
import { REMOTE_METHODS, REMOTE_PROTOCOL_VERSION, type RemoteServerFrame } from "./protocol";

export interface MockRemoteOptions {
  protocolVersion?: number;
  capabilities?: Record<string, boolean>;
  /** Slash menu this mock host reports from `session/open`. */
  openCommands?: DshCommand[];
  /** Status this mock host reports from `session/status`; omitted = unknown. */
  sessionStatus?: "running" | "idle";
}

export class MockRemoteChannel implements RemoteChannel {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  #listeners = new Set<RemoteFrameListener>();
  #connected = false;
  #closed = false;
  readonly #options: MockRemoteOptions;

  constructor(options: MockRemoteOptions = {}) {
    this.#options = options;
  }

  get connected(): boolean {
    return this.#connected;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async connect(): Promise<void> {
    if (this.#closed) throw new Error("mock channel is closed");
    this.#connected = true;
  }

  async request<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
    if (!this.#connected || this.#closed) throw new Error("mock channel is not connected");
    this.requests.push({ method, params });
    if (method === REMOTE_METHODS.hello) {
      return {
        protocolVersion: this.#options.protocolVersion ?? REMOTE_PROTOCOL_VERSION,
        ...(this.#options.capabilities === undefined ? {} : { capabilities: this.#options.capabilities }),
        host: { id: "mock-host", version: "0.0.0" },
      } as TResult;
    }
    if (method === REMOTE_METHODS.sessionOpen) {
      return {
        sessionId: "mock-session",
        ...(this.#options.openCommands === undefined ? {} : { commands: this.#options.openCommands }),
      } as TResult;
    }
    if (method === REMOTE_METHODS.sessionHistory) {
      return { events: [] } as TResult;
    }
    if (method === REMOTE_METHODS.sessionRewind) {
      return { sessionId: "mock-fork" } as TResult;
    }
    if (method === REMOTE_METHODS.sessionCurrentSeq) {
      return { seq: 42 } as TResult;
    }
    if (method === REMOTE_METHODS.sessionStatus) {
      return { status: this.#options.sessionStatus ?? "unknown" } as TResult;
    }
    return {} as TResult;
  }

  subscribe(listener: RemoteFrameListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  close(): void {
    this.#closed = true;
    this.#connected = false;
    this.#listeners.clear();
  }

  disconnect(): void {
    this.#connected = false;
  }

  /** Push one server frame to every subscriber. */
  push(frame: RemoteServerFrame): void {
    for (const listener of [...this.#listeners]) listener(frame);
  }

  /** The params of the last request for one method. */
  lastParams(method: string): unknown {
    for (let index = this.requests.length - 1; index >= 0; index -= 1) {
      const entry = this.requests[index]!;
      if (entry.method === method) return entry.params;
    }
    return undefined;
  }
}
