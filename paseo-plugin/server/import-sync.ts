/**
 * DSH → Paseo import sync.
 *
 * Paseo can already *import* a provider session: the daemon resumes it through
 * the plugin provider and hangs the resulting agent in the workspace that owns
 * the session's cwd. That is exactly the shape this plugin's provider needs, so
 * the reverse direction is a matter of discovering new DSH sessions and asking
 * the daemon to import them.
 *
 * The daemon RPC (`import_agent_request`) is not part of the plugin API surface
 * (`PaseoApi` exposes agents/workspaces/terminals, not imports), so this module
 * uses the Paseo CLI, which speaks that RPC with local-home credentials.
 *
 * Guiding rules:
 * - one pass is bounded (`maxPerRun`), so a first backfill never floods Paseo;
 * - the ledger remembers what was already handled, so deleting an imported
 *   agent in Paseo does not have it come back on the next tick;
 * - when the DSH desktop host is not running there is nothing to import (the
 *   resume needs the host), so the pass is skipped silently rather than retried
 *   in a hot loop.
 *
 * @module dsh-paseo/server/import-sync
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, watch, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { UnixSocketChannel } from "./transport/remote/unix-socket-channel";
import { REMOTE_REQUEST_ID_PREFIX } from "./transport/remote/protocol";
import { resolveTransportConfig } from "./transport-config";
import { PROVIDER_ID } from "./provider";
import { connectDaemonImporter, type DaemonImporter } from "./import-daemon";
import {
  IMPORT_SYNC_DEFAULTS,
  normalizeImportSyncConfig,
  planImports,
  type DshSessionSummary,
  type ImportSyncConfig,
  type ImportSyncLedgerEntry,
} from "./import-sync-plan";

const DEFAULT_CWD = "";

/** Files this module owns; both live next to the daemon's other local state. */
export function importSyncConfigPath(home = join(homedir(), ".paseo")): string {
  return join(home, "paseo-dsh-import-sync.json");
}

export function importSyncStatePath(home = join(homedir(), ".paseo")): string {
  return join(home, "paseo-dsh-import-sync-state.json");
}

interface ImportSyncState {
  version: 1;
  sessions: Record<string, ImportSyncLedgerEntry>;
}

/** The newest user turn the user typed in the DSH app for one stored session. */
interface StoredUserTurn {
  /** Newest user seq seen, Paseo's own sends included. */
  seq: number;
  /** Whether any of those turns came from the DSH app rather than Paseo. */
  remote: boolean;
}

/**
 * readStoredUserTurnSince reports the user turns after `sinceSeq`.
 *
 * Injected context (skills, runtime snapshots, approvals) also arrives as a
 * `user/message`; only `source.kind === "user"` is a real prompt. Paseo's own
 * sends ride in an agent-message wrapper, whose timeline row already exists.
 * A newer Paseo send must not hide an older DSH one, so every turn in the range
 * is inspected instead of just the last.
 */
async function readStoredUserTurnSince(
  request: (method: string, params?: unknown) => Promise<unknown>,
  sessionId: string,
  sinceSeq: number,
): Promise<StoredUserTurn | null> {
  const page = (await request("session/history", { sessionId })) as { events?: unknown } | undefined;
  const events = Array.isArray(page?.events) ? page.events : [];
  let newest = 0;
  let remote = false;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === null || typeof event !== "object") continue;
    const record = event as Record<string, unknown>;
    if (record.type !== "user/message") continue;
    const seq = record.seq;
    if (typeof seq !== "number" || seq <= sinceSeq) continue;
    const data = record.data !== null && typeof record.data === "object"
      ? (record.data as Record<string, unknown>)
      : {};
    const source = data.source !== null && typeof data.source === "object"
      ? (data.source as Record<string, unknown>)
      : {};
    if (source.kind !== "user") continue;
    if (contentText(data.content).startsWith("<paseo-system")) continue;
    if (seq > newest) newest = seq;
    const rpcId = typeof source.rpcId === "string" ? source.rpcId : null;
    if (rpcId === null || !rpcId.startsWith(REMOTE_REQUEST_ID_PREFIX)) remote = true;
  }
  if (newest === 0) return null;
  return { seq: newest, remote };
}

/** How far back a missed turn is worth a reopen, and how often one session may. */
const CATCH_UP_WINDOW_MS = 6 * 60 * 60 * 1000;
const CATCH_UP_COOLDOWN_MS = 15_000;
const CATCH_UP_MAX_PER_PASS = 3;
/**
 * A log written this recently may still belong to a turn that is starting: the
 * session list's `running` flag can lag the first event. Waiting one settle
 * period lets the flag catch up, and a turn that ended writes again anyway.
 */
const CATCH_UP_SETTLE_MS = 3_000;

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map(block => (block !== null && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
      ? (block as { text: string }).text
      : ""))
    .join("\n")
    .trim();
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function readConfig(path = importSyncConfigPath()): ImportSyncConfig {
  return normalizeImportSyncConfig(readJsonFile(path));
}

function readState(path = importSyncStatePath()): ImportSyncState {
  const raw = readJsonFile(path);
  if (raw === null || typeof raw !== "object") return { version: 1, sessions: {} };
  const sessions = (raw as { sessions?: unknown }).sessions;
  const out: Record<string, ImportSyncLedgerEntry> = {};
  if (sessions !== null && typeof sessions === "object") {
    for (const [sessionId, value] of Object.entries(sessions as Record<string, unknown>)) {
      if (value === null || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      const updatedAt = typeof entry.updatedAt === "number" ? entry.updatedAt : 0;
      const importedAt = typeof entry.importedAt === "number" ? entry.importedAt : 0;
      out[sessionId] = {
        updatedAt,
        importedAt,
        ...(typeof entry.agentId === "string" ? { agentId: entry.agentId } : {}),
        ...(typeof entry.lastUserSeq === "number" ? { lastUserSeq: entry.lastUserSeq } : {}),
      };
    }
  }
  return { version: 1, sessions: out };
}

function writeState(state: ImportSyncState, path = importSyncStatePath()): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

/**
 * Short-lived cache for the two filesystem scans a pass needs.
 *
 * The watcher can fire every few seconds while a turn streams. Re-reading ~500
 * agent files (and a multi-MB workspace.json) on each of those would be pure
 * waste: the ledger already prevents double imports, so a stale read is safe.
 */
const scanCache = new Map<string, { at: number; value: Set<string> }>();
// Matches the watcher's minimum interval: the cache absorbs a burst of file
// events, not a real gap between passes.
const SCAN_TTL_MS = 8_000;

function cachedScan(key: string, read: () => Set<string>): Set<string> {
  const now = Date.now();
  const hit = scanCache.get(key);
  if (hit !== undefined && now - hit.at < SCAN_TTL_MS) return hit.value;
  const value = read();
  scanCache.set(key, { at: now, value });
  return value;
}

/** Drop the cache entry so a just-imported session is not re-planned. */
export function invalidateImportedScan(home = join(homedir(), ".paseo")): void {
  scanCache.delete(`imported:${home}`);
}

/** Session ids of every agent record this provider already owns. */
export function readImportedSessionIds(
  home = join(homedir(), ".paseo"),
  options: { fresh?: boolean } = {},
): Set<string> {
  if (options.fresh !== true) return cachedScan(`imported:${home}`, () => readImportedSessionIdsUncached(home));
  return readImportedSessionIdsUncached(home);
}

function readImportedSessionIdsUncached(home: string): Set<string> {
  const out = new Set<string>();
  const root = join(home, "agents");
  let buckets: string[];
  try {
    buckets = readdirSync(root);
  } catch {
    return out;
  }
  for (const bucket of buckets) {
    const dir = join(root, bucket);
    let files: string[];
    try {
      if (!statSync(dir).isDirectory()) continue;
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const agent = readJsonFile(join(dir, file));
      if (agent === null || typeof agent !== "object") continue;
      const persistence = (agent as { persistence?: unknown }).persistence;
      if (persistence === null || typeof persistence !== "object") continue;
      const metadata = (persistence as { metadata?: unknown }).metadata;
      if (metadata === null || typeof metadata !== "object") continue;
      const plugin = (metadata as { pluginProviderPersistence?: unknown }).pluginProviderPersistence;
      if (plugin === null || typeof plugin !== "object") continue;
      const data = (plugin as { data?: unknown }).data;
      if (data === null || typeof data !== "object") continue;
      const sessionId = (data as { sessionId?: unknown }).sessionId;
      if (typeof sessionId === "string" && sessionId !== "") out.add(sessionId);
    }
  }
  return out;
}

function sessionIdOfAgent(record: Record<string, unknown>): string | undefined {
  const persistence = record.persistence;
  if (persistence === null || typeof persistence !== "object") return undefined;
  const metadata = (persistence as { metadata?: unknown }).metadata;
  if (metadata === null || typeof metadata !== "object") return undefined;
  const plugin = (metadata as { pluginProviderPersistence?: unknown }).pluginProviderPersistence;
  if (plugin === null || typeof plugin !== "object") return undefined;
  const data = (plugin as { data?: unknown }).data;
  if (data === null || typeof data !== "object") return undefined;
  const sessionId = (data as { sessionId?: unknown }).sessionId;
  return typeof sessionId === "string" && sessionId !== "" ? sessionId : undefined;
}

/** One agent Paseo owns for a DSH session. */
export interface PaseoAgentState {
  agentId: string;
  archivedAt?: string;
}

/**
 * Agent id and archive flag per DSH session, read straight from the agent
 * records. The ledger knows the agent id it imported, but only the record knows
 * whether the user has already archived it.
 */
export function readPaseoAgentStates(
  home = join(homedir(), ".paseo"),
): Map<string, PaseoAgentState> {
  const out = new Map<string, PaseoAgentState>();
  const root = join(home, "agents");
  let buckets: string[];
  try {
    buckets = readdirSync(root);
  } catch {
    return out;
  }
  for (const bucket of buckets) {
    const dir = join(root, bucket);
    let files: string[];
    try {
      if (!statSync(dir).isDirectory()) continue;
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const agent = readJsonFile(join(dir, file));
      if (agent === null || typeof agent !== "object") continue;
      const record = agent as Record<string, unknown>;
      if (record.provider !== PROVIDER_ID) continue;
      const agentId = typeof record.id === "string" ? record.id : undefined;
      if (agentId === undefined || agentId === "") continue;
      const sessionId = sessionIdOfAgent(record);
      if (sessionId === undefined) continue;
      out.set(sessionId, {
        agentId,
        ...(typeof record.archivedAt === "string" ? { archivedAt: record.archivedAt } : {}),
      });
    }
  }
  return out;
}

/** Archived DSH session ids, read from the host's own registry. */
function readArchivedSessionIds(dshHome: string): Set<string> {  return cachedScan(`archived:${dshHome}`, () => readArchivedSessionIdsUncached(dshHome));
}

function readArchivedSessionIdsUncached(dshHome: string): Set<string> {
  const raw = readJsonFile(join(dshHome, "storages", "workspace.json"));
  const out = new Set<string>();
  if (raw === null || typeof raw !== "object") return out;
  const global = (raw as { global?: unknown }).global;
  if (global === null || typeof global !== "object") return out;
  const archived = (global as { archivedSessionIds?: unknown }).archivedSessionIds;
  if (!Array.isArray(archived)) return out;
  for (const value of archived) if (typeof value === "string") out.add(value);
  return out;
}

function titleOf(row: Record<string, unknown>): string | null {
  const projections = row.projections;
  if (projections === null || typeof projections !== "object") return null;
  const values = (projections as { values?: unknown }).values;
  if (values === null || typeof values !== "object") return null;
  const title = (values as { title?: unknown }).title;
  return typeof title === "string" && title !== "" ? title : null;
}

/**
 * Whether one `session/list` row is a subagent's child session.
 *
 * The row carries the lineage the session header recorded (`parentSessionId`,
 * and `origin: "subagent"` where the header has it). The `subagent` projection
 * is an additional signal, not the only one: it only exists once something has
 * materialized it, so reading it alone imported finished children as ordinary
 * agents — each one became a Paseo agent that raised the unread marker when its
 * turn ended.
 */
function hasSubagent(row: Record<string, unknown>): boolean {
  if (row.origin === "subagent") return true;
  const parent = row.parentSessionId ?? row.parentSession;
  if (typeof parent === "string" && parent !== "") return true;
  const projections = row.projections;
  if (projections === null || typeof projections !== "object") return false;
  const values = (projections as { values?: unknown }).values;
  if (values === null || typeof values !== "object") return false;
  const subagent = (values as { subagent?: unknown }).subagent;
  return subagent !== null && subagent !== undefined && typeof subagent === "object";
}

/** Reduce one `session/list` row; unknown shapes are dropped, not guessed. */
export function toSessionSummary(row: unknown): DshSessionSummary | null {
  if (row === null || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  const sessionId = record.sessionId;
  if (typeof sessionId !== "string" || sessionId === "") return null;
  const cwd = typeof record.cwd === "string" ? record.cwd : DEFAULT_CWD;
  return {
    sessionId,
    cwd,
    title: titleOf(record),
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
    running: record.running === true,
    blank: record.blank === true,
    subagent: hasSubagent(record),
    archived: false,
  };
}

/** Path to the Paseo CLI. Explicit path > env > app bundle > PATH. */
export function resolvePaseoCli(explicit?: string): string | null {
  const candidates: string[] = [];
  if (typeof explicit === "string" && explicit.trim() !== "") candidates.push(explicit.trim());
  if (typeof process.env.PASEO_CLI === "string" && process.env.PASEO_CLI.trim() !== "") {
    candidates.push(process.env.PASEO_CLI.trim());
  }
  // The plugin runs inside the app bundle, so walking up from the executable is
  // the most reliable way to find the CLI that ships with the daemon we talk to.
  const execPath = process.execPath;
  const marker = execPath.indexOf(".app/Contents/");
  if (marker !== -1) {
    const bundle = execPath.slice(0, marker + ".app".length);
    candidates.push(join(bundle, "Contents", "Resources", "bin", "paseo"));
  }
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  // Fall back to PATH so a globally installed CLI still wins over nothing.
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const path = join(dir, "paseo");
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * DSH → Paseo archive mirror.
 *
 * The ledger records every session this plugin imported together with the agent
 * id it created. When the same session shows up in DSH's archived set, the
 * matching Paseo agent should leave the sidebar too — otherwise the two sides
 * disagree about what is still live.
 *
 * Only sessions this plugin imported are touched: an arbitrary archived DSH
 * session has no Paseo agent, and matching by cwd would hit agents the user
 * created on the Paseo side.
 */
async function mirrorArchivedSessions(input: {
  archived: Set<string>;
  paseoHome: string;
  importer?: () => Promise<DaemonImporter | null>;
  log: (line: string) => void;
}): Promise<void> {
  const agents = readPaseoAgentStates(input.paseoHome);
  const pending: Array<{ sessionId: string; agentId: string }> = [];
  for (const [sessionId, agent] of agents) {
    if (!input.archived.has(sessionId)) continue;
    // Already archived (by the user or an earlier pass): nothing to do.
    if (agent.archivedAt !== undefined) continue;
    pending.push({ sessionId, agentId: agent.agentId });
  }
  if (pending.length === 0) return;
  input.log(`archive mirror: ${pending.length} to archive`);

  const factory =
    input.importer ??
    (() => connectDaemonImporter({ paseoHome: input.paseoHome, log: input.log }));
  const importer = await factory();
  if (importer === null) return;
  try {
    for (const item of pending) {
      try {
        await importer.archiveAgent(item.agentId);
        input.log(`archive mirrored ${item.sessionId} -> ${item.agentId}`);
      } catch (error) {
        input.log(`archive mirror failed ${item.sessionId}: ${messageOf(error)}`);
      }
    }
  } finally {
    await importer.close();
  }
}

/** Last reopen attempt per DSH session, so a noisy log cannot reload in a loop. */
const catchUpAttempts = new Map<string, number>();

/**
 * Fill the Paseo timeline for turns the user typed in the DSH app.
 *
 * Paseo only sees a prompt it sent itself; a turn started in DSH reaches the
 * bridge as an event Stream that exists only while the provider session is
 * open. With Paseo closed (which is when the user is in DSH), the turn is
 * stored in DSH and never arrives. Reopening the agent makes the daemon rebuild
 * its timeline from the stored log, which is where the row comes from.
 *
 * Every probe is cheap and local: one bounded history read against the desktop
 * host's socket, and only for sessions whose `updatedAt` moved past the ledger.
 */
async function catchUpImportedSessions(input: {
  sessions: readonly DshSessionSummary[];
  ledger: Record<string, ImportSyncLedgerEntry>;
  /** Paseo agents this plugin owns, keyed by the DSH session they wrap. */
  agents: ReadonlyMap<string, { agentId: string; archivedAt?: string }>;
  /** Opens a fresh history connection; `null` means the host is not up. */
  open: () => Promise<{ request: (method: string, params?: unknown) => Promise<unknown>; close: () => void } | null>;
  reloadAgent: (agentId: string) => Promise<void>;
  state: ImportSyncState;
  statePath: string;
  log: (line: string) => void;
  now?: number;
}): Promise<void> {
  const now = input.now ?? Date.now();
  const candidates: Array<{ summary: DshSessionSummary; agentId: string; entry: ImportSyncLedgerEntry }> = [];
  for (const summary of input.sessions) {
    if (summary.running || summary.archived) continue;
    if (summary.updatedAt <= 0) continue;
    // Older sessions already lost their window; a backfill of months of logs
    // would be a reload storm, not a catch-up.
    if (now - summary.updatedAt > CATCH_UP_WINDOW_MS) continue;
    if (now - summary.updatedAt < CATCH_UP_SETTLE_MS) continue;
    const owner = input.agents.get(summary.sessionId);
    if (owner?.archivedAt !== undefined) continue;
    const known = input.ledger[summary.sessionId];
    const agentId = known?.agentId ?? owner?.agentId;
    if (agentId === undefined) continue;
    // Sessions imported before the ledger recorded ids have no timestamp here;
    // starting from 0 makes the newest stored turn the first thing they compare.
    const entry = known ?? (input.ledger[summary.sessionId] = { updatedAt: 0, importedAt: 0, agentId });
    if (summary.updatedAt <= entry.updatedAt) continue;
    candidates.push({ summary, agentId, entry });
  }
  if (candidates.length === 0) return;
  candidates.sort((left, right) => right.summary.updatedAt - left.summary.updatedAt);

  let changed = false;
  let handled = 0;
  let history: { request: (method: string, params?: unknown) => Promise<unknown>; close: () => void } | null = null;
  try {
    for (const { summary, agentId, entry } of candidates) {
      if (handled >= CATCH_UP_MAX_PER_PASS) break;
      if (now - (catchUpAttempts.get(summary.sessionId) ?? 0) < CATCH_UP_COOLDOWN_MS) continue;
      if (history === null) {
        history = await input.open();
        if (history === null) return;
      }
      let stored: StoredUserTurn | null;
      try {
        const connection = history;
        stored = await readStoredUserTurnSince(
          (method, params) => connection.request(method, params),
          summary.sessionId,
          entry.lastUserSeq ?? 0,
        );
      } catch (error) {
        input.log(`catch-up probe failed ${summary.sessionId}: ${messageOf(error)}`);
        catchUpAttempts.set(summary.sessionId, now);
        continue;
      }
      // Activity that added no new user turn (an assistant answer written while
      // the agent was closed) needs no reopen; recording the timestamp keeps it
      // out of the next pass.
      if (stored === null) {
        entry.updatedAt = summary.updatedAt;
        changed = true;
        continue;
      }
      entry.lastUserSeq = stored.seq;
      entry.updatedAt = summary.updatedAt;
      changed = true;
      handled += 1;
      if (!stored.remote) {
        // Every turn in the range came from Paseo; its timeline already has them.
        continue;
      }
      catchUpAttempts.set(summary.sessionId, now);
      try {
        await input.reloadAgent(agentId);
        input.log(`caught up ${summary.sessionId} -> ${agentId} (seq ${stored.seq})`);
      } catch (error) {
        input.log(`catch-up reload failed ${summary.sessionId}: ${messageOf(error)}`);
      }
    }
  } finally {
    history?.close();
  }
  if (changed) {
    // A session with no ledger row yet gets one here, so the record has to come
    // from the map this pass edited rather than the snapshot it started with.
    input.state.sessions = input.ledger;
    writeState(input.state, input.statePath);
  }
}

export interface ImportSyncOptions {
  /** Where the daemon keeps its local state; defaults to `~/.paseo`. */
  paseoHome?: string;
  /** Where DSH keeps its sessions; defaults to `$DSH_HOME` or `~/.dsh`. */
  dshHome?: string;
  /** Test seam: builds the DSH socket carrier. */
  createChannel?: (socketPath: string) => UnixSocketChannel;
  /** Test seam: overrides the resolved transport socket. */
  socketPath?: string;
  /** Test seam: runs one `paseo import`; resolves with the agent id. */
  importSession?: (session: ImportPlanQueueEntry) => Promise<{ agentId?: string; alreadyImported?: boolean }>;
  /** Test seam: reopens one Paseo agent so its provider replays the stored log. */
  reloadAgent?: (agentId: string) => Promise<void>;
  /** Test seam: opens the daemon-side importer. */
  importer?: () => Promise<DaemonImporter | null>;
  /** Set false in tests that must not touch the filesystem watcher. */
  watch?: boolean;
  log?: (line: string) => void;
  /** Skip the initial delay; tests use it. */
  immediate?: boolean;
}

interface ImportPlanQueueEntry {
  sessionId: string;
  cwd: string;
  title: string | null;
  updatedAt: number;
  running: boolean;
}

/** Handle returned by {@link startImportSync}; `runOnce` is the test/CLI seam. */
export interface ImportSyncRuntime {
  /** Stop the loop; an in-flight pass finishes on its own. */
  stop(): void;
  /** Run one pass now (also used by tests). */
  runOnce(): Promise<void>;
}

/**
 * Start the background sync. Best-effort by design: every failure is logged and
 * the loop keeps running, because a broken pass must never take the provider
 * down with it.
 */
export function startImportSync(options: ImportSyncOptions = {}): ImportSyncRuntime {
  const paseoHome = options.paseoHome ?? join(homedir(), ".paseo");
  const dshHome = options.dshHome ?? (process.env.DSH_HOME?.trim() || join(homedir(), ".dsh"));
  const log = options.log ?? ((line: string) => process.stderr.write(`[dsh-paseo] import-sync ${line}\n`));
  const createChannel = options.createChannel ?? ((socketPath: string) => new UnixSocketChannel(socketPath, 20_000));

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let cli: string | null | undefined;
  const failures = new Map<string, number>();
  const handled = new Set<string>();

  const configPath = importSyncConfigPath(paseoHome);
  const statePath = importSyncStatePath(paseoHome);

  /**
   * Reopen one Paseo agent so its provider replays the stored session log.
   *
   * Paseo only receives events for an agent whose provider session is open, and
   * a turn typed in the DSH app leaves no row behind when nobody was listening.
   * Reopening is the one public way to make the daemon rebuild the timeline from
   * the log it can now read.
   */
  const reloadOne = async (agentId: string): Promise<void> => {
    if (options.reloadAgent !== undefined) return options.reloadAgent(agentId);
    if (cli === undefined) cli = resolvePaseoCli();
    if (cli === null) throw new Error("paseo CLI not found");
    const args = ["agent", "reload", agentId, "--json", "--no-color"];
    const envHome = process.env.PASEO_HOME?.trim();
    if (envHome !== undefined && envHome !== "") args.push("--home", envHome);
    await new Promise<void>((resolve, reject) => {
      execFile(cli as string, args, { timeout: 120_000, maxBuffer: 1024 * 1024 }, (error, stderr) => {
        if (error !== null) {
          reject(new Error(firstLine(String(stderr)) || error.message));
          return;
        }
        resolve();
      });
    });
  };

  const importOne = async (entry: ImportPlanQueueEntry): Promise<{ agentId?: string; alreadyImported?: boolean }> => {
    if (options.importSession !== undefined) return options.importSession(entry);
    if (cli === undefined) cli = resolvePaseoCli();
    if (cli === null) throw new Error("paseo CLI not found");
    const handle = `plugin:${JSON.stringify({ version: 1, data: { sessionId: entry.sessionId } })}`;
    const args = ["import", handle, "--provider", PROVIDER_ID, "--cwd", entry.cwd, "--json", "--no-color"];
    const envHome = process.env.PASEO_HOME?.trim();
    if (envHome !== undefined && envHome !== "") args.push("--home", envHome);
    return await new Promise((resolve, reject) => {
      execFile(cli as string, args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        const parsed = parseCliJson(stdout);
        const cliError = parsed?.error;
        if (cliError !== undefined && cliError !== null && typeof cliError === "object") {
          const message = String((cliError as { message?: unknown }).message ?? "");
          if (message.includes("already imported")) {
            resolve({ alreadyImported: true });
            return;
          }
          reject(new Error(message || "import failed"));
          return;
        }
        if (error !== null) {
          reject(new Error(firstLine(stderr) || error.message));
          return;
        }
        const agentId = parsed?.agentId;
        if (typeof agentId === "string") {
          resolve({ agentId });
          return;
        }
        reject(new Error("import returned no agentId"));
      });
    });
  };

  // Declared up front so a pass can retry a watcher that failed to attach
  // (session directory created later, FSEvents hiccup) on the next tick.
  let startWatcher: (() => void) | undefined;

  const pass = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      const config = readConfig(configPath);
      if (!config.enabled) return;

      const transport = resolveTransportConfig();
      if (options.socketPath === undefined) {
        if (transport.kind !== "remote") return; // stdio-only setups have no host to list
        if (!existsSync(transport.socketPath)) return; // desktop host is not up
      }
      const socketPath = options.socketPath ?? transport.socketPath;

      // Cheap file work first: nothing else matters without candidates.
      const archived = readArchivedSessionIds(dshHome);
      const imported = readImportedSessionIds(paseoHome);
      const state = readState(statePath);

      // Mirror DSH archives before the import pass: this writes to the Paseo
      // daemon, so it does not need the DSH host to be reachable.
      if (config.syncArchive) {
        await mirrorArchivedSessions({
          archived,
          paseoHome,
          ...(options.importer === undefined ? {} : { importer: options.importer }),
          log,
        });
      }

      const channel = createChannel(socketPath);
      let rows: unknown[];
      try {
        await channel.connect();
        await channel.request("hello", { protocolVersion: 1, client: { name: "dsh-paseo-import-sync", version: "1" } });
        const listed = (await channel.request("session/list", {})) as { items?: unknown[] } | undefined;
        rows = Array.isArray(listed?.items) ? listed.items : [];
      } catch (error) {
        // A stale socket outlives the host that owned it (desktop restart or
        // crash): the file exists, nobody listens. That is the normal "host is
        // not up" state, not a sync failure — skip quietly instead of logging an
        // error on every poll and every file event.
        channel.close();
        if (isHostUnavailable(error)) return;
        throw error;
      } finally {
        channel.close();
      }

      const sessions: DshSessionSummary[] = [];
      for (const row of rows) {
        const summary = toSessionSummary(row);
        if (summary === null) continue;
        summary.archived = archived.has(summary.sessionId);
        sessions.push(summary);
      }

      const ledger: Record<string, ImportSyncLedgerEntry> = { ...state.sessions };
      // Sessions imported earlier in this process may not be visible in the
      // agent files yet; treat them as imported instead of re-importing them.
      const importedSessionIds = new Set(imported);
      for (const sessionId of handled) importedSessionIds.add(sessionId);

      const plan = planImports({ sessions, importedSessionIds, ledger, config });

      // An imported agent only receives events while its provider session is
      // open. When the user types in the DSH app with Paseo closed, the turn is
      // stored in DSH but never reaches the Paseo timeline; reopening the agent
      // replays the log and fills the gap.
      if (config.syncUserMessages) {
        await catchUpImportedSessions({
          sessions,
          ledger,
          agents: readPaseoAgentStates(paseoHome),
          open: async () => {
            const history = createChannel(socketPath);
            try {
              await history.connect();
              await history.request("hello", {
                protocolVersion: 1,
                client: { name: "dsh-paseo-import-catchup", version: "1" },
              });
              return history;
            } catch (error) {
              history.close();
              if (isHostUnavailable(error)) return null;
              throw error;
            }
          },
          reloadAgent: reloadOne,
          state,
          statePath,
          log,
        });
      }

      if (plan.length === 0) return;

      log(`picked ${plan.length} of ${sessions.length} sessions`);

      // Prefer the daemon client: only it can put a session in a workspace of
      // its own, which is what makes an import visible in the sidebar. The CLI
      // stays as a fallback for a home where the local credential is missing.
      let importer: DaemonImporter | null = null;
      if (options.importSession === undefined) {
        const factory =
          options.importer ??
          (() => connectDaemonImporter({ paseoHome, log: (line: string) => log(`daemon: ${line}`) }));
        importer = await factory();
      }

      try {
        for (const entry of plan) {
          if (stopped) return;
          if ((failures.get(entry.sessionId) ?? 0) >= 3) continue;
          try {
            const result =
              importer !== null
                ? config.workspaceMode === "per-session"
                  ? await importer.importIntoOwnWorkspace(entry)
                  : await importer.importIntoSharedWorkspace(entry)
                : await importOne(entry);
            handled.add(entry.sessionId);
            state.sessions[entry.sessionId] = {
              updatedAt: entry.updatedAt,
              importedAt: Date.now(),
              ...(result.agentId !== undefined ? { agentId: result.agentId } : {}),
              // A re-import replaces the agent, not what the two sides already
              // agree on: dropping the seq would make the catch-up reopen it
              // again on the next pass.
              ...(state.sessions[entry.sessionId]?.lastUserSeq === undefined
                ? {}
                : { lastUserSeq: state.sessions[entry.sessionId]!.lastUserSeq }),
            };
            writeState(state, statePath);
            log(
              result.alreadyImported === true
                ? `already imported ${entry.sessionId}`
                : `imported ${entry.sessionId} -> ${result.agentId ?? "?"}`,
            );
          } catch (error) {
            const count = (failures.get(entry.sessionId) ?? 0) + 1;
            failures.set(entry.sessionId, count);
            log(`import failed ${entry.sessionId} (${count}/3): ${messageOf(error)}`);
          }
        }
      } finally {
        await importer?.close();
      }
    } catch (error) {
      log(`pass failed: ${messageOf(error)}`);
    } finally {
      running = false;
      startWatcher?.();
    }
  };

  const schedule = (delay: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      void pass().finally(() => {
        if (stopped) return;
        schedule(readConfig(configPath).pollMs);
      });
    }, delay);
    timer.unref?.();
  };

  // Event-driven trigger. DSH appends to its own session logs, so a new session
  // — and the first message in it — shows up as a filesystem event. The watcher
  // is a signal only: the pass still asks the host for the authoritative list.
  // Polling remains as the fallback for a missed event (watch limits, host
  // restart, plugin reload), so `pollMs` can be coarse.
  /**
   * Archive-only pass, driven by `storages/workspace.json`: an archive should
   * not pay for a full session listing.
   */
  let archiveRunning = false;
  const archivePass = async (): Promise<void> => {
    if (archiveRunning || stopped) return;
    archiveRunning = true;
    try {
      const config = readConfig(configPath);
      if (!config.enabled || !config.syncArchive) return;
      await mirrorArchivedSessions({
        // Bypass the scan cache: this run exists because the file just changed.
        archived: readArchivedSessionIdsUncached(dshHome),
        paseoHome,
        ...(options.importer === undefined ? {} : { importer: options.importer }),
        log,
      });
    } catch (error) {
      log(`archive pass failed: ${messageOf(error)}`);
    } finally {
      archiveRunning = false;
    }
  };

  let watcher: ReturnType<typeof watch> | undefined;
  let archiveWatcher: ReturnType<typeof watch> | undefined;
  let archiveTimer: ReturnType<typeof setTimeout> | undefined;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let lastPassAt = 0;

  const archiveTrigger = (): void => {
    if (stopped || options.watch === false) return;
    log("archive event");
    if (archiveTimer !== undefined) clearTimeout(archiveTimer);
    archiveTimer = setTimeout(() => {
      archiveTimer = undefined;
      void archivePass();
    }, 600);
    archiveTimer.unref?.();
  };

  const trigger = (): void => {
    if (stopped || options.watch === false) return;
    if (pending !== undefined) return;
    const wait = Math.max(1_500, lastPassAt + 8_000 - Date.now());
    pending = setTimeout(() => {
      pending = undefined;
      lastPassAt = Date.now();
      void pass();
    }, wait);
    pending.unref?.();
  };

  startWatcher = (): void => {
    if (options.watch === false) return;
    if (watcher === undefined) {
      try {
        watcher = watch(join(dshHome, "sessions"), { recursive: true }, (_event, filename) => {
          // Every committed event lands in a session log; anything else is noise.
          if (filename === null || String(filename).includes("session.")) trigger();
        });
        watcher.on("error", () => {
          watcher?.close();
          watcher = undefined;
        });
      } catch {
        watcher = undefined; // the poll fallback still covers it
      }
    }
    if (archiveWatcher === undefined) {
      try {
        archiveWatcher = watch(join(dshHome, "storages"), (_event, filename) => {
          // Archiving rewrites the registry; other storage files are not ours.
          if (filename === null || String(filename).includes("workspace.json")) archiveTrigger();
        });
        archiveWatcher.on("error", () => {
          archiveWatcher?.close();
          archiveWatcher = undefined;
        });
      } catch {
        archiveWatcher = undefined; // the poll fallback still covers it
      }
    }
  };

  startWatcher();
  schedule(options.immediate === true ? 0 : 20_000);

  return {
    stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      if (pending !== undefined) clearTimeout(pending);
      if (archiveTimer !== undefined) clearTimeout(archiveTimer);
      watcher?.close();
      watcher = undefined;
      archiveWatcher?.close();
      archiveWatcher = undefined;
    },
    runOnce: async () => {
      lastPassAt = Date.now();
      await pass();
      startWatcher();
    },
  };
}

/** Connection-level failures mean "the desktop host is not there right now". */
function isHostUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    if (code === "ECONNREFUSED" || code === "ENOENT" || code === "ECONNRESET" || code === "EPIPE") return true;
  }
  const message = messageOf(error);
  return /ECONNREFUSED|ENOENT|ECONNRESET|EPIPE|socket hang up/i.test(message);
}

function parseCliJson(stdout: string): Record<string, unknown> | undefined {
  const text = stdout.trim();
  if (text === "") return undefined;
  // The CLI prints one JSON document; tolerate a log line before it.
  const start = text.indexOf("{");
  if (start === -1) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.slice(start));
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { IMPORT_SYNC_DEFAULTS };
