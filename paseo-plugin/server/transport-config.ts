/**
 * Which transport a new DshSession should use.
 *
 * Precedence: explicit environment variable, then
 * `~/.paseo/paseo-dsh-transport.json`, then `stdio`.
 *
 * The file exists so switching to the remote bridge does not require
 * restarting the Paseo daemon — every session open re-reads it.
 *
 * @module dsh-paseo/server/transport-config
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type TransportKind = "stdio" | "remote";

export interface TransportConfig {
  kind: TransportKind;
  socketPath: string;
}

interface TransportFile {
  transport?: unknown;
  socketPath?: unknown;
}

function dshHomeOf(env: NodeJS.ProcessEnv): string {
  const value = env.DSH_HOME;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : join(homedir(), ".dsh");
}

/** A leading `~` is the home directory, matching how the rest of the config files read. */
function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/** Resolve one transport configuration from the environment, a local file, or defaults. */
export function resolveTransportConfig(env: NodeJS.ProcessEnv = process.env): TransportConfig {
  let fromFile: TransportFile = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(homedir(), ".paseo", "paseo-dsh-transport.json"), "utf8"));
    if (parsed !== null && typeof parsed === "object") fromFile = parsed as TransportFile;
  } catch {
    /* no local override */
  }

  const envKind = typeof env.DSH_PASEO_TRANSPORT === "string" ? env.DSH_PASEO_TRANSPORT.trim() : "";
  const fileKind = typeof fromFile.transport === "string" ? fromFile.transport.trim() : "";
  const kind: TransportKind = (envKind || fileKind) === "remote" ? "remote" : "stdio";

  const envSocket = typeof env.DSH_PASEO_SOCKET === "string" ? env.DSH_PASEO_SOCKET.trim() : "";
  const fileSocket = typeof fromFile.socketPath === "string" ? fromFile.socketPath.trim() : "";
  const socketPath = expandHome(envSocket || fileSocket || join(dshHomeOf(env), "paseo-remote.sock"));

  return { kind, socketPath };
}
