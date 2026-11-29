/**
 * 只读扫描层：Paseo 的 agent / workspace 记录，以及 DSH 的 workspace.json。
 *
 * 五件事都不碰 DSH 的运行时状态：
 *   1. 找 Paseo agent：~/.paseo/agents/<escaped-cwd>/<agentId>.json；
 *   2. 只保留 provider === 'deepseek-harness-native'（paseo-dsh）的记录；
 *   3. 用 persistence.metadata.pluginProviderPersistence.data.sessionId
 *      （或 runtimeInfo.sessionId 里的 plugin:{...}）映射到 DSH 会话 id；
 *   4. 读 Paseo workspace：~/.paseo/projects/workspaces.json；
 *   5. 读 DSH workspace：~/.dsh/storages/workspace.json。
 *
 * @module dsh-paseo-host/scan
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

/** DSH 数据根；`DSH_HOME` 与 DSH 自己的解析顺序一致。 */
export function dshHome() {
  const env = process.env.DSH_HOME;
  return typeof env === 'string' && env.trim() ? env.trim() : join(homedir(), '.dsh');
}

/** Paseo 数据根；默认 ~/.paseo。 */
export function paseoHome(configured) {
  const value = typeof configured === 'string' ? configured.trim() : '';
  return value || join(homedir(), '.paseo');
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** 递归列出目录下的 .json 文件；目录不存在返回空数组。 */
function listJsonFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith('.json')) out.push(path);
    }
  };
  walk(root);
  return out;
}

/** 从一条 Paseo agent 记录里取它对应的 DSH 会话 id。 */
export function dshSessionIdOf(agent) {
  if (agent === null || typeof agent !== 'object') return undefined;
  const metadata = agent.persistence?.metadata;
  const nested = metadata?.pluginProviderPersistence?.data?.sessionId;
  if (typeof nested === 'string' && nested.length > 0) return nested;

  const raw = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  if (raw.startsWith('plugin:')) {
    try {
      const decoded = JSON.parse(raw.slice('plugin:'.length));
      const id = decoded?.data?.sessionId;
      if (typeof id === 'string' && id.length > 0) return id;
    } catch {
      return undefined;
    }
  }
  return raw;
}

/**
 * 扫 Paseo 的 agent 记录，返回 `dshSessionId -> agent`。
 * 只收 paseo-dsh（deepseek-harness-native）的根会话；其他 provider 与会话无关。
 */
export function readPaseoAgents(root) {
  const agents = new Map();
  for (const file of listJsonFiles(join(root, 'agents'))) {
    const agent = readJson(file);
    if (agent === null || typeof agent !== 'object') continue;
    if (agent.provider !== 'deepseek-harness-native') continue;
    const sessionId = dshSessionIdOf(agent);
    if (sessionId === undefined) continue;
    if (typeof agent.cwd !== 'string' || agent.cwd.length === 0) continue;
    agents.set(sessionId, {
      sessionId,
      agentId: typeof agent.id === 'string' ? agent.id : undefined,
      cwd: agent.cwd,
      title: typeof agent.title === 'string' ? agent.title : undefined,
      archivedAt: typeof agent.archivedAt === 'string' ? agent.archivedAt : undefined,
      workspaceId: typeof agent.workspaceId === 'string' ? agent.workspaceId : undefined,
      updatedAt: typeof agent.updatedAt === 'string' ? agent.updatedAt : undefined,
      file,
    });
  }
  return agents;
}

/** 读 Paseo workspace 列表，返回 `workspaceId -> workspace`。 */
export function readPaseoWorkspaces(root) {
  const list = readJson(join(root, 'projects', 'workspaces.json'));
  const workspaces = new Map();
  if (!Array.isArray(list)) return workspaces;
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    if (typeof item.workspaceId !== 'string' || item.workspaceId.length === 0) continue;
    workspaces.set(item.workspaceId, item);
  }
  return workspaces;
}

/** 读 DSH 的 workspace.json，返回 `{ initialized, workspaces: [{path, title, sessionIds}] }`。 */
export function readDshWorkspaceState(home) {
  const file = join(home, 'storages', 'workspace.json');
  const state = readJson(file);
  const table = state?.tables?.workspaces;
  const workspaces = [];
  if (table !== null && typeof table === 'object') {
    for (const [id, record] of Object.entries(table)) {
      if (record === null || typeof record !== 'object') continue;
      workspaces.push({
        id,
        path: typeof record.path === 'string' ? record.path : '',
        title: typeof record.title === 'string' ? record.title : '',
        sessionIds: Array.isArray(record.sessionIds) ? record.sessionIds.map(String) : [],
      });
    }
  }
  const archived = Array.isArray(state?.global?.archivedSessionIds)
    ? state.global.archivedSessionIds.map(String)
    : [];
  return { initialized: state?.global?.initialized === true, workspaces, archived };
}

/** 目录是否存在且确实是目录。 */
export function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 新项目的标题：目录名（Paseo 的 displayName 在 worktree 上常常只是 "main"）。 */
export function workspaceTitleFor(agent, paseoWorkspaces, mode = 'dirname') {
  if (mode === 'display-name') {
    const display = agent.workspaceId === undefined ? undefined : paseoWorkspaces.get(agent.workspaceId)?.displayName;
    if (typeof display === 'string' && display.length > 0) return display;
  }
  return basename(agent.cwd);
}

/** Paseo 标题里这些默认占位名不值得写进 DSH。 */
export const DEFAULT_TITLE_SKIP = [
  '新对话',
  '新会话',
  'New chat',
  'New session',
  'Untitled',
  '未命名',
  'Untitled session',
];

/** 判断一条 Paseo 标题是否值得同步。 */
export function isUsefulTitle(title, skip = DEFAULT_TITLE_SKIP) {
  if (typeof title !== 'string') return false;
  const value = title.trim();
  if (value.length === 0) return false;
  return !skip.includes(value);
}

/** 汇总一遍只读数据，供 CLI 与插件共用。 */
export function scan(config = {}) {
  const home = dshHome();
  const paseo = paseoHome(config.paseoRoot);
  return {
    home,
    paseoRoot: paseo,
    agents: readPaseoAgents(paseo),
    paseoWorkspaces: readPaseoWorkspaces(paseo),
    dsh: readDshWorkspaceState(home),
    hasDsh: existsSync(home),
  };
}


let agentsCache = { root: '', at: 0, value: null };

/**
 * Cached Paseo agent scan. Paseo writes one JSON per agent; the full walk is
 * cheap but happens in every paseo session process, so a short TTL keeps N
 * concurrent sessions from each re-reading the tree every tick.
 */
export function readPaseoAgentsCached(root, ttlMs = 5000) {
  const now = Date.now();
  if (agentsCache.value !== null && agentsCache.root === root && now - agentsCache.at < ttlMs) {
    return agentsCache.value;
  }
  const value = readPaseoAgents(root);
  agentsCache = { root, at: now, value };
  return value;
}

/** Force the next read to hit disk; a filesystem event proves the cache is stale. */
export function invalidatePaseoAgentsCache() {
  agentsCache = { root: '', at: 0, value: null };
}
