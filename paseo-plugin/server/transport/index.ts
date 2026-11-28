/**
 * Transport factory: the one place that knows which binding to build.
 *
 * `stdio` is the default and keeps today's behaviour. `remote` requires a
 * channel because network setup belongs to the caller (loopback gateway or
 * relay), not to the session layer.
 *
 * @module dsh-paseo/server/transport
 */
import type { HarnessTransport, HarnessTransportKind, HarnessTransportOptions } from "./contract";
import type { RemoteChannel } from "./remote/channel";
import { RemoteTransport } from "./remote/transport";
import { StdioTransport } from "./stdio";

export interface CreateTransportOptions {
  /** Channel required for `kind: "remote"`; ignored for `stdio`. */
  channel?: RemoteChannel;
}

/** Resolve a configured kind to a transport instance. */
export function createTransport(
  kind: HarnessTransportKind,
  options: HarnessTransportOptions,
  dependencies: CreateTransportOptions = {},
): HarnessTransport {
  if (kind === "stdio") return new StdioTransport(options);
  if (kind === "remote") {
    if (dependencies.channel === undefined) {
      throw new Error('transport kind "remote" requires a RemoteChannel');
    }
    return new RemoteTransport(options, dependencies.channel);
  }
  throw new Error(`unknown transport kind: ${String(kind)}`);
}

export { StdioTransport } from "./stdio";
export { RemoteTransport } from "./remote/transport";
export { MockRemoteChannel } from "./remote/mock-channel";
export { UnixSocketChannel } from "./remote/unix-socket-channel";
export { UnsupportedTransportCapabilityError } from "./contract";
export type { HarnessCapabilities, HarnessTransport, HarnessTransportKind, HarnessTransportOptions } from "./contract";
export type { RemoteChannel } from "./remote/channel";
export type { RemoteServerFrame } from "./remote/protocol";
