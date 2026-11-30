/**
 * A `HarnessTransport` backed by a shared DSH Host.
 *
 * The transport owns the session subscription, not the session itself:
 * `shutdown()` releases the follow stream and calls `session/close`, so a host
 * session survives a Paseo reconnect. That is the whole point of the remote
 * mode — the DSH desktop process stays the single live owner.
 *
 * @module dsh-paseo/server/transport/remote/transport
 */
import { randomUUID } from "node:crypto";
import {
  UnsupportedTransportCapabilityError,
  type HarnessCapabilities,
  type HarnessTransport,
  type HarnessTransportKind,
  type HarnessTransportOptions,
} from "../contract";
import type { DshCommand } from "../../dsh-process";
import type { RemoteChannel } from "./channel";
import {
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_REQUEST_ID_PREFIX,
  RemoteProtocolError,
  type RemoteHelloResult,
  type RemoteServerFrame,
  type RemoteSessionOpenRequest,
  type RemoteSessionOpenResult,
} from "./protocol";

/**
 * When to read the status snapshot after a session opens.
 *
 * The first read is immediate, but on the import path the daemon is still
 * registering the session it just opened, so the event that read produces has
 * no agent to land on. The second read lands after registration.
 */
const STATUS_SYNC_DELAYS_MS: readonly number[] = [0, 1200];

/**
 * The read that lands after registration re-sends its answer even when nothing
 * changed. The first read runs while the daemon is still registering the agent
 * it just imported, so its `turn started` has nowhere to land; deduplicating
 * that away would leave the agent idle for the whole turn.
 */
const STATUS_SYNC_FORCE_AT_MS = 1200;

/**
 * Baseline before `hello` answers. These are what a host that predates the
 * `capabilities` field is assumed to support — deliberately conservative:
 * advertising a bit the host cannot round-trip is worse than hiding the
 * control, because the user waits on a card that never arrives.
 */
const REMOTE_CAPABILITIES: Readonly<HarnessCapabilities> = Object.freeze({
  catalog: false,
  // The host ships the session's user-invocable skills with `session/open`.
  commands: true,
  permission: false,
  presets: false,
  history: true,
  rewind: false,
  closeChild: false,
  usage: false,
  question: false,
  steering: true,
  images: false,
  plan: false,
});

export class RemoteTransport implements HarnessTransport {
  readonly kind: HarnessTransportKind = "remote";
  #capabilities: HarnessCapabilities;
  readonly #options: HarnessTransportOptions;
  readonly #channel: RemoteChannel;
  #unsubscribe: (() => void) | undefined;
  /** Current connection is connected, negotiated, and opened. */
  #ready = false;
  /** A session/open has succeeded at least once; later opens are reconnects. */
  #openedOnce = false;
  /** Slash-menu entries the host reported with the last successful open. */
  #commands: DshCommand[] = [];
  /** Pending snapshot reads, cleared on shutdown. */
  #statusTimers: Array<ReturnType<typeof setTimeout>> = [];
  /** Last status handed to the session, so the snapshot and the frame do not both fire. */
  #lastStatus: "running" | "idle" | undefined;
  #closed = false;

  constructor(options: HarnessTransportOptions, channel: RemoteChannel) {
    this.#options = options;
    this.#channel = channel;
    this.#capabilities = { ...REMOTE_CAPABILITIES };
  }

  /**
   * What this host really supports. Starts at the pre-hello baseline and is
   * replaced by the host's own answer on every connect, so the two sides can
   * never drift: the host is the only one that knows whether it can raise a
   * question card or an approval.
   */
  get capabilities(): Readonly<HarnessCapabilities> {
    return this.#capabilities;
  }

  /**
   * Connect, negotiate, and open (or resume) the host session.
   *
   * Safe to call again after the host went away: a desktop restart drops the
   * unix socket, and the old channel would otherwise swallow requests until
   * their timeout. A reconnect re-opens the same session id, which the host
   * resumes; the route is only sent on the first open so a model picked in the
   * composer is not reset.
   */
  async start(): Promise<void> {
    if (this.#closed) return;
    if (this.#ready && this.#channel.connected) return;
    if (!this.#channel.connected) await this.#channel.connect();
    const hello = await this.#channel.request<RemoteHelloResult>(REMOTE_METHODS.hello, {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      client: { name: "paseo-dsh", version: "spike" },
    });
    if (hello.protocolVersion !== REMOTE_PROTOCOL_VERSION) {
      throw new RemoteProtocolError(
        "REMOTE_PROTOCOL_MISMATCH",
        `remote host speaks protocol ${String(hello.protocolVersion)}, this client speaks ${REMOTE_PROTOCOL_VERSION}`,
      );
    }
    this.#adoptCapabilities(hello.capabilities);
    const first = this.#openedOnce === false;
    const request: RemoteSessionOpenRequest = {
      sessionId: this.#options.sessionId,
      cwd: this.#options.cwd,
      ...(first
        ? {
            provider: this.#options.route.provider,
            model: this.#options.route.model,
            ...(this.#options.route.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: this.#options.route.reasoningEffort }),
            ...(this.#options.preset === undefined ? {} : { preset: this.#options.preset }),
            ...(this.#options.systemPrompt === undefined ? {} : { systemPrompt: this.#options.systemPrompt }),
            ...(this.#options.toolPolicy === undefined ? {} : { toolPolicy: this.#options.toolPolicy }),
            ...(this.#options.mcpServers === undefined ? {} : { mcpServers: this.#options.mcpServers }),
          }
        : {}),
    };
    const opened = await this.#channel.request<RemoteSessionOpenResult>(REMOTE_METHODS.sessionOpen, request);
    // A host that predates the field omits it; keep whatever was read before
    // rather than emptying the menu on a reconnect.
    if (Array.isArray(opened?.commands)) this.#commands = opened.commands;
    // The channel keeps its listeners across reconnects, so subscribe once.
    this.#unsubscribe ??= this.#channel.subscribe(frame => this.#handle(frame));
    this.#ready = true;
    this.#openedOnce = true;
    this.#scheduleStatusSync();
  }

  /**
   * Ask the host for the session's current status, twice.
   *
   * Status frames are pushed on transitions only, so a session that Paseo opens
   * while DSH is already running it would look idle until that turn ends. The
   * first read can land before the daemon finished registering the session it
   * just opened (the import path hands the snapshot over mid-registration, where
   * the turn event has no agent to land on yet), so the read repeats once after
   * registration has settled. Both are plain reads; a host that predates the
   * method answers with an error, which is ignored on purpose.
   */
  #scheduleStatusSync(): void {
    for (const delay of STATUS_SYNC_DELAYS_MS) {
      const timer = setTimeout(() => {
        void this.#syncStatus(delay === STATUS_SYNC_FORCE_AT_MS);
      }, delay);
      this.#statusTimers.push(timer);
    }
  }

  async #syncStatus(force = false): Promise<void> {
    try {
      const result = await this.#channel.request<{ status?: string }>(REMOTE_METHODS.sessionStatus, {
        sessionId: this.#options.sessionId,
      });
      const status = result?.status;
      if (status === "running" || status === "idle") {
        this.#applyStatus(status, force);
        this.#options.onLog(`[remote] status snapshot: ${status}${force ? " (forced)" : ""}`);
      } else {
        this.#options.onLog(`[remote] status snapshot: ${status ?? "none"}`);
      }
    } catch {
      /* host without session/status: frames still cover every transition */
    }
  }

  /**
   * Forward a status the host reported, at most once per value.
   *
   * The snapshot and the transition frame can both arrive for the same change;
   * a duplicate `turn started` would open a second turn in the daemon.
   */
  #applyStatus(status: "running" | "idle", force = false): void {
    if (!force && this.#lastStatus === status) return;
    this.#lastStatus = status;
    this.#options.onStatus({ sessionId: this.#options.sessionId, status });
  }

  /**
   * Take the host's own capability set, ignoring anything that is not a
   * boolean. A host that predates the field leaves the baseline in place, so a
   * missing field never silently enables a control the host cannot answer.
   */
  #adoptCapabilities(advertised: Partial<HarnessCapabilities> | undefined): void {
    if (advertised === undefined) return;
    const merged: HarnessCapabilities = { ...REMOTE_CAPABILITIES };
    for (const key of Object.keys(merged) as Array<keyof HarnessCapabilities>) {
      const value = advertised[key];
      if (typeof value === "boolean") merged[key] = value;
    }
    this.#capabilities = merged;
  }

  /**
   * Run one call, reconnecting once when the carrier (not the request) failed.
   *
   * A timeout counts as a carrier failure: a half-open socket accepts the write
   * and never answers, which is exactly what a host restart leaves behind.
   */
  async #call<T>(method: string, params?: unknown): Promise<T> {
    try {
      await this.start();
      return await this.#channel.request<T>(method, params);
    } catch (error) {
      if (!isRecoverable(error)) throw error;
      this.#ready = false;
      this.#channel.disconnect();
      await this.start();
      return await this.#channel.request<T>(method, params);
    }
  }

  #handle(frame: RemoteServerFrame): void {
    switch (frame.type) {
      case "event":
        this.#options.onEvent(frame.payload);
        return;
      case "status": {
        const status = frame.payload.status === "running" ? "running" : "idle";
        this.#applyStatus(status);
        return;
      }
      case "child":
        this.#options.onChild?.(frame.payload);
        return;
      case "assistant":
        this.#options.onAssistantStream?.(frame.frame, frame.payload);
        return;
      case "question":
        void this.#answerQuestion(frame.requestId, frame.request);
        return;
      case "approval":
        void this.#resolveApproval(frame.requestId, frame.request);
        return;
      case "request-cancelled":
        this.#options.onRequestCancelled?.(frame.requestId);
        return;
      case "protocol-error":
        this.#options.onProtocolError(frame.message);
        return;
      default:
        return;
    }
  }

  async #answerQuestion(requestId: string, request: Parameters<HarnessTransportOptions["onQuestion"]>[0]): Promise<void> {
    try {
      const answer = await this.#options.onQuestion(request);
      await this.#channel.request(REMOTE_METHODS.sessionAnswer, { requestId, answer });
    } catch (error) {
      this.#options.onProtocolError(error instanceof Error ? error.message : String(error));
    }
  }

  async #resolveApproval(
    requestId: string,
    request: Parameters<NonNullable<HarnessTransportOptions["onApproval"]>>[0],
  ): Promise<void> {
    try {
      const response = (await this.#options.onApproval?.(request)) ?? { behavior: "deny" as const };
      await this.#channel.request(REMOTE_METHODS.sessionApproval, { requestId, response });
    } catch (error) {
      this.#options.onProtocolError(error instanceof Error ? error.message : String(error));
    }
  }

  #unsupported(capability: keyof HarnessCapabilities): never {
    throw new UnsupportedTransportCapabilityError(capability, this.kind);
  }

  #clearStatusTimers(): void {
    for (const timer of this.#statusTimers) clearTimeout(timer);
    this.#statusTimers = [];
  }

  async history(): Promise<Array<{ type: string; seq?: number; time?: number; data: unknown }>> {
    const result = await this.#call<{ events?: Array<{ type: string; seq?: number; time?: number; data: unknown }> }>(
      REMOTE_METHODS.sessionHistory,
      { sessionId: this.#options.sessionId },
    );
    return result.events ?? [];
  }

  async prompt(
    text: string,
    contentBlocks?: unknown[],
    delivery?: "auto" | "steer",
    sessionId?: string,
  ): Promise<{ disposition?: "started" | "steered" | "unavailable"; messageId?: string; seq?: number }> {
    // A stable request id lets the transport retry after a host restart without
    // admitting the same user message twice: the host dedupes on this id.
    return await this.#call(REMOTE_METHODS.sessionPrompt, {
      requestId: `${REMOTE_REQUEST_ID_PREFIX}${randomUUID()}`,
      sessionId: sessionId ?? this.#options.sessionId,
      contentBlocks: contentBlocks ?? [{ type: "text", text }],
      ...(delivery === undefined ? {} : { delivery }),
    });
  }

  async cancel(sessionId?: string): Promise<void> {
    await this.#call(REMOTE_METHODS.sessionCancel, {
      sessionId: sessionId ?? this.#options.sessionId,
    });
  }

  async setConfig(changes: {
    model?: string;
    provider?: string;
    reasoningEffort?: string | null;
    preset?: string;
  }): Promise<{ provider: string; model: string; reasoningEffort: string | null; preset?: string | null }> {
    // `open()` calls this with `{}` to read the committed selection; the remote
    // host has nothing to switch then, so report the route the session opened on.
    if (changes.provider === undefined && changes.model === undefined
      && changes.reasoningEffort === undefined && changes.preset === undefined) {
      return {
        provider: this.#options.route.provider,
        model: this.#options.route.model,
        reasoningEffort: this.#options.route.reasoningEffort ?? null,
      };
    }
    const result = await this.#call<{
      selected?: { provider: string; model: string; reasoningEffort: string | null; preset?: string | null };
      provider?: string;
      model?: string;
      reasoningEffort?: string | null;
      preset?: string | null;
    }>(REMOTE_METHODS.sessionSelectModel, {
      sessionId: this.#options.sessionId,
      ...changes,
    });
    // The Host controller wraps its answer as `{ selected: ... }` (the same
    // shape its RPC returns); the stdio bridge returned the fields directly.
    const selected = result.selected ?? result;
    return {
      provider: selected.provider ?? this.#options.route.provider,
      model: selected.model ?? this.#options.route.model,
      reasoningEffort: selected.reasoningEffort ?? null,
      ...(selected.preset === undefined ? {} : { preset: selected.preset }),
    };
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearStatusTimers();
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    try {
      await this.#channel.request(REMOTE_METHODS.sessionClose, { sessionId: this.#options.sessionId });
    } catch {
      /* the host may have gone away; closing the carrier is still required */
    }
    this.#channel.close();
  }

  kill(): void {
    this.#closed = true;
    this.#clearStatusTimers();
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#channel.close();
  }

  catalog(): never {
    return this.#unsupported("catalog");
  }

  /** The slash menu the host resolved for this session. */
  async commands(): Promise<DshCommand[]> {
    await this.start();
    return [...this.#commands];
  }

  runCommand(): never {
    return this.#unsupported("commands");
  }

  permission(): never {
    return this.#unsupported("permission");
  }

  usage(): never {
    return this.#unsupported("usage");
  }

  async rewind(seq: number): Promise<{ sessionId: string }> {
    const result = await this.#call<{ sessionId?: string }>(REMOTE_METHODS.sessionRewind, {
      sessionId: this.#options.sessionId,
      seq,
    });
    if (typeof result?.sessionId !== "string" || result.sessionId === "") {
      throw new RemoteProtocolError("UNSUPPORTED_CAPABILITY", "host returned no forked session id");
    }
    return { sessionId: result.sessionId };
  }

  async currentSeq(): Promise<number> {
    const result = await this.#call<{ seq?: number }>(REMOTE_METHODS.sessionCurrentSeq, {
      sessionId: this.#options.sessionId,
    });
    return typeof result?.seq === "number" ? result.seq : 0;
  }

  closeChild(): never {
    return this.#unsupported("closeChild");
  }

  setPlan(): never {
    return this.#unsupported("plan");
  }

  getPlan(): never {
    return this.#unsupported("plan");
  }

  presets(): never {
    return this.#unsupported("presets");
  }

  sessions(): never {
    return this.#unsupported("history");
  }
}

/**
 * Whether a failed call is worth one reconnect.
 *
 * Connection-shaped failures are the only ones that can be fixed by reopening
 * the carrier; a protocol or capability rejection must surface unchanged.
 */
function isRecoverable(error: unknown): boolean {
  if (error instanceof RemoteProtocolError) return false;
  if (error instanceof UnsupportedTransportCapabilityError) return false;
  const message = error instanceof Error ? error.message : String(error);
  return /timed out|socket closed|not connected|disconnected|EPIPE|ECONNRESET|ECONNREFUSED|ENOENT/i.test(message);
}
