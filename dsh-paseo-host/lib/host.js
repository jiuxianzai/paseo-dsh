/**
 * dsh-paseo-remote-host
 *
 * Host half of the paseo-dsh remote transport. It opens a **unix socket only**
 * (0600, `<DSH_HOME>/paseo-remote.sock`) inside a DSH Host process and exposes
 * the session controller's create / resolve / prompt / cancel / follow calls.
 *
 * Why not HTTP: Desktop is Electron, and its connection carrier is IPC, not a
 * Web listener. A unix socket reaches the same cordis services without touching
 * that carrier, without WebRTC, and without a network-facing port. The socket's
 * file mode is the authentication: only the owning OS user can connect.
 *
 * Protocol: newline-delimited JSON. Client requests are
 * `{ id, method, params }`; replies are `{ id, result }` or
 * `{ id, error: { code, message } }`; server pushes are `{ frame: ... }`.
 *
 * @module dsh-paseo-remote-host
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Keep in lockstep with paseo-plugin/server/transport/remote/protocol.ts. */
const PROTOCOL_VERSION = 1;

const METHODS = {
  hello: "hello",
  open: "session/open",
  history: "session/history",
  close: "session/close",
  prompt: "session/prompt",
  cancel: "session/cancel",
  archive: "session/archive",
  selectModel: "session/select-model",
  list: "session/list",
  workspaces: "workspace/list",
  answer: "session/answer",
  approval: "session/approval",
  rewind: "session/rewind",
  currentSeq: "session/current-seq",
  status: "session/status",
};

export const HOST_DEFAULTS = {
  enabled: true,
  /** Empty means `<DSH_HOME>/paseo-remote.sock`. */
  socketPath: "",
  /** Follow window size requested from the session controller. */
  maxMessages: 20,
  /**
   * Message budget for one history replay page, in messages rather than events.
   *
   * A reopen rebuilds the Paseo timeline from this page alone, so a small
   * window would silently shorten a long conversation every time the agent is
   * reopened. The session sync reopens an agent after a turn typed in the DSH
   * app, which makes that loss visible, hence the larger default.
   */
  historyMessages: 1000,
  /** Write startup diagnostics to `<DSH_HOME>/paseo-remote-host.log`. */
  debug: false,
};

function dshHome() {
  const env = process.env.DSH_HOME;
  return typeof env === "string" && env.trim() ? env.trim() : join(homedir(), ".dsh");
}

export function socketPathOf(options) {
  const configured = typeof options.socketPath === "string" ? options.socketPath.trim() : "";
  return configured || join(dshHome(), "paseo-remote.sock");
}

/**
 * 启动诊断：桌面端的 logger 不落到可读文件，socket 没建起来时无从判断
 * 是「插件没加载」还是「inject 没等到服务」。写一个小文件记录阶段。
 */
function trace(message) {
  try {
    const file = join(dshHome(), "paseo-remote-host.log");
    try {
      if (statSync(file).size > 256 * 1024) unlinkSync(file);
    } catch {
      /* 第一次写：文件还不存在 */
    }
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
  } catch {
    /* 诊断写不出来不影响启动 */
  }
}

/**
 * 诊断：看 session controller 的依赖服务在这个 Host 里有没有注册。
 *
 * 只在 `config.debug: true` 时输出。桌面端的 logger 不进可读文件，socket 没建
 * 起来时这个文件是唯一能区分「插件没加载」和「依赖服务没就绪」的地方。
 */
function probe(ctx, stage) {
  const names = [
    "agentDefaultModel", "agents", "attachments", "fileUploads", "fs", "llm", "remoteAccess",
    "sessions", "sessionProjections", "sessionQuery", "typert", "typertGateway", "workspaceRegistry",
    "sessionController", "sessionPersistence",
  ];
  const parts = names.map((name) => {
    try {
      const value = ctx.get(name);
      return `${name}=${value === undefined ? "-" : "ok"}`;
    } catch {
      return `${name}=err`;
    }
  });
  trace(`${stage} ${parts.join(" ")}`);
}

/** True only for an existing directory; `workspace.create` needs a real path. */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function errorOf(error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error !== null && typeof error === "object" && typeof error.code === "string"
    ? error.code
    : "INTERNAL";
  return { code, message };
}

/** One page big enough to cover a normal session's log for a rewind boundary. */
const REWIND_EVENT_LIMIT = 5000;

/**
 * How many deferred open requests the server remembers.
 *
 * Only sessions Paseo opened and never messaged are held here, and each entry is
 * dropped once its session is composed; the cap is a backstop for a client that
 * opens far more agents than it ever talks to.
 */
const PENDING_OPEN_LIMIT = 64;

/** Inclusive boundary before the turn that owns `seq`, mirroring the stdio bridge. */
function rewindBoundaryOf(events, seq) {
  const at = events.findIndex(event => event?.seq === seq);
  if (at < 0) throw new Error(`rewind seq ${seq} is not in the session log`);
  let boundary = seq;
  for (let i = at; i >= 0; i -= 1) {
    const event = events[i];
    if (event === undefined) break;
    if (event.type === "turn/start") {
      boundary = event.seq - 1;
      break;
    }
    if (event.type === "turn/end") break;
  }
  return boundary;
}


/** Paseo route ids and Host catalog provider ids do not always match (opencode-go vs opencode). */
function providerCandidates(provider) {
  const out = [provider];
  if (provider.endsWith("-go")) out.push(provider.slice(0, -3));
  if (provider.includes("-")) out.push(provider.split("-")[0]);
  return [...new Set(out)];
}

/** Apply one model selection, tolerating provider aliases and unsupported efforts. */
async function applySelection(controller, sessionId, provider, model, reasoningEffort) {
  let lastError;
  const efforts = reasoningEffort === undefined ? [undefined] : [reasoningEffort, undefined];
  for (const candidate of providerCandidates(provider)) {
    for (const effort of efforts) {
      try {
        return await controller.selectModel({
          sessionId,
          provider: candidate,
          model,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        });
      } catch (error) {
        lastError = error;
      }
    }
  }
  throw lastError ?? new Error("no available model");
}


/** Internal Paseo plugin workspaces (title helper, etc.) must not surface in DSH. */
function isInternalWorkspace(cwd) {
  return typeof cwd === "string" && (cwd.includes("/.paseo/plugin-data/") || cwd.includes("/.paseo-plugin-data/"));
}

/**
 * The status a `resolveAgent` reply reports, when it reports one.
 *
 * `agent/status` fires only on a transition. A client that connects while a
 * turn is already in flight has missed it, so `session/open` answers with this
 * snapshot instead of leaving the agent looking idle for the whole turn.
 */
function agentStatusOf(resolved) {
  if (resolved === null || typeof resolved !== "object") return undefined;
  const agent = resolved.agent;
  if (agent === null || typeof agent !== "object") return undefined;
  return typeof agent.status === "string" ? agent.status : undefined;
}

/**
 * A hung skill source must not hang `session/open`: the session is usable
 * without a slash menu, and Paseo waits on this reply before it can render.
 */
const SKILLS_READ_TIMEOUT_MS = 4000;

/**
 * The slash menu Paseo offers for one session: every user-invocable skill the
 * composing Agent can see.
 *
 * DSH resolves a `userInvocable` policy on each skill so a human-facing catalog
 * can advertise it, and a bare `/name` user message injects it. The host is the
 * only side that knows the answer, so it ships the list with `session/open`
 * rather than adding a second round trip for something read once per open.
 *
 * A missing service, a failing source, or a slow one degrades to "no menu" and
 * never to a failed open; the reason goes to the diagnostic log because the
 * desktop logger is not readable.
 */
async function userSkills(ctx, cwd, scope) {
  let skills;
  try {
    skills = ctx.get("skills");
  } catch (error) {
    trace(`skills lookup failed: ${errorOf(error).message}`);
    return [];
  }
  if (skills === undefined) {
    trace("skills service is not mounted in this Host; the slash menu stays empty");
    return [];
  }

  /** One bounded read. `undefined` means "no answer", which is not "no skills". */
  const read = async (viewScope) => {
    const timeout = new Promise(resolve => {
      const timer = setTimeout(() => resolve(undefined), SKILLS_READ_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      const value = await Promise.race([
        skills.list({ cwd, ...(viewScope === undefined ? {} : { scope: viewScope }) }),
        timeout,
      ]);
      if (value === undefined) trace(`skills read timed out after ${SKILLS_READ_TIMEOUT_MS}ms`);
      return value;
    } catch (error) {
      trace(`skills unavailable: ${errorOf(error).message}`);
      return undefined;
    }
  };

  let list = await read(scope);
  // A profile that registers its skill providers on the global layer answers an
  // agent-scoped read with nothing. Ask once more without the scope rather than
  // shipping an empty menu, and record which read answered.
  if (Array.isArray(list) && list.length === 0 && scope !== undefined) {
    const global = await read(undefined);
    if (Array.isArray(global) && global.length > 0) {
      trace("agent-scoped skill read was empty; answered from the global layer");
      list = global;
    }
  }
  const out = [];
  const seen = new Set();
  for (const skill of Array.isArray(list) ? list : []) {
    if (skill === null || typeof skill !== "object") continue;
    if (skill.invocation?.userInvocable !== true) continue;
    if (typeof skill.name !== "string" || skill.name === "" || seen.has(skill.name)) continue;
    seen.add(skill.name);
    out.push({
      name: skill.name,
      description: typeof skill.description === "string" ? skill.description : "",
      kind: "skill",
    });
  }
  // The only place a human can see whether the menu was filled: the desktop
  // logger never reaches a readable file.
  trace(`slash menu: ${out.length} user-invocable of ${Array.isArray(list) ? list.length : 0} skills`);
  return out;
}

class Connection {
  #ctx;
  #socket;
  #onClose;
  #options;
  #buffer = "";
  #sessionId;
  #followAbort;
  #autoArchive = false;
  #closed = false;
  /** requestId -> { kind, resolve, reject, cleanup } for unanswered cards. */
  #pending = new Map();
  /** When `session/open` last claimed the session; the newest connection wins. */
  #openedAt = 0;
  /**
   * What `session/open` asked for, kept until the first message composes it:
   * cwd, preset, and the route the composer picked.
   */
  #openRequest;
  /** sessionId -> the same request, shared with the next connection. */
  #pendingOpens;
  /**
   * Whether the stored DSH session exists yet.
   *
   * Paseo opens an agent to read its composer state long before anyone types.
   * Composing the session for that open wrote an empty, untitled session into
   * DSH's own list for every new Paseo agent, so composition waits for the
   * first prompt; until then every read answers as "nothing here yet".
   */
  #created = false;

  constructor(ctx, socket, options, onClose, pendingOpens) {
    this.#ctx = ctx;
    this.#socket = socket;
    this.#options = options;
    this.#onClose = onClose;
    // Server-scoped, keyed by session id: a carrier failure drops the socket and
    // Paseo reconnects with a fresh connection that only re-sends the identity.
    // The route and preset described by the first open must survive that, or the
    // first message would run on the profile default instead of what the
    // composer showed.
    this.#pendingOpens = pendingOpens;
  }

  start() {
    this.#socket.setEncoding("utf8");
    this.#socket.on("data", chunk => this.#consume(chunk));
    this.#socket.on("close", () => this.dispose());
    this.#socket.on("error", () => this.dispose());
  }

  #consume(chunk) {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line !== "") void this.#onLine(line);
      newline = this.#buffer.indexOf("\n");
    }
  }

  send(value) {
    if (this.#closed) return;
    try {
      this.#socket.write(`${JSON.stringify(value)}\n`);
    } catch {
      this.dispose();
    }
  }

  /** Whether this connection currently owns the session with that id. */
  owns(sessionId) {
    return this.#sessionId !== undefined && this.#sessionId === sessionId;
  }

  /** Stamp of the last `session/open`; newest wins when two sockets share one session. */
  get openedAt() {
    return this.#openedAt;
  }

  /**
   * Push one question or approval frame and wait for the client's reply.
   *
   * DSH blocks the turn until this promise settles, so both exits are wired:
   * the reply arrives on a later line as `session/answer` / `session/approval`,
   * and a cancelled or dead request rejects instead of hanging forever.
   *
   * `requestId` is optional so a caller that also lets DSH's own UI answer can
   * drop its card afterwards with {@link cancel}.
   */
  ask(kind, request, signal, requestId = randomUUID()) {
    if (this.#closed) return Promise.reject(new Error("connection closed"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        cleanup();
        this.send({ frame: { type: "request-cancelled", requestId } });
        reject(new Error("request cancelled"));
      };
      const cleanup = () => {
        if (settled) return;
        settled = true;
        this.#pending.delete(requestId);
        signal?.removeEventListener("abort", onAbort);
      };
      if (signal?.aborted === true) {
        reject(new Error("request cancelled"));
        return;
      }
      this.#pending.set(requestId, { kind, resolve, reject, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      trace(`push ${kind} ${requestId}`);
      this.send({ frame: { type: kind, requestId, request: { ...request, requestId } } });
    });
  }

  /** Resolve one pending card from the client's reply. */
  settle(requestId, kind, value) {
    const entry = this.#pending.get(requestId);
    if (entry === undefined) throw new Error(`no pending ${kind} request: ${requestId}`);
    if (entry.kind !== kind) throw new Error(`pending request ${requestId} is a ${entry.kind}`);
    entry.cleanup();
    entry.resolve(value);
  }

  /**
   * Drop one pending card after another answerer won the race.
   *
   * The client is told the request is gone so its composer closes instead of
   * showing a card whose answer nobody will read.
   */
  cancel(requestId) {
    const entry = this.#pending.get(requestId);
    if (entry === undefined) return;
    entry.cleanup();
    this.send({ frame: { type: "request-cancelled", requestId } });
    entry.reject(new Error("request cancelled"));
  }

  /**
   * Whether this Host can deliver question cards. The `userQuestions` service is
   * what raises the waterfall we answer on, so its absence is exactly the case
   * where advertising `question: true` would hang a turn with no UI.
   */
  #supportsQuestions() {
    try {
      return this.#ctx.get("userQuestions") !== undefined;
    } catch {
      return false;
    }
  }

  pushStatus(sessionId, running) {
    if (this.#sessionId === undefined || sessionId !== this.#sessionId) return;
    this.send({
      frame: { type: "status", payload: { sessionId, status: running ? "running" : "idle" } },
    });
  }

  async #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message === null || typeof message !== "object") return;
    if (typeof message.id !== "string" || typeof message.method !== "string") return;
    try {
      const result = await this.#dispatch(message.method, message.params ?? {});
      this.send({ id: message.id, result });
    } catch (error) {
      this.send({ id: message.id, error: errorOf(error) });
    }
  }

  async #dispatch(method, params) {
    const controller = this.#ctx.get("sessionController");
    if (controller === undefined) throw new Error("sessionController is unavailable in this Host");
    switch (method) {
      case METHODS.hello: {
        const question = this.#supportsQuestions();
        return {
          protocolVersion: PROTOCOL_VERSION,
          host: { id: "dsh-desktop", version: undefined },
          capabilities: {
            history: true,
            // Cards settle over this socket. The composer's permission-preset
            // read is a different call this host does not implement, so
            // `permission` stays false; approval cards are unaffected because
            // they arrive as events, not as a capability-gated startup read.
            question,
            permission: false,
            steering: true,
            images: false,
            commands: true,
            // Rewinding forks the durable prefix through the session controller.
            rewind: true,
          },
        };
      }
      case METHODS.open:
        return await this.#open(controller, params);
      case METHODS.status: {
        // Read-only redraw of the running bit. `api-session/status` only fires
        // on a transition, so a client that subscribes mid-turn has to ask once
        // to learn the state it missed.
        //
        // The read is pinned to the session this connection opened: that session
        // is live by construction (the caller just opened it), so `resolveAgent`
        // is a memory read here and never resumes a stray session id.
        const sessionId = this.#sessionId;
        if (sessionId === undefined) return { status: "unknown" };
        // Nothing is running — and nothing is composed — before the first
        // message. Asking the controller about a session that does not exist
        // yet is exactly the read that used to force composition.
        if (!this.#created) return { status: "idle" };
        const resolved = await controller.resolveAgent(sessionId);
        const status =
          resolved !== null && typeof resolved === "object" && "error" in resolved
            ? "unknown"
            : (agentStatusOf(resolved) ?? "unknown");
        trace(`status ${sessionId}: ${status}`);
        return { status };
      }
      case METHODS.history:
        return await this.#history(controller, params);
      case METHODS.prompt:
        return await this.#prompt(controller, params);
      case METHODS.cancel:
        return await this.#cancel(controller, params);
      case METHODS.close:
        this.#closeSession();
        return {};
      case METHODS.workspaces: {
        const registry = this.#ctx.get("workspaceRegistry");
        if (registry === undefined) throw new Error("workspaceRegistry is unavailable in this Host");
        return {
          items: registry.list().map(workspace => ({
            id: workspace.id,
            path: workspace.path,
            title: workspace.title,
            visible: workspace.sessionIds.length,
            archived: registry.archivedSessionIds.length,
          })),
        };
      }
      case METHODS.list:
        return await controller.list({ _request: {} }, new AbortController().signal);
      case METHODS.selectModel: {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : this.#sessionId;
        if (sessionId === undefined) throw new Error("session/select-model requires an open session");
        if (typeof params.provider !== "string" || typeof params.model !== "string") {
          throw new Error("session/select-model requires provider and model");
        }
        // A switch made before the first message is kept for composition: the
        // route is applied to the Agent, and there is no Agent to apply it to
        // yet. Reporting it back lets the composer show the choice immediately.
        if (!this.#created && sessionId === this.#sessionId) {
          const selection = {
            provider: params.provider,
            model: params.model,
            ...(typeof params.reasoningEffort === "string" ? { reasoningEffort: params.reasoningEffort } : {}),
          };
          if (this.#openRequest !== undefined) this.#openRequest.selection = selection;
          trace(`selection queued until the first message: ${selection.provider}/${selection.model}`);
          return {
            selected: {
              provider: selection.provider,
              model: selection.model,
              reasoningEffort: selection.reasoningEffort ?? null,
            },
          };
        }
        return await applySelection(
          controller,
          sessionId,
          params.provider,
          params.model,
          typeof params.reasoningEffort === "string" ? params.reasoningEffort : undefined,
        );
      }
      case METHODS.archive: {
        const registry = this.#ctx.get("workspaceRegistry");
        if (registry === undefined) throw new Error("workspaceRegistry is unavailable in this Host");
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : this.#sessionId;
        if (sessionId === undefined) throw new Error("session/archive requires a sessionId");
        // A session that was never composed has nothing to archive.
        if (!this.#created && sessionId === this.#sessionId) return {};
        await registry.archiveSession(sessionId);
        return {};
      }
      case METHODS.answer: {
        const requestId = typeof params.requestId === "string" ? params.requestId : "";
        if (requestId === "") throw new Error("session/answer requires a requestId");
        this.settle(requestId, "question", params.answer);
        return {};
      }
      case METHODS.approval: {
        const requestId = typeof params.requestId === "string" ? params.requestId : "";
        if (requestId === "") throw new Error("session/approval requires a requestId");
        // DSH's approval waterfall speaks grant strings, not Paseo's
        // `allow`/`deny` pair. Anything that is not an explicit allow is a
        // rejection: a malformed reply must never widen access.
        const behavior = params.response?.behavior === "allow" ? "allowed-once" : "rejected";
        this.settle(requestId, "approval", behavior);
        return {};
      }
      case METHODS.rewind:
        return await this.#rewind(controller, params);
      case METHODS.currentSeq:
        return await this.#currentSeq(controller, params);
      default:
        throw Object.assign(new Error(`unknown method: ${method}`), { code: "UNSUPPORTED_CAPABILITY" });
    }
  }

  /**
   * The stored conversation, for Paseo's timeline.
   *
   * Paseo asks for `history: "replay"` when it reopens an agent — after a daemon
   * restart the timeline is rebuilt from this reply alone, so without it a
   * reopened DSH agent looks like a brand-new empty conversation even though the
   * session on disk is intact.
   *
   * The controller's page reader is cold-safe: it serves a persisted log whether
   * or not an Agent is live, which is exactly the reopen case.
   */
  async #history(controller, params) {
    const sessionId = typeof params.sessionId === "string" && params.sessionId !== ""
      ? params.sessionId
      : this.#sessionId;
    if (sessionId === undefined) throw new Error("session/history requires a sessionId");
    // Nothing has been written yet, so there is no log to page through.
    if (!this.#created && sessionId === this.#sessionId) return { events: [] };
    const page = await controller.events({
      address: { kind: "session", sessionId },
      maxMessages: this.#options.historyMessages ?? 200,
    }, new AbortController().signal);
    // `records` is a history-page union; only event entries carry a transcript
    // row, and their payload is already the DSH event shape Paseo replays.
    const events = (Array.isArray(page?.records) ? page.records : [])
      .filter(record => record !== null && typeof record === "object" && record.type === "event" && record.event)
      .map(record => record.event);
    trace(`history replay: ${events.length} events for ${sessionId}`);
    return { events };
  }

  async #open(controller, params) {
    let sessionId = typeof params.sessionId === "string" && params.sessionId !== ""
      ? params.sessionId
      : randomUUID();
    if (typeof params.cwd !== "string" || params.cwd === "") throw new Error("session/open requires cwd");
    // Resume an existing stored session first. That is the reopen path: the
    // conversation is already there, so the composer must be answered completely
    // (the agent is the scope the slash menu is read against) and nothing new is
    // written. `create()` only reuses a blank session; calling it for a session
    // that already has messages creates a new one, which is how one Paseo
    // conversation produced two DSH sessions.
    let resumed = false;
    try {
      const existing = await controller.resolveAgent(sessionId);
      resumed = existing !== undefined && existing !== null && !("error" in existing);
    } catch {
      resumed = false;
    }
    this.#sessionId = sessionId;
    this.#openedAt = Date.now();
    this.#autoArchive = isInternalWorkspace(params.cwd);
    // Remember what the composer asked for. A choice made before the first
    // message still has to reach the session, so it is applied at composition.
    // A reconnect re-sends only the identity, and that must not forget the
    // preset or route an earlier open already described.
    const previous = this.#openRequest ?? this.#pendingOpens?.get(sessionId);
    const preset = typeof params.preset === "string" && params.preset !== "" ? params.preset : previous?.preset;
    const selection = typeof params.provider === "string" && typeof params.model === "string"
      ? {
          provider: params.provider,
          model: params.model,
          ...(typeof params.reasoningEffort === "string" ? { reasoningEffort: params.reasoningEffort } : {}),
        }
      : previous?.selection;
    this.#openRequest = {
      cwd: params.cwd,
      ...(preset === undefined ? {} : { preset }),
      ...(selection === undefined ? {} : { selection }),
    };
    if (resumed) {
      this.#created = true;
      await this.#adoptStoredSession(controller, params.cwd);
    } else {
      // Publish the intent so a reconnect that arrives before the first message
      // composes with what this open described. A resumed session needs no entry:
      // the next connection resumes the stored session, route and all.
      this.#rememberOpenRequest(sessionId);
    }
    // Read the slash menu against the Agent this session composed, so the menu
    // matches the layers the model itself sees. A session that has never had a
    // message has no Agent: the menu is the global layer, and the agent-scoped
    // entries join when the first prompt composes it.
    const resolved = resumed ? await controller.resolveAgent(sessionId) : undefined;
    const scope = resolved === undefined || resolved === null ? undefined : resolved.agent;
    const commands = await userSkills(this.#ctx, params.cwd, scope);
    return { sessionId, commands };
  }

  /** Publish this connection's open request for the next connection to inherit. */
  #rememberOpenRequest(sessionId) {
    const pending = this.#pendingOpens;
    if (pending === undefined || sessionId === undefined || this.#openRequest === undefined) return;
    // A reconnect for the same session must not grow the table without bound.
    if (pending.size >= PENDING_OPEN_LIMIT && !pending.has(sessionId)) {
      const oldest = pending.keys().next();
      if (oldest.done !== true) pending.delete(oldest.value);
    }
    pending.set(sessionId, { ...this.#openRequest });
  }

  /** Finish opening a session that already exists: workspace, route, follow. */
  async #adoptStoredSession(controller, cwd) {
    const workspace = await this.#prepareWorkspace(cwd);
    await this.#attachWorkspace(workspace, this.#sessionId);
    await this.#applyOpenSelection(controller);
    const resolved = await controller.resolveAgent(this.#sessionId);
    if (resolved !== undefined && resolved !== null && "error" in resolved) {
      throw Object.assign(new Error(String(resolved.error)), { code: "SESSION_NOT_FOUND" });
    }
    this.#startFollow(controller);
  }

  /**
   * Compose the DSH session because a message is actually arriving.
   *
   * Everything `session/open` used to do eagerly happens here instead: the
   * workspace record, the session itself, the route the composer picked, the
   * follow stream. Keeping "open" and "there is a conversation" apart is what
   * stops DSH from listing an empty session per Paseo agent.
   */
  async #ensureSession(controller) {
    if (this.#created) return this.#sessionId;
    const request = this.#openRequest;
    if (request === undefined) throw new Error("session/prompt requires an open session");
    const workspace = await this.#prepareWorkspace(request.cwd);
    const created = await controller.create({
      sessionId: this.#sessionId,
      ...(workspace === undefined ? { cwd: request.cwd } : { workspaceId: workspace.id }),
      ...(request.preset === undefined ? {} : { agentPreset: request.preset }),
    });
    const createdId = typeof created?.sessionId === "string" && created.sessionId !== ""
      ? created.sessionId
      : this.#sessionId;
    this.#sessionId = createdId;
    this.#created = true;
    // The intent is spent: a later connection resumes the stored session instead.
    this.#pendingOpens?.delete(this.#sessionId);
    await this.#attachWorkspace(workspace, createdId);
    await this.#applyOpenSelection(controller);
    this.#startFollow(controller);
    trace(`composed session ${createdId} on first use`);
    return createdId;
  }

  /**
   * The workspace record for one cwd, created on demand.
   *
   * `resolve` only finds an existing workspace. A session opened in a directory
   * DSH has not seen yet would otherwise be created without a workspace id and
   * land in "未分组" — create the record instead of leaving the grouping to
   * chance. It is created with the session, not before it: an open that never
   * gets a message must not leave a project row behind either.
   */
  async #prepareWorkspace(cwd) {
    const registry = this.#ctx.get("workspaceRegistry");
    if (registry === undefined) return undefined;
    const existing = await registry.resolveByPath(cwd);
    if (existing !== undefined || !isDirectory(cwd)) return existing;
    try {
      const created = await registry.create(cwd);
      trace(`created workspace for ${cwd}`);
      return created;
    } catch (error) {
      trace(`workspace create failed for ${cwd}: ${errorOf(error).message}`);
      return undefined;
    }
  }

  /** Attach the session to its workspace once; a repeat is a no-op. */
  async #attachWorkspace(workspace, sessionId) {
    if (workspace === undefined || sessionId === undefined) return;
    if ([...workspace.sessionIds].includes(sessionId)) return;
    await workspace.attachSession(sessionId);
  }

  /** Pin the route the composer reported, if it reported one. */
  async #applyOpenSelection(controller) {
    const selection = this.#openRequest?.selection;
    if (selection === undefined || this.#sessionId === undefined) return;
    await applySelection(
      controller,
      this.#sessionId,
      selection.provider,
      selection.model,
      selection.reasoningEffort,
    );
  }

  /** Follow the live session's turns; restarting an older stream is safe. */
  #startFollow(controller) {
    const sessionId = this.#sessionId;
    if (sessionId === undefined) return;
    this.#followAbort?.abort();
    const abort = new AbortController();
    this.#followAbort = abort;
    void this.#follow(controller, sessionId, abort.signal);
  }

  async #follow(controller, sessionId, signal) {
    try {
      const frames = controller.follow({
        address: { kind: "session", sessionId },
        maxMessages: this.#options.maxMessages ?? 20,
        assistantStream: true,
      }, signal);
      for await (const frame of frames) {
        if (signal.aborted) return;
        if (frame.type === "snapshot") continue;
        if (frame.type === "assistant-stream") {
          this.send({ frame: { type: "assistant", frame: frame.frame } });
          continue;
        }
        if (frame.type === "event") {
          this.send({ frame: { type: "event", payload: { sessionId, event: frame.event } } });
          if (this.#autoArchive && frame.event?.type === "turn/end") {
            // Internal helper sessions are one-shot: hide them from every list
            // once their turn ends instead of leaving a near-duplicate row.
            setTimeout(() => {
              const registry = this.#ctx.get("workspaceRegistry");
              if (registry !== undefined) void registry.archiveSession(sessionId).catch(() => {});
            }, 1500);
          }
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        this.send({ frame: { type: "protocol-error", message: errorOf(error).message } });
      }
    }
  }

  async #prompt(controller, params) {
    const requested = typeof params.sessionId === "string" ? params.sessionId : this.#sessionId;
    if (requested === undefined) throw new Error("session/prompt requires an open session");
    // The first message is what makes this a conversation: compose the session
    // now, before the prompt lands, so the turn starts on a real Agent.
    const sessionId = requested === this.#sessionId
      ? await this.#ensureSession(controller)
      : requested;
    const blocks = Array.isArray(params.contentBlocks) ? params.contentBlocks : [];
    const content = blocks
      .filter(block => block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string")
      .map(block => ({ type: "text", text: block.text }));
    if (content.length === 0) content.push({ type: "text", text: String(params.text ?? "") });
    await controller.prompt({
      // The client sends a stable id so a reconnect retry is deduped by the
      // session controller instead of admitting the same message twice.
      requestId: typeof params.requestId === "string" && params.requestId !== "" ? params.requestId : randomUUID(),
      sessionId,
      mode: params.delivery === "steer" ? "steer" : "queue",
      content,
    }, new AbortController().signal);
    // The durable boundary lets Paseo attach a rewind token to this message.
    // A missing seq only costs that token, never the prompt.
    let seq;
    try {
      const events = await this.#readEvents(controller, sessionId);
      const last = events.length > 0 ? events[events.length - 1] : undefined;
      if (typeof last?.seq === "number") seq = last.seq;
    } catch {
      /* rewind stays unavailable for this message */
    }
    return { disposition: "started", ...(seq === undefined ? {} : { seq }) };
  }

  async #cancel(controller, params) {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : this.#sessionId;
    if (sessionId === undefined) throw new Error("session/cancel requires an open session");
    // No agent means no turn: cancelling is a no-op, not a failure.
    if (!this.#created && sessionId === this.#sessionId) return {};
    await controller.cancel({ sessionId });
    return {};
  }

  /** Read the stored log for one session, oldest first. */
  async #readEvents(controller, sessionId) {
    const page = await controller.events({
      address: { kind: "session", sessionId },
      maxMessages: REWIND_EVENT_LIMIT,
    }, new AbortController().signal);
    return (Array.isArray(page?.records) ? page.records : [])
      .filter(record => record !== null && typeof record === "object" && record.type === "event" && record.event)
      .map(record => record.event);
  }

  async #currentSeq(controller, params) {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : this.#sessionId;
    if (sessionId === undefined) throw new Error("session/current-seq requires an open session");
    // An uncomposed session has an empty log, so its boundary is 0.
    if (!this.#created && sessionId === this.#sessionId) return { seq: 0 };
    const events = await this.#readEvents(controller, sessionId);
    const last = events.length > 0 ? events[events.length - 1] : undefined;
    return { seq: typeof last?.seq === "number" ? last.seq : 0 };
  }

  /**
   * Fork the durable prefix before the turn that owns `seq`.
   *
   * DSH never deletes events, so rewinding is a fork: the controller copies
   * the prefix, hands back a new session id, and Paseo reopens that id. A turn
   * still running is cancelled first — forking an open turn would snapshot it.
   */
  async #rewind(controller, params) {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : this.#sessionId;
    if (sessionId === undefined) throw new Error("session/rewind requires an open session");
    // Rewinding needs a stored log; a session that never started has none.
    if (!this.#created && sessionId === this.#sessionId) {
      throw new Error("session/rewind requires a session that has started");
    }
    const seq = params.seq;
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("session/rewind requires a valid event seq");

    try {
      await controller.cancel({ sessionId });
    } catch {
      /* idle session */
    }

    const events = await this.#readEvents(controller, sessionId);
    const boundary = rewindBoundaryOf(events, seq);
    if (boundary < 0) throw new Error("cannot rewind past the very first message");
    const forked = await controller.fork({ sessionId, atSeq: boundary });
    const newId = typeof forked?.sessionId === "string" ? forked.sessionId : undefined;
    if (newId === undefined || newId === "") throw new Error("session/rewind returned no session id");
    this.#sessionId = newId;
    trace(`rewind ${sessionId} at ${seq} -> ${newId} (boundary ${boundary})`);
    return { sessionId: newId };
  }

  #closeSession() {
    this.#followAbort?.abort();
    this.#followAbort = undefined;
    // The deferred request deliberately stays in the server-scoped table: a
    // dropped carrier is exactly when Paseo reconnects and re-opens with the
    // identity alone, and the next connection needs the route it described. It
    // is a small object, capped, and dropped as soon as a session is composed.
    this.#sessionId = undefined;
    this.#openRequest = undefined;
    this.#created = false;
  }

  dispose() {
    if (this.#closed) return;
    this.#closed = true;
    // DSH blocks on these promises. Reject every unanswered card before the
    // socket goes away so a dropped Paseo never leaves a turn waiting on a
    // client that will not reply.
    for (const entry of [...this.#pending.values()]) {
      entry.cleanup();
      entry.reject(new Error("connection closed"));
    }
    this.#pending.clear();
    this.#closeSession();
    this.#onClose(this);
    try {
      this.#socket.end();
    } catch {
      /* already closed */
    }
  }
}

/**
 * Start the socket host.
 *
 * Split out of the merged plugin entry so the same package can run the host,
 * the sync loop and the live-status relay with one config object each.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [config] host-scoped config (`enabled`, `socketPath`, ...)
 * @returns {() => void} disposer; safe to call after the context is gone
 */
export function startHostServer(ctx, config = {}) {
  const options = { ...HOST_DEFAULTS, ...config };
  if (options.enabled === false) return;
  trace("apply");
  if (options.debug === true) probe(ctx, "apply");

  /**
   * Filled once a connection opens a session. Until then every question falls
   * through the waterfall to DSH's own UI, which is the right owner when Paseo
   * is not the one driving the session.
   */
  let findConnection = () => undefined;

  const normalizeAnswer = result => {
    if (result !== null && typeof result === "object" && Array.isArray(result.answers)) {
      return { answers: result.answers };
    }
    throw new Error("paseo remote host: the client returned a malformed question answer");
  };

  /**
   * DSH -> Paseo. Registered once for the plugin's lifetime on the root
   * context: the shipped ACP adapter claims these same waterfals the same way,
   * and a scoped listener would miss agents created under another fiber. It is
   * deliberately not tied to `sessionController` injection — a service reload
   * must not silently drop the card path.
   */
  ctx.effect(() => {
    // `user-questions/request` is raised as a scoped waterfall on the Agent's
    // own fiber, so it only reaches listeners registered at or above that
    // scope. A plugin context sits below the root but not on the agent's
    // ancestor chain, so the listeners have to hang off `ctx.root`.
    const root = ctx.root ?? ctx;
    const offQuestions = root.on("user-questions/request", (request, next) => {
      const sessionId = request?.agent?.session === undefined ? undefined : String(request.agent.session.id);
      if (sessionId === undefined) {
        trace("question: no agent on the request");
        return next();
      }
      const connection = findConnection(sessionId);
      if (connection === undefined) {
        trace(`question: no connection owns ${sessionId}`);
        return next();
      }
      trace(`question: routing ${sessionId}`);
      // Both sides answer: DSH's own UI keeps its composer (the `next()` chain)
      // and Paseo gets a card. Whichever answers first ends the turn; the Paseo
      // card is dismissed when DSH wins so only one composer stays live.
      const requestId = randomUUID();
      const remote = connection.ask("question", {
        sessionId,
        callId: request.wait?.callId === undefined ? null : String(request.wait.callId),
        timed: request.wait?.timed === true,
        questions: Array.isArray(request.questions) ? request.questions : [],
      }, request.signal, requestId).then(normalizeAnswer);
      const local = Promise.resolve().then(() => next());
      return new Promise((resolve, reject) => {
        const failures = [];
        let settled = false;
        const settle = (complete) => (value) => {
          if (settled) return;
          settled = true;
          complete(value);
        };
        const fail = (error) => {
          failures.push(error);
          // Only give up when neither side can answer: no DSH UI (headless) and
          // no Paseo client are both failures the turn should see.
          if (settled || failures.length < 2) return;
          settled = true;
          reject(failures[0]);
        };
        local.then(
          settle((answer) => {
            trace("question: answered by DSH");
            connection.cancel(requestId);
            resolve(answer);
          }),
          fail,
        );
        remote.then(settle((answer) => {
          trace("question: answered by Paseo");
          resolve(answer);
        }), fail);
      });
    });

    const offApprovals = root.on("approval/request", (request, next) => {
      const sessionId = request?.agent?.session === undefined ? undefined : String(request.agent.session.id);
      if (sessionId === undefined) {
        trace("approval: no agent on the request");
        return next();
      }
      const connection = findConnection(sessionId);
      if (connection === undefined) {
        trace(`approval: no connection owns ${sessionId}`);
        return next();
      }
      trace(`approval: routing ${sessionId}`);
      return connection.ask("approval", {
        sessionId,
        callId: request.callId === undefined ? null : String(request.callId),
        toolName: request.toolName,
        ...(request.reason === undefined ? {} : { reason: request.reason }),
      }, request.signal);
    });

    return () => {
      offQuestions();
      offApprovals();
    };
  }, "paseo-remote-host.cards");

  ctx.inject(["sessionController"], (scoped) => {
    trace("sessionController ready");
    scoped.effect(() => {
      const file = socketPathOf(options);
      try {
        mkdirSync(dirname(file), { recursive: true });
        if (existsSync(file)) unlinkSync(file);
      } catch (error) {
        trace(`cannot prepare ${file}: ${String(error)}`);
        scoped.logger?.warn?.(`[paseo-remote-host] cannot prepare ${file}: ${String(error)}`);
        return () => {};
      }

      const connections = new Set();
      /** Deferred opens, shared across connections so a reconnect keeps them. */
      const pendingOpens = new Map();
      const mine = sessionId => {
        let best;
        for (const connection of connections) {
          if (!connection.owns(sessionId)) continue;
          if (best === undefined || connection.openedAt > best.openedAt) best = connection;
        }
        return best;
      };
      findConnection = mine;
      const server = createServer(socket => {
        const connection = new Connection(
          scoped, socket, options, closed => connections.delete(closed), pendingOpens,
        );
        connections.add(connection);
        connection.start();
      });
      server.on("error", error => {
        trace(`server error: ${String(error)}`);
        scoped.logger?.warn?.(`[paseo-remote-host] socket error: ${String(error)}`);
      });
      server.listen(file, () => {
        try {
          chmodSync(file, 0o600);
        } catch {
          /* the umask may already have produced the right mode */
        }
        trace(`listening on ${file}`);
        scoped.logger?.info?.(`[paseo-remote-host] listening on ${file}`);
      });

      const offStatus = scoped.on("api-session/status", (sessionId, running) => {
        for (const connection of [...connections]) connection.pushStatus(sessionId, running);
      });

      return () => {
        // Only clear the router if it still points at *this* incarnation: an
        // injection reload builds a new one before the old disposer runs.
        if (findConnection === mine) findConnection = () => undefined;
        offStatus();
        for (const connection of [...connections]) connection.dispose();
        connections.clear();
        try {
          server.close();
        } catch {
          /* already closed */
        }
        try {
          unlinkSync(file);
        } catch {
          /* already gone */
        }
      };
    }, "paseo-remote-host");
  });
}
