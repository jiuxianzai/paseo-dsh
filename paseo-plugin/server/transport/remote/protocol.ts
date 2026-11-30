/**
 * Wire vocabulary of the remote transport.
 *
 * The channel is deliberately dumb: it carries one request/response call and a
 * server frame stream. Everything above it (session open, prompt, cancel) is
 * plain method names plus JSON data, so the same transport can later run over
 * a loopback HTTP gateway or the ds-harness-remote relay without changes.
 *
 * @module dsh-paseo/server/transport/remote/protocol
 */
import type {
  DshApprovalRequest,
  DshAssistantFrame,
  DshAssistantStream,
  DshCommand,
  DshQuestionRequest,
  DshSessionEvent,
  DshStatusEvent,
} from "../contract";
import type { HarnessCapabilities } from "../contract";

export const REMOTE_PROTOCOL_VERSION = 1;

/**
 * Prefix of the request id this transport sends with `session/prompt`.
 *
 * DSH copies it into the durable user message as `source.rpcId`, which is the
 * only marker that tells a turn Paseo started from one the user typed in the
 * DSH app. The import sync reads it back to decide whether a stored message
 * still needs a row on the Paseo side.
 */
export const REMOTE_REQUEST_ID_PREFIX = "paseo-";

/** Method names accepted by both sides. Keep them stable; versions gate them. */
export const REMOTE_METHODS = {
  hello: "hello",
  sessionOpen: "session/open",
  sessionClose: "session/close",
  sessionPrompt: "session/prompt",
  sessionCancel: "session/cancel",
  sessionHistory: "session/history",
  sessionSelectModel: "session/select-model",
  sessionAnswer: "session/answer",
  sessionApproval: "session/approval",
  sessionRewind: "session/rewind",
  sessionCurrentSeq: "session/current-seq",
  sessionStatus: "session/status",
} as const;

export type RemoteMethod = (typeof REMOTE_METHODS)[keyof typeof REMOTE_METHODS];

export interface RemoteHelloRequest {
  protocolVersion: number;
  client: { name: string; version?: string };
}

export interface RemoteHelloResult {
  protocolVersion: number;
  capabilities?: Partial<HarnessCapabilities>;
  host?: { id?: string; version?: string };
}

export interface RemoteSessionOpenRequest {
  sessionId: string;
  cwd: string;
  /**
   * Route to pin on the first open. Omitted when reconnecting: the host resumes
   * the session and keeps the model/preset the user already selected.
   */
  provider?: string;
  model?: string;
  reasoningEffort?: string | null;
  mode?: string;
  preset?: string;
  workspaceId?: string;
  systemPrompt?: string;
  toolPolicy?: unknown;
  mcpServers?: unknown;
}

/**
 * What `session/open` answers.
 *
 * `commands` carries the session's slash menu — the user-invocable skills the
 * host resolved for the Agent it just composed. It rides the open reply instead
 * of a dedicated call because the list is read once per open, and a host that
 * predates the field simply omits it.
 */
export interface RemoteSessionOpenResult {
  sessionId: string;
  commands?: DshCommand[];
}

/** One frame the host pushes after `session/open`. */
export type RemoteServerFrame =
  | { type: "event"; payload: DshSessionEvent }
  | { type: "status"; payload: DshStatusEvent }
  | { type: "child"; payload: Omit<DshStatusEvent, "status"> }
  | { type: "assistant"; frame: DshAssistantFrame; payload?: DshAssistantStream }
  | { type: "question"; requestId: string; request: DshQuestionRequest }
  | { type: "approval"; requestId: string; request: DshApprovalRequest }
  | { type: "request-cancelled"; requestId: string }
  | { type: "protocol-error"; message: string };

export type RemoteErrorCode =
  | "REMOTE_UNREACHABLE"
  | "REMOTE_AUTH_REQUIRED"
  | "REMOTE_PROTOCOL_MISMATCH"
  | "SESSION_NOT_FOUND"
  | "SESSION_LOCKED"
  | "UNSUPPORTED_CAPABILITY"
  | "HOST_UNAVAILABLE";

export class RemoteProtocolError extends Error {
  constructor(
    readonly code: RemoteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RemoteProtocolError";
  }
}
