/**
 * The one network-shaped abstraction in the remote transport.
 *
 * `RemoteTransport` never imports HTTP, WebSocket, WebRTC or any relay code:
 * it only sees `connect` / `request` / `subscribe` / `close`. That keeps the
 * loopback prototype and the relay client interchangeable.
 *
 * @module dsh-paseo/server/transport/remote/channel
 */
import type { RemoteServerFrame } from "./protocol";

export type RemoteFrameListener = (frame: RemoteServerFrame) => void;

export interface RemoteChannel {
  /** Whether the carrier currently has a live connection. */
  readonly connected: boolean;

  /** Open the carrier. Idempotent; rejects with a `RemoteProtocolError` shape. */
  connect(): Promise<void>;

  /** One request/response call. */
  request<TResult = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<TResult>;

  /** Subscribe to pushed frames; returns the unsubscribe handle. */
  subscribe(listener: RemoteFrameListener): () => void;

  /** Drop the connection but keep this channel usable for a later `connect()`. */
  disconnect(): void;

  /** Release the carrier. Never kills a host session by itself. */
  close(): void;
}
