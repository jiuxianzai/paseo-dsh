/**
 * The transport contract every DSH runtime binding implements.
 *
 * `DshSession` and the Paseo provider must not know whether the runtime is a
 * child process (`stdio`) or a shared DSH Host (`remote`). This file is that
 * boundary: capability bits declare what a transport can really do, and the
 * method set mirrors `DshProcess` one-for-one so the stdio adapter is a pure
 * forwarder.
 *
 * Dependency rule: this module must not import `@getpaseo/plugin`. It only
 * depends on the DSH frame vocabulary in `../dsh-process`.
 *
 * @module dsh-paseo/server/transport/contract
 */
import type {
  DshActivity,
  DshAnswer,
  DshApprovalRequest,
  DshAssistantFrame,
  DshAssistantStream,
  DshCatalog,
  DshCommand,
  DshProcessOptions,
  DshQuestionRequest,
  DshSessionEvent,
  DshStatusEvent,
  DshUsage,
} from "../dsh-process";

export type HarnessTransportKind = "stdio" | "remote";

/**
 * What one transport can actually provide. Consumers read these bits to hide
 * or disable controls instead of discovering a missing feature at call time.
 */
export interface HarnessCapabilities {
  catalog: boolean;
  commands: boolean;
  permission: boolean;
  presets: boolean;
  history: boolean;
  rewind: boolean;
  closeChild: boolean;
  usage: boolean;
  question: boolean;
  steering: boolean;
  images: boolean;
  plan: boolean;
}

/** The bridge supports every capability this plugin knows about. */
export const FULL_CAPABILITIES: Readonly<HarnessCapabilities> = Object.freeze({
  catalog: true,
  commands: true,
  permission: true,
  presets: true,
  history: true,
  rewind: true,
  closeChild: true,
  usage: true,
  question: true,
  steering: true,
  images: true,
  plan: true,
});

/** Constructor input shared by every transport (same as one `DshProcess`). */
export type HarnessTransportOptions = DshProcessOptions;

/**
 * One runtime binding for one Paseo session.
 *
 * Method names and shapes intentionally match `DshProcess`; the only additions
 * are `kind` and `capabilities`.
 */
export interface HarnessTransport {
  readonly kind: HarnessTransportKind;
  readonly capabilities: Readonly<HarnessCapabilities>;

  /** Connect (or spawn) and make the session usable. Idempotent. */
  start(): Promise<void>;

  /** Read the provider/model catalog without creating an agent. */
  catalog(): Promise<DshCatalog>;

  /** List the session's commands and user-invocable skills. */
  commands(): Promise<DshCommand[]>;

  /** Execute one registered slash command. */
  runCommand(name: string, args: string): Promise<{ kind: "success" | "error"; text?: string }>;

  /** Read the current permission preset and the switchable ones. */
  permission(): Promise<{
    available: boolean;
    current: string | null;
    presets: string[];
    presetDetails?: Array<{ value: string; name: string; description?: string }>;
  }>;

  /** Read the current context occupancy. */
  usage(): Promise<DshUsage>;

  /**
   * DSH work still running inside the host, checked before Paseo releases an
   * idle runtime. Optional: a transport that cannot answer makes the session
   * conservative (never released automatically) rather than risking a kill.
   */
  activity?(sessionId: string): Promise<DshActivity[]>;

  /** Send one prompt; resolves when accepted, not when the turn ends. */
  prompt(
    text: string,
    contentBlocks?: unknown[],
    delivery?: "auto" | "steer",
    sessionId?: string,
  ): Promise<{ disposition?: "started" | "steered" | "unavailable"; messageId?: string; seq?: number }>;

  /** Fork the session at a durable event boundary. */
  rewind(seq: number): Promise<{ sessionId: string }>;

  /** The session's next event seq. */
  currentSeq(): Promise<number>;

  /** Cancel the running turn while keeping the session usable. */
  cancel(sessionId?: string): Promise<void>;

  /** Release one native child session. */
  closeChild(sessionId: string): Promise<void>;

  /** Select plan mode and return the committed state. */
  setPlan(active: boolean): Promise<{ active: boolean; pending: boolean; outcome?: string }>;

  /** Read the committed plan state. */
  getPlan(): Promise<{ active: boolean; pending: boolean; available: boolean }>;

  /** Switch model and/or reasoning effort on the live agent. */
  setConfig(changes: {
    model?: string;
    provider?: string;
    reasoningEffort?: string | null;
    preset?: string;
  }): Promise<{ provider: string; model: string; reasoningEffort: string | null; preset?: string | null }>;

  /** List the profile's agent presets and the one this session runs. */
  presets(): Promise<{
    available: boolean;
    presets: Array<{ id: string; name?: string; description?: string; broken?: string }>;
    current: string | null;
    default: string | null;
  }>;

  /** List DSH sessions a user could import into Paseo. */
  sessions(options?: { query?: string; cwd?: string; limit?: number }): Promise<
    Array<{ sessionId: string; cwd?: string; title?: string; preview?: string; updatedAt?: string }>
  >;

  /** Read this session's stored event log. */
  history(): Promise<Array<{ type: string; seq?: number; time?: number; data: unknown }>>;

  /** Dispose the runtime side cleanly. */
  shutdown(): Promise<void>;

  /** Terminate the local carrier without a protocol shutdown. */
  kill(): void;
}

/** A transport was asked for a capability it declared it does not have. */
export class UnsupportedTransportCapabilityError extends Error {
  constructor(
    readonly capability: keyof HarnessCapabilities,
    readonly transport: HarnessTransportKind,
  ) {
    super(`${transport} transport does not support ${capability}`);
    this.name = "UnsupportedTransportCapabilityError";
  }
}

/** Re-export the frame vocabulary so transport implementations stay one-import. */
export type {
  DshAnswer,
  DshApprovalRequest,
  DshAssistantFrame,
  DshAssistantStream,
  DshCatalog,
  DshCommand,
  DshQuestionRequest,
  DshSessionEvent,
  DshStatusEvent,
  DshUsage,
};
