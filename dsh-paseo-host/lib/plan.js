/**
 * 同步计划：把「Paseo 的 paseo-dsh 会话」与「DSH 的工作区归属」对齐。
 *
 * 纯函数，不做任何写入。插件按这份计划调用 DSH 的 workspaceRegistry，
 * CLI 用同一份计划做 dry-run 预览。
 *
 * 规则（与 README 一致）：
 *   - DSH 还没有这个会话（Paseo 刚建 agent、还没发消息）→ 跳过：不 attach，也不建项目。
 *   - Paseo 已归档 → DSH 也归档；归档的会话不建项目、不 attach。
 *   - Paseo 未归档 → 找到 cwd 对应的 DSH 工作区就 attach；没有就按需新建。
 *   - DSH 已归档、Paseo 未归档 → 默认不动（避免覆盖用户在 DSH 的主动归档）。
 *   - 子会话（origin=subagent）不参与。
 *   - Paseo agent 记录已经不在（被 Paseo 清理），但 DSH 会话还在：id 是纯
 *     uuid（DSH 官方路径生成的是 `session-<uuid>`），且 cwd 能匹配到已有
 *     DSH 工作区时，只补归属、不建项目（默认开启，可用 uuidOnlyFallback 关）。
 *
 * @module dsh-paseo-host/plan
 */
import { realpathSync } from 'node:fs';
import { isDirectory, workspaceTitleFor } from './scan.js';

/** canonical 化；失败时退回原字符串，便于做同路径判断。 */
export function canonical(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Paseo 后台插件的工作目录（title helper 等）。
 *
 * 这些不是用户会话：desktop 侧只负责把它们归档掉，不建工作区、不 attach。
 * 规则与 paseo-plugin/server/internal-session.ts 保持一致。
 */
export function isInternalCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return false;
  return cwd.includes('/.paseo/plugin-data/') || cwd.includes('/.paseo-plugin-data/');
}

/**
 * 生成同步计划。
 * @param {object} input
 * @param {Map<string, object>} input.agents - readPaseoAgents 的结果。
 * @param {Map<string, object>} input.paseoWorkspaces - readPaseoWorkspaces 的结果。
 * @param {Array<{id:string, cwd?:string, origin?:string}>} [input.headers] - DSH 会话 header；缺省时用 agent.cwd。
 * @param {{workspaces: Array<{path:string, title:string, sessionIds:string[]}>, archived:string[]}} input.dsh - readDshWorkspaceState 的结果。
 * @param {object} [options]
 * @param {boolean} [options.autoCreateWorkspace=true]
 * @param {boolean} [options.syncArchive=true]
 * @param {boolean} [options.unarchiveFromPaseo=false]
 * @param {'dirname'|'display-name'} [options.workspaceTitle='dirname']
 * @param {boolean} [options.includeArchivedPaseo=false] - 只做预览时是否也列出已归档会话。
 * @param {boolean} [options.uuidOnlyFallback=true] - 对 Paseo 已无 agent 记录的纯 uuid 会话补归属。
 * @param {string[]} [options.titleSkip]
 */
export function buildPlan(input, options = {}) {
  const autoCreateWorkspace = options.autoCreateWorkspace !== false;
  const syncArchive = options.syncArchive !== false;
  const unarchiveFromPaseo = options.unarchiveFromPaseo === true;
  const workspaceTitle = options.workspaceTitle === 'display-name' ? 'display-name' : 'dirname';
  const uuidOnlyFallback = options.uuidOnlyFallback !== false;
  const agents = input.agents ?? new Map();

  const headers = new Map();
  for (const header of input.headers ?? []) {
    if (header !== null && typeof header.id === 'string') headers.set(header.id, header);
  }

  const byPath = new Map();
  for (const workspace of input.dsh.workspaces) {
    byPath.set(canonical(workspace.path), workspace);
  }
  const archived = new Set(input.dsh.archived);

  const plan = {
    attach: [],
    create: [],
    archive: [],
    unarchive: [],
    relabel: [],
    skip: [],
  };

  for (const [sessionId, agent] of agents) {
    const header = headers.get(sessionId);
    if (header !== undefined && header.origin === 'subagent') {
      plan.skip.push({ sessionId, reason: 'subagent' });
      continue;
    }
    const cwd = typeof header?.cwd === 'string' && header.cwd.length > 0 ? header.cwd : agent.cwd;
    if (typeof cwd !== 'string' || cwd.length === 0) {
      plan.skip.push({ sessionId, reason: 'no-cwd' });
      continue;
    }

    const isArchived = agent.archivedAt !== undefined;

    if (isInternalCwd(cwd)) {
      // Paseo 后台插件的会话不应该出现在 DSH：未归档的直接归档，已归档的不再处理。
      // 新的内部会话跑在隔离的 DSH home 里，不在本 Host 的持久化中——对它们动手
      // 只会得到「未知会话」错误，所以先看一眼 headers。
      if (headers.size > 0 && !headers.has(sessionId)) {
        plan.skip.push({ sessionId, reason: 'internal-elsewhere' });
      } else if (!archived.has(sessionId)) {
        plan.archive.push({ sessionId, cwd, title: agent.title, internal: true });
      } else {
        plan.skip.push({ sessionId, reason: 'internal' });
      }
      continue;
    }

    // DSH 还没有这个会话：Paseo 刚建了 agent、还没发第一条消息（bridge/host 只在有
    // 对话时才组合会话），或者会话已经被清理。既没有可 attach 的会话，也不该为它
    // 建项目——那同样会在 DSH 里留下一条空行。等它真的有对话，下一次同步再处理。
    // headers 为空表示这一轮没读到（读失败或空 profile），此时不做判断。
    if (headers.size > 0 && !headers.has(sessionId)) {
      plan.skip.push({ sessionId, reason: 'not-in-dsh' });
      continue;
    }

    if (isArchived) {
      if (syncArchive && !archived.has(sessionId)) {
        plan.archive.push({ sessionId, cwd, title: agent.title });
      } else if (options.includeArchivedPaseo === true) {
        plan.skip.push({ sessionId, reason: 'both-archived' });
      }
      continue;
    }

    if (archived.has(sessionId)) {
      if (unarchiveFromPaseo) plan.unarchive.push({ sessionId, cwd, title: agent.title });
      else plan.skip.push({ sessionId, reason: 'archived-in-dsh' });
      continue;
    }

    const workspace = byPath.get(canonical(cwd));
    if (workspace !== undefined) {
      if (!workspace.sessionIds.includes(sessionId)) {
        plan.attach.push({ sessionId, cwd, workspacePath: workspace.path, workspaceTitle: workspace.title });
      }
      if (options.wantTitle === true) {
        plan.relabel.push({ sessionId, title: agent.title });
      }
      continue;
    }

    if (!autoCreateWorkspace) {
      plan.skip.push({ sessionId, reason: 'no-workspace' });
      continue;
    }
    if (!isDirectory(cwd)) {
      plan.skip.push({ sessionId, reason: 'cwd-missing' });
      continue;
    }
    plan.create.push({
      sessionId,
      cwd,
      title: workspaceTitleFor(agent, input.paseoWorkspaces, workspaceTitle),
    });
    if (options.wantTitle === true) {
      plan.relabel.push({ sessionId, title: agent.title });
    }
  }

  // Paseo 已经清理掉 agent 记录（或 agent 文件损坏），但 DSH 会话还在。
  // DSH 官方创建路径生成的 id 是 `session-<uuid>`；paseo-dsh 直接用 Paseo
  // 传进来的 uuid，所以纯 uuid 是一个可靠信号。只补已有工作区的归属，
  // 不自动建项目，避免为来历不明的目录造工作区。
  if (uuidOnlyFallback) {
    for (const [sessionId, header] of headers) {
      if (agents.has(sessionId)) continue;
      if (sessionId.startsWith('session-')) continue;
      if (header.origin === 'subagent') continue;
      // DSH 已归档的不动：它们本来就不在侧边栏里，补归属只会改盘不改善界面。
      if (archived.has(sessionId)) continue;
      const cwd = header.cwd;
      if (typeof cwd !== 'string' || cwd.length === 0) continue;
      if (isInternalCwd(cwd)) continue;
      const workspace = byPath.get(canonical(cwd));
      if (workspace === undefined) continue;
      if (workspace.sessionIds.includes(sessionId)) continue;
      plan.attach.push({
        sessionId,
        cwd,
        workspacePath: workspace.path,
        workspaceTitle: workspace.title,
        orphan: true,
      });
    }
  }

  return plan;
}

/** 计划是否为空。 */
export function planIsEmpty(plan) {
  return plan.attach.length === 0
    && plan.create.length === 0
    && plan.archive.length === 0
    && plan.unarchive.length === 0
    && plan.relabel.length === 0;
}
