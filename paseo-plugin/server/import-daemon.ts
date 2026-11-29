/**
 * Daemon-side import for the DSH → Paseo sync.
 *
 * The plugin API (`PaseoApi`) exposes agents/workspaces/terminals but not
 * imports, so this module opens its own short-lived daemon client with the
 * same local credential the CLI uses. That buys the one thing the CLI cannot
 * do: `import_agent_request` accepts a `workspaceId`, so a session can land in
 * a workspace of its own — the shape Paseo's own composer produces, and the
 * reason an imported session is visible in the sidebar instead of folded into
 * an older workspace.
 *
 * The connection is per pass, not per session: one WebSocket for every import
 * in that pass, closed in a `finally`.
 *
 * @module dsh-paseo/server/import-daemon
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A session the sync wants to bring into Paseo. */
export interface ImportTarget {
  sessionId: string;
  cwd: string;
  title: string | null;
}

export interface ImportedAgent {
  agentId: string;
  workspaceId?: string;
  /** The daemon path never reports this; kept so callers share one result shape. */
  alreadyImported?: false;
}

/** One connection's worth of import work. */
export interface DaemonImporter {
  /** Create a workspace titled after the session, then import into it. */
  importIntoOwnWorkspace(target: ImportTarget): Promise<ImportedAgent>;
  /** Let the daemon pick the workspace that owns the cwd (shared mode). */
  importIntoSharedWorkspace(target: ImportTarget): Promise<ImportedAgent>;
  /** Archive one agent the daemon already owns (DSH → Paseo archive mirror). */
  archiveAgent(agentId: string): Promise<void>;
  close(): Promise<void>;
}

export interface DaemonImporterOptions {
  /** Local state directory; defaults to `~/.paseo`. */
  paseoHome: string;
  /** Override the endpoint; defaults to this home's `daemon.listen`. */
  connection?: string;
  log?: (line: string) => void;
}

interface DaemonConfigFile {
  daemon?: { listen?: unknown };
}

function readLocalCredential(paseoHome: string): string | undefined {
  try {
    const token = readFileSync(join(paseoHome, "local-credential"), "utf8").trim();
    return token === "" ? undefined : token;
  } catch {
    return undefined;
  }
}

/**
 * Where the daemon listens. `daemon.listen` is either `host:port` or a unix
 * socket path; the client takes both, plus the `unix://` prefix for the latter.
 */
export function resolveDaemonConnection(paseoHome: string): string | null {
  let listen: unknown;
  try {
    const config = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8")) as DaemonConfigFile;
    listen = config.daemon?.listen;
  } catch {
    return null;
  }
  if (typeof listen !== "string" || listen.trim() === "") return null;
  const value = listen.trim();
  if (value.startsWith("/") || value.startsWith("~")) return `unix://${value}`;
  return value;
}

/** Paseo's provider handle for a DSH session id, as the daemon expects it. */
export function providerHandleFor(sessionId: string): string {
  return `plugin:${JSON.stringify({ version: 1, data: { sessionId } })}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `@getpaseo/client` is an optional peer supplied by Paseo's toolchain, not a
 * dependency of this package. Loading it lazily keeps a missing or
 * version-drifted copy from failing the plugin's whole import graph: the sync
 * then reports the daemon path as unavailable and falls back to the CLI.
 */
type CreateHostClient = typeof import("@getpaseo/client/node").createHostClient;

async function loadCreateHostClient(
  log?: (line: string) => void,
): Promise<CreateHostClient | null> {
  try {
    const { createHostClient } = await import("@getpaseo/client/node");
    return createHostClient;
  } catch (error) {
    log?.(`daemon client unavailable: ${messageOf(error)}`);
    return null;
  }
}

/**
 * Open a daemon client, or `null` when the daemon cannot be reached. A missing
 * credential is not an error: it means this home is not locally authenticated,
 * and the caller falls back to the CLI.
 */
export async function connectDaemonImporter(
  options: DaemonImporterOptions,
): Promise<DaemonImporter | null> {
  const connection = options.connection ?? resolveDaemonConnection(options.paseoHome);
  if (connection === null) return null;
  const credential = readLocalCredential(options.paseoHome);
  if (credential === undefined) return null;

  const createHostClient = await loadCreateHostClient(options.log);
  if (createHostClient === null) return null;

  const client = createHostClient(connection, {
    clientId: "paseo-dsh-import-sync",
    clientType: "cli",
    appVersion: "0.0.0",
    localCredential: () => credential,
    connectTimeoutMs: 10_000,
    reconnect: { enabled: false },
  });
  try {
    await client.connect();
  } catch (error) {
    await client.close().catch(() => {});
    options.log?.(`daemon client unavailable: ${messageOf(error)}`);
    return null;
  }

  const importInto = async (target: ImportTarget, workspaceId?: string): Promise<ImportedAgent> => {
    const agent = await client.importAgent({
      providerId: "deepseek-harness-native",
      providerHandleId: providerHandleFor(target.sessionId),
      cwd: target.cwd,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    });
    const agentId = (agent as { id?: unknown }).id;
    if (typeof agentId !== "string") throw new Error("import returned no agent id");
    return { agentId, ...(workspaceId === undefined ? {} : { workspaceId }) };
  };

  return {
    async importIntoOwnWorkspace(target: ImportTarget): Promise<ImportedAgent> {
      const created = await client.createWorkspace({
        source: { kind: "directory", path: target.cwd },
        ...(target.title !== null && target.title !== "" ? { title: target.title } : {}),
      });
      const workspaceId = (created as { workspace?: { id?: unknown } })?.workspace?.id;
      if (typeof workspaceId !== "string") throw new Error("workspace create returned no id");
      try {
        return await importInto(target, workspaceId);
      } catch (error) {
        // Never leave an empty workspace behind because the import failed.
        await client.archiveWorkspace(workspaceId).catch(() => {});
        throw error;
      }
    },
    importIntoSharedWorkspace(target: ImportTarget): Promise<ImportedAgent> {
      return importInto(target);
    },
    async archiveAgent(agentId: string): Promise<void> {
      await client.archiveAgent(agentId);
    },
    async close(): Promise<void> {
      await client.close().catch(() => {});
    },
  };
}
