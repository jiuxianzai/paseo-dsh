/**
 * Paseo 自己的插件工作区（better-paseo 的 title-helper、图片描述等）不是用户会话。
 *
 * 这类会话由 Paseo 插件在后台跑，一次只做一件小事（例如生成标题）。如果它们
 * 走 remote transport，就会在 DSH 的会话列表里变成用户看得见的第二条会话，
 * 并且每轮结束都会触发宿主的 turn/end 通知（Bark 等）。
 *
 * 所以内部会话固定走 stdio，并且使用一个独立的 DSH home：会话文件、工作区
 * 注册表、通知事件全部留在那个 home 里，桌面端看不到、也不会推送。
 *
 * 隔离 home 通过软链接共享主 home 的 profiles / 凭据 / 环境变量 / 预设 / 技能，
 * 因此不需要第二份模型配置。
 *
 * @module dsh-paseo/server/internal-session
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Paseo 插件数据目录里这些片段说明会话属于后台插件，不是用户会话。 */
const INTERNAL_MARKERS = ["/.paseo/plugin-data/", "/.paseo-plugin-data/"];

/** 需要在隔离 home 里共享的主 home 条目。 */
const SHARED_ENTRIES = ["profiles", ".credentials.yaml", ".env", ".agent-presets", "skills"];

/** 隔离 home 里会话日志的保留时长；这些日志没有用户价值，过期的直接清掉。 */
const INTERNAL_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 主 DSH home；与 DSH 自己的解析顺序一致。 */
export function dshHomeOf(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.DSH_HOME;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : join(homedir(), ".dsh");
}

/** 这条 cwd 是否属于 Paseo 后台插件。 */
export function isPaseoInternalCwd(cwd: unknown): cwd is string {
  if (typeof cwd !== "string" || cwd === "") return false;
  return INTERNAL_MARKERS.some((marker) => cwd.includes(marker));
}

/**
 * 内部会话专用的 DSH home。
 *
 * `DSH_PASEO_INTERNAL_HOME` 可以覆盖默认位置，便于排查时把状态放到别处。
 */
export function internalDshHomeOf(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.DSH_PASEO_INTERNAL_HOME;
  if (typeof override === "string" && override.trim() !== "") return override.trim();
  return join(dshHomeOf(env), "paseo-internal");
}

function linkSharedEntry(source: string, target: string): void {
  try {
    if (existsSync(target) || isDanglingLink(target)) return;
    symlinkSync(source, target);
  } catch {
    /* 共享条目缺失或不可写时保持原样；dsh 自己会给出更准确的错误 */
  }
}

function isDanglingLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 清掉隔离 home 里过期的内部会话目录；只在这个 home 内操作。 */
function pruneInternalSessions(home: string): void {
  const root = join(home, "sessions");
  let projects: string[];
  try {
    projects = readdirSync(root);
  } catch {
    return;
  }
  const deadline = Date.now() - INTERNAL_SESSION_TTL_MS;
  for (const project of projects) {
    const projectDir = join(root, project);
    let sessions: string[];
    try {
      sessions = readdirSync(projectDir);
    } catch {
      continue;
    }
    for (const session of sessions) {
      const dir = join(projectDir, session);
      try {
        if (statSync(dir).mtimeMs >= deadline) continue;
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 正在被写入的会话自然失败，下一轮再清 */
      }
    }
  }
}

/**
 * 准备好内部会话的 DSH home，返回它的路径。
 *
 * 幂等：目录、软链接、过期会话清理每次打开内部会话时都可以调用。
 */
export function prepareInternalDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = internalDshHomeOf(env);
  const base = dshHomeOf(env);
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    for (const entry of SHARED_ENTRIES) {
      const source = join(base, entry);
      if (!existsSync(source)) continue;
      linkSharedEntry(source, join(home, entry));
    }
    pruneInternalSessions(home);
  } catch {
    /* 准备失败时仍然返回路径：dsh 会立即给出可读的启动错误 */
  }
  return home;
}
