/**
 * Pure planning for the DSH → Paseo session import sync.
 *
 * The sync itself only talks to the world (socket, files, CLI); everything that
 * decides *which* sessions deserve an import lives here so it can be unit
 * tested without a daemon, a desktop app or a filesystem.
 *
 * @module dsh-paseo/server/import-sync-plan
 */

/** One `session/list` row reduced to the fields this sync cares about. */
export interface DshSessionSummary {
  sessionId: string;
  cwd: string;
  title: string | null;
  /** Epoch milliseconds; `0` when the host did not report one. */
  updatedAt: number;
  running: boolean;
  blank: boolean;
  subagent: boolean;
  archived: boolean;
}

/** Operator-facing knobs, read from `~/.paseo/paseo-dsh-import-sync.json`. */
export interface ImportSyncConfig {
  enabled: boolean;
  /** How often the fallback pass runs, in milliseconds. */
  pollMs: number;
  /** Only consider sessions touched within this many days; `0` means no limit. */
  sinceDays: number;
  /** Upper bound on imports per pass, so one pass cannot monopolize the daemon. */
  maxPerRun: number;
  /**
   * `per-session` gives every imported session its own workspace (titled after
   * the session), which is how Paseo's own composer behaves and what makes a
   * new session visible at the top of the sidebar. `shared` reuses the
   * workspace that owns the cwd, so a directory's sessions pile up in one row.
   */
  workspaceMode: "per-session" | "shared";
  includeArchived: boolean;
  includeSubagents: boolean;
  includeBlank: boolean;
  /** Run a session that is executing right now before older idle ones. */
  runningFirst: boolean;
  /**
   * Mirror a DSH archive back into Paseo: when a session that was imported here
   * gets archived on the DSH side, archive the matching Paseo agent too. The
   * reverse direction (Paseo -> DSH) is handled by `dsh-paseo-host`'s sync.
   */
  syncArchive: boolean;
  /**
   * Pull a turn the user started in the DSH app into an agent Paseo already
   * holds. Paseo only learns about a prompt it sent itself, and a session that
   * is not open receives no events at all, so without this the row is missing
   * until the agent is reopened by hand.
   */
  syncUserMessages: boolean;
}

export const IMPORT_SYNC_DEFAULTS: Readonly<ImportSyncConfig> = Object.freeze({
  enabled: true,
  pollMs: 120_000,
  sinceDays: 7,
  maxPerRun: 3,
  workspaceMode: "per-session",
  includeArchived: false,
  includeSubagents: false,
  includeBlank: false,
  runningFirst: true,
  syncArchive: true,
  syncUserMessages: true,
});

/**
 * What this plugin already handled.
 *
 * The ledger is the guard against re-importing a session the user deleted from
 * Paseo: file-based dedupe only sees agents that still exist, so without the
 * ledger a deleted agent would come back on the next pass. A session whose
 * `updatedAt` moved past the recorded value is new activity and may return.
 */
export interface ImportSyncLedgerEntry {
  updatedAt: number;
  importedAt: number;
  agentId?: string;
  /**
   * DSH seq of the newest user turn this sync has accounted for. A larger seq
   * means the DSH app appended a message the Paseo timeline does not have yet.
   */
  lastUserSeq?: number;
}

export interface ImportPlanInput {
  sessions: readonly DshSessionSummary[];
  /** Session ids that already have a Paseo agent record with this provider. */
  importedSessionIds: ReadonlySet<string>;
  ledger: Readonly<Record<string, ImportSyncLedgerEntry>>;
  config: ImportSyncConfig;
  now?: number;
}

/** One session the sync will hand to `paseo import`. */
export interface ImportPlanEntry {
  sessionId: string;
  cwd: string;
  title: string | null;
  updatedAt: number;
  running: boolean;
}

const DAY_MS = 86_400_000;

function freshEnough(updatedAt: number, config: ImportSyncConfig, now: number): boolean {
  if (config.sinceDays <= 0) return true;
  // A row without a timestamp cannot be aged out; import it rather than hide it.
  if (updatedAt <= 0) return true;
  return now - updatedAt <= config.sinceDays * DAY_MS;
}

function alreadyHandled(
  session: DshSessionSummary,
  ledger: Readonly<Record<string, ImportSyncLedgerEntry>>,
): boolean {
  const entry = ledger[session.sessionId];
  if (entry === undefined) return false;
  // No timestamp on either side: treat the recorded handling as final.
  if (session.updatedAt <= 0) return true;
  return session.updatedAt <= entry.updatedAt;
}

/** Decide, in priority order, which sessions to import on this pass. */
export function planImports(input: ImportPlanInput): ImportPlanEntry[] {
  const now = input.now ?? Date.now();
  const { config } = input;
  const eligible: ImportPlanEntry[] = [];

  for (const session of input.sessions) {
    if (session.sessionId === "") continue;
    if (session.cwd === "") continue;
    if (input.importedSessionIds.has(session.sessionId)) continue;
    if (session.archived && !config.includeArchived) continue;
    if (session.subagent && !config.includeSubagents) continue;
    if (session.blank && !config.includeBlank) continue;
    if (!freshEnough(session.updatedAt, config, now)) continue;
    if (alreadyHandled(session, input.ledger)) continue;
    eligible.push({
      sessionId: session.sessionId,
      cwd: session.cwd,
      title: session.title,
      updatedAt: session.updatedAt,
      running: session.running,
    });
  }

  eligible.sort((left, right) => {
    if (config.runningFirst && left.running !== right.running) return left.running ? -1 : 1;
    const delta = right.updatedAt - left.updatedAt;
    if (delta !== 0) return delta;
    return left.sessionId.localeCompare(right.sessionId);
  });

  return input.config.maxPerRun > 0 ? eligible.slice(0, input.config.maxPerRun) : eligible;
}

/** Merge file-provided values over the defaults, rejecting nonsense quietly. */
export function normalizeImportSyncConfig(raw: unknown): ImportSyncConfig {
  const source = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const number = (key: keyof ImportSyncConfig, fallback: number, min: number): number => {
    const value = source[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < min) return fallback;
    return value;
  };
  const flag = (key: keyof ImportSyncConfig, fallback: boolean): boolean => {
    const value = source[key];
    return typeof value === "boolean" ? value : fallback;
  };
  const workspaceMode: ImportSyncConfig["workspaceMode"] =
    source.workspaceMode === "shared" ? "shared" : "per-session";
  const pollMsRaw = source.pollMs;
  const pollMs =
    typeof pollMsRaw === "number" && Number.isFinite(pollMsRaw)
      ? Math.max(5_000, pollMsRaw)
      : IMPORT_SYNC_DEFAULTS.pollMs;
  return {
    enabled: flag("enabled", IMPORT_SYNC_DEFAULTS.enabled),
    pollMs,
    sinceDays: number("sinceDays", IMPORT_SYNC_DEFAULTS.sinceDays, 0),
    maxPerRun: number("maxPerRun", IMPORT_SYNC_DEFAULTS.maxPerRun, 0),
    workspaceMode,
    includeArchived: flag("includeArchived", IMPORT_SYNC_DEFAULTS.includeArchived),
    includeSubagents: flag("includeSubagents", IMPORT_SYNC_DEFAULTS.includeSubagents),
    includeBlank: flag("includeBlank", IMPORT_SYNC_DEFAULTS.includeBlank),
    runningFirst: flag("runningFirst", IMPORT_SYNC_DEFAULTS.runningFirst),
    syncArchive: flag("syncArchive", IMPORT_SYNC_DEFAULTS.syncArchive),
    syncUserMessages: flag("syncUserMessages", IMPORT_SYNC_DEFAULTS.syncUserMessages),
  };
}
