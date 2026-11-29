/**
 * dsh-paseo-host
 *
 * 为什么存在：paseo-dsh 用 `ctx.agents.create({ sessionId, meta: { cwd } })` 创建
 * 每个 Paseo 会话，绕过了 `dsh-api-session-controller` 里创建后显式调用的
 * `workspace.attachSession()`。DSH 的工作区归属只看 workspace.json 的 sessionIds，
 * 所以这些会话在 DSH / DSH Remote 里永远落在「未分组」。
 *
 * 这个插件补上那一步：
 *   - 归属（ownership）：按会话 header 的 cwd 找到 DSH 工作区，没有就按需新建，
 *     然后 attach。推荐挂在 desktop profile —— 它是 workspace.json 的唯一写者，
 *     避免和 paseo 子进程并发写同一个 single-layout 单元互相覆盖。
 *   - 标题（title）：只能改 live 会话（sessionTitle.rename 要求会话在本进程的
 *     Session store 里），所以这部分要挂在 paseo profile，随会话进程一起运行。
 *   - 归档（archive）：Paseo 已归档的 paseo-dsh 会话，在 DSH 里也归档；默认不做
 *     反向恢复，避免覆盖用户在 DSH 的主动归档。
 *
 * 配置分两处（见 README）：desktop 用 ownership: true / syncTitle: false；
 * paseo profile 用 ownership: false / syncTitle: true。
 *
 * @module dsh-paseo-host
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildPlan, planIsEmpty } from './plan.js';
import {
  dshHome, invalidatePaseoAgentsCache, isDirectory, isUsefulTitle, paseoHome, readDshWorkspaceState, readPaseoAgentsCached, readPaseoWorkspaces,
} from './scan.js';

const LOG_MAX_BYTES = 512 * 1024;

export const SYNC_DEFAULTS = {
  enabled: true,
  /** Paseo 数据根；空串 = ~/.paseo。 */
  paseoRoot: '',
  /** 轮询间隔；新建会话后最迟这么久进入工作区。 */
  intervalMs: 120000,
  /** 首次扫描延迟，给 workspace registry / sessionPersistence 留启动时间。 */
  initialDelayMs: 4000,
  /** 是否补工作区归属（desktop profile 用）。 */
  ownership: true,
  /** 是否同步标题（paseo profile 用；只能改 live 会话）。 */
  syncTitle: false,
  /** 是否同步归档状态（Paseo 已归档 → DSH 归档）。 */
  syncArchive: true,
  /** Paseo 未归档时是否把 DSH 已归档的会话恢复；默认关闭，避免误伤。 */
  unarchiveFromPaseo: false,
  /** cwd 没有 DSH 工作区时是否自动新建。 */
  autoCreateWorkspace: true,
  /** 新工作区标题取目录名还是 Paseo 的 displayName。 */
  workspaceTitle: 'dirname',
  /** 跳过这些 Paseo 默认标题，不写进 DSH。 */
  titleSkip: undefined,
  /** Paseo 已无记录的纯 uuid 会话是否补归属。 */
  uuidOnlyFallback: true,
  /** 只写日志，不做任何写入。 */
  dryRun: false,
  /** 日志文件；空串 = <DSH_HOME>/paseo-host.log。 */
  logFile: '',
  /** paseo 侧：把会话的 running 状态写到共享目录（desktop 的 relay 读取）。 */
  liveStatusWrite: false,
  /** desktop 侧：把共享目录里的 running 状态转发成 api-session/status 事件。 */
  liveStatusRelay: true,
  /** 状态读写间隔。 */
  statusIntervalMs: 5000,
  /** 状态新鲜度上限；超过视为进程已退出，按 idle 处理。 */
  statusTtlMs: 30000,
  /** 每隔多久无条件重发一次状态，覆盖客户端重连后的 session/list。 */
  statusResendMs: 30000,
};

/** paseo 进程与 desktop 进程之间唯一的共享状态目录。 */
function liveStatusDir() {
  return join(dshHome(), 'paseo-host-live');
}

/** 原子写一个会话的运行状态；文件按会话拆分，多个 paseo 进程不会互写。 */
export function writeLiveStatus(sessionId, running) {
  try {
    const dir = liveStatusDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${sessionId}.json`);
    const temporary = join(dir, `.${sessionId}.${process.pid}.tmp`);
    writeFileSync(temporary, JSON.stringify({ sessionId, running: running === true, at: Date.now() }));
    renameSync(temporary, file);
  } catch {
    /* 状态写不出来不影响会话本身 */
  }
}

/** 读所有状态文件；过期或损坏的按不存在处理。 */
export function readLiveStatuses(ttlMs, now = Date.now()) {
  const statuses = new Map();
  let names;
  try {
    names = readdirSync(liveStatusDir());
  } catch {
    return statuses;
  }
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    try {
      const record = JSON.parse(readFileSync(join(liveStatusDir(), name), 'utf8'));
      if (record === null || typeof record !== 'object') continue;
      if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) continue;
      const fresh = typeof record.at === 'number' && now - record.at <= ttlMs;
      statuses.set(record.sessionId, fresh && record.running === true);
    } catch {
      /* 半写文件或损坏：下一轮再读 */
    }
  }
  return statuses;
}

/** Is this process the DSH desktop host that owns the socket? */
function isPaseoSessionProcess() {
  return !process.argv.some(argument => String(argument).includes('dsh-desktop-host'));
}

/** A live desktop host means another process already writes `workspace.json`. */
function handedToDesktopHost() {
  try {
    return existsSync(join(dshHome(), 'paseo-remote.sock'));
  } catch {
    return false;
  }
}

function logFileOf(options) {
  const configured = typeof options.logFile === 'string' ? options.logFile.trim() : '';
  return configured || join(dshHome(), 'paseo-host.log');
}

function appendLog(file, level, message, detail) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    try {
      if (statSync(file).size > LOG_MAX_BYTES) {
        // Truncate, not "append nothing": the previous form left the file at
        // its current size and let it grow without bound.
        writeFileSync(file, '');
      }
    } catch {
      /* 文件还不存在 */
    }
    const line = JSON.stringify({
      at: new Date().toISOString(),
      level,
      message,
      ...(detail === undefined ? {} : { detail }),
    });
    appendFileSync(file, line + '\n');
  } catch {
    /* 日志写不出来不影响同步 */
  }
}

function errorText(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function sessionIdOf(value) {
  return typeof value === 'string' ? value : String(value);
}

/**
 * 执行一轮同步。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 已注入 sessionPersistence 的上下文。
 * @param {object} options - 合并后的配置。
 * @param {{warned: Map<string, string>, done: Set<string>}} memo - 进程内节流状态。
 */
export async function tick(ctx, options, memo) {
  const persistence = ctx.get('sessionPersistence');
  if (persistence === undefined) return;
  const registry = ctx.get('workspaceRegistry');

  const paseoRoot = paseoHome(options.paseoRoot);
  const agents = readPaseoAgentsCached(paseoRoot);
  if (agents.size === 0) {
    const key = 'no-paseo-agents';
    if (!memo.warned.has(key)) {
      memo.warned.set(key, paseoRoot);
      appendLog(logFileOf(options), 'info', '没有找到 paseo-dsh 的 agent 记录，等待中', { paseoRoot });
    }
    return;
  }
  const paseoWorkspaces = readPaseoWorkspaces(paseoRoot);

  // `workspace.json` uses a single-layout store where the in-memory unit wins on
  // every write. If a desktop host is alive in this DSH home, it is the writer:
  // a paseo session process doing ownership as well would silently drop its
  // changes on the next desktop save. The config already says `ownership: false`
  // for the paseo profile; this is the guard for a misconfigured one.
  const ownership = options.ownership === true && !(handedToDesktopHost() && isPaseoSessionProcess());
  if (options.ownership === true && !ownership && !memo.warned.has('ownership-delegated')) {
    memo.warned.set('ownership-delegated', 'delegated');
    appendLog(logFileOf(options), 'info', '桌面宿主在线，归属交由它负责', { reason: 'desktop-host-present' });
  }

  // paseo profile 只做标题：只看本进程 live 的会话，避免每个会话进程都去读
  // 全部 1000+ 个 header。desktop profile 要补历史，才需要全量列表。
  let headers;
  if (registry !== undefined && ownership) {
    headers = (await persistence.list()).map(snapshot => snapshot.header);
  } else {
    headers = (ctx.get('sessions')?.list() ?? []).map(session => session.header);
  }
  let workspaces;
  let archived;
  if (registry !== undefined) {
    workspaces = registry.list().map(workspace => ({
      path: workspace.path,
      title: workspace.title,
      sessionIds: [...workspace.sessionIds],
    }));
    archived = registry.archivedSessionIds.map(sessionIdOf);
  } else {
    // paseo profile 没有挂 dsh-workspace；只做标题时读一份快照用于分组判断。
    const state = readDshWorkspaceState(dshHome());
    workspaces = state.workspaces;
    archived = state.archived;
  }

  const plan = buildPlan({
    agents,
    paseoWorkspaces,
    headers,
    dsh: { workspaces, archived },
  }, {
    autoCreateWorkspace: options.autoCreateWorkspace,
    syncArchive: options.syncArchive,
    unarchiveFromPaseo: options.unarchiveFromPaseo,
    workspaceTitle: options.workspaceTitle,
    uuidOnlyFallback: options.uuidOnlyFallback,
    wantTitle: options.syncTitle === true,
  });

  const file = logFileOf(options);
  const dryRun = options.dryRun === true;
  const summary = {
    attach: plan.attach.length,
    create: plan.create.length,
    archive: plan.archive.length,
    unarchive: plan.unarchive.length,
    relabel: plan.relabel.length,
    skip: plan.skip.length,
  };

  const note = (key, level, message, detail) => {
    if (memo.warned.get(key) === message) return;
    // Bounded: session-scoped warnings are one per session at most, but a very
    // large account must not grow this process-lifetime map without limit.
    if (memo.warned.size >= 500) memo.warned.clear();
    memo.warned.set(key, message);
    appendLog(file, level, message, detail);
    if (level === 'warn') ctx.logger?.warn?.(`[paseo-host] ${message}`);
    else ctx.logger?.info?.(`[paseo-host] ${message}`);
  };

  if (registry !== undefined && ownership) {
    if (planIsEmpty(plan) === false) note('plan', 'info', dryRun ? 'dry-run 计划' : '开始同步', summary);
  }

  const ensureMembership = async (item) => {
    const sessionId = item.sessionId;
    const cwd = item.cwd;
    if (dryRun) {
      note(`attach:${sessionId}`, 'info', `将加入工作区：${cwd}`, { sessionId });
      return;
    }
    let workspace = await registry.resolveByPath(cwd);
    if (workspace === undefined) {
      if (options.autoCreateWorkspace === false || !isDirectory(cwd)) {
        note(`skip:${sessionId}`, 'warn', `没有可用的工作区，跳过：${cwd}`, { sessionId });
        return;
      }
      workspace = await registry.create(cwd, item.title ?? undefined);
      note(`create:${sessionId}`, 'info', `已新建工作区：${workspace.title} (${workspace.path})`, { sessionId });
    }
    if (![...workspace.sessionIds].includes(sessionId)) {
      await workspace.attachSession(sessionId);
      note(`attach:${sessionId}`, 'info', `已加入工作区：${workspace.title}`, { sessionId, workspacePath: workspace.path });
    }
    memo.done.add(sessionId);
  };

  if (registry !== undefined && ownership) {
    for (const item of plan.attach) {
      try {
        await ensureMembership(item);
      } catch (error) {
        note(`attach-error:${item.sessionId}`, 'warn', `加入工作区失败：${item.sessionId}`,
          { sessionId: item.sessionId, error: errorText(error) });
      }
    }
    for (const item of plan.create) {
      try {
        await ensureMembership(item);
      } catch (error) {
        note(`create-error:${item.sessionId}`, 'warn', `新建工作区失败：${item.sessionId}`,
          { sessionId: item.sessionId, error: errorText(error) });
      }
    }

    for (const item of plan.archive) {
      if (!options.syncArchive) continue;
      if (dryRun) {
        note(`archive:${item.sessionId}`, 'info',
          item.internal ? `将归档内部插件会话：${item.sessionId}` : `将归档：${item.sessionId}`,
          { sessionId: item.sessionId, internal: item.internal === true });
        continue;
      }
      try {
        await registry.archiveSession(item.sessionId);
        note(`archive:${item.sessionId}`, 'info',
          item.internal ? `已归档内部插件会话：${item.sessionId}` : `已归档：${item.sessionId}`,
          { sessionId: item.sessionId, internal: item.internal === true });
      } catch (error) {
        note(`archive-error:${item.sessionId}`, 'warn', `归档失败：${item.sessionId}`,
          { sessionId: item.sessionId, error: errorText(error) });
      }
    }

    for (const item of plan.unarchive) {
      if (!options.unarchiveFromPaseo) continue;
      if (dryRun) {
        note(`unarchive:${item.sessionId}`, 'info', `将恢复：${item.sessionId}`, { sessionId: item.sessionId });
        continue;
      }
      try {
        await registry.unarchiveSession(item.sessionId);
        note(`unarchive:${item.sessionId}`, 'info', `已恢复：${item.sessionId}`, { sessionId: item.sessionId });
      } catch (error) {
        note(`unarchive-error:${item.sessionId}`, 'warn', `恢复失败：${item.sessionId}`,
          { sessionId: item.sessionId, error: errorText(error) });
      }
    }

    if (!dryRun && planIsEmpty(plan) === false) note('done', 'info', '同步完成', summary);
  }

  if (options.syncTitle) {
    const sessions = ctx.get('sessions');
    const titles = ctx.get('sessionTitle');
    if (sessions !== undefined && titles !== undefined) {
      for (const item of plan.relabel) {
        const agent = agents.get(item.sessionId);
        if (agent === undefined || !isUsefulTitle(agent.title, options.titleSkip)) continue;
        const session = sessions.get(item.sessionId);
        if (session === undefined) continue;
        if (dryRun) {
          note(`title:${item.sessionId}`, 'info', `将同步标题：${agent.title}`, { sessionId: item.sessionId });
          continue;
        }
        try {
          const current = titles.get(session)?.title;
          if (current === agent.title) continue;
          titles.rename(session, agent.title);
          note(`title:${item.sessionId}`, 'info', `已同步标题：${agent.title}`, { sessionId: item.sessionId });
        } catch (error) {
          note(`title-error:${item.sessionId}`, 'warn', `同步标题失败：${item.sessionId}`,
            { sessionId: item.sessionId, error: errorText(error) });
        }
      }
    }
  }
}

/**
 * paseo profile：把本进程里根会话的运行状态写到共享目录。
 * 每 5 秒刷新一次 at，desktop 侧据此判断进程是否还活着。
 */
export function startLiveStatusWriter(ctx, options) {
  const states = new Map();
  const intervalMs = Math.max(1000, Number(options.statusIntervalMs) || 5000);
  const remember = (agent, running) => {
    if (agent === undefined || agent === null) return;
    const sessionId = String(agent.id);
    const session = ctx.get('sessions')?.get(agent.id);
    if (session?.header?.origin === 'subagent') return;
    states.set(sessionId, running === true);
    writeLiveStatus(sessionId, running === true);
  };
  const disposers = [
    ctx.on('agent/status', ({ agent, status }) => remember(agent, status === 'running')),
    ctx.on('agent/created', ({ agent }) => remember(agent, agent?.status === 'running')),
    ctx.on('agent/disposed', ({ agent }) => {
      if (agent === undefined || agent === null) return;
      const sessionId = String(agent.id);
      states.set(sessionId, false);
      writeLiveStatus(sessionId, false);
    }),
  ];
  const heartbeat = setInterval(() => {
    for (const [sessionId, running] of states) writeLiveStatus(sessionId, running);
  }, intervalMs);
  return () => {
    for (const dispose of disposers) dispose();
    clearInterval(heartbeat);
    for (const sessionId of states.keys()) writeLiveStatus(sessionId, false);
  };
}

/**
 * desktop profile：读共享目录，把 running 变化转发成 `api-session/status`。
 * 客户端重连后会先拉 session/list（冷会话的 running 恒为 false），所以每
 * `statusResendMs` 无条件重发一次，覆盖那次覆盖。
 */
export function relayLiveStatuses(ctx, options, state) {
  const intervalMs = Math.max(1000, Number(options.statusIntervalMs) || 5000);
  const ttlMs = Math.max(intervalMs, Number(options.statusTtlMs) || 30000);
  const resendMs = Number.isFinite(Number(options.statusResendMs))
    ? Math.max(0, Number(options.statusResendMs))
    : 30000;
  const { last, lastSent } = state;
  const statuses = readLiveStatuses(ttlMs);
  const now = Date.now();
  for (const [sessionId, running] of statuses) {
    const previous = last.get(sessionId);
    const sentAt = lastSent.get(sessionId) ?? 0;
    if (previous !== running || now - sentAt >= resendMs) {
      ctx.emit('api-session/status', sessionId, running);
      if (previous !== running) {
        appendLog(logFileOf(options), 'info', `状态同步：${running ? '运行中' : '已完成'}`, { sessionId });
      }
      last.set(sessionId, running);
      lastSent.set(sessionId, now);
    }
  }
  // 文件消失或过期：把还挂着的 running 收回。
  for (const [sessionId, running] of [...last]) {
    if (statuses.has(sessionId)) continue;
    if (running) {
      ctx.emit('api-session/status', sessionId, false);
      last.set(sessionId, false);
      lastSent.set(sessionId, now);
    }
  }
}

export function startLiveStatusRelay(ctx, options) {
  const state = { last: new Map(), lastSent: new Map() };
  const intervalMs = Math.max(1000, Number(options.statusIntervalMs) || 5000);
  const tick = () => relayLiveStatuses(ctx, options, state);
  const first = setTimeout(tick, 1500);
  const timer = setInterval(tick, intervalMs);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

/**
 * 同步循环。
 *
 * 只负责「什么时候跑」：首轮延迟给 workspace registry / sessionPersistence 留
 * 启动时间，之后按 `intervalMs` 轮询。具体做什么全在 {@link tick} 里。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} options 合并后的配置
 * @param {{warned: Map<string,string>, done: Set<string>}} memo
 * @returns {() => void} 取消循环
 */
export function startSyncLoop(ctx, options, memo) {
  let stopped = false;
  let running = false;
  let pendingRun = false;
  const run = () => {
    if (stopped) return;
    // An event that lands mid-pass must not be dropped: the fallback interval
    // is minutes away, so queue one more pass for right after this one.
    if (running) {
      pendingRun = true;
      return;
    }
    running = true;
    void tick(ctx, options, memo)
      .catch(error => {
        appendLog(logFileOf(options), 'error', '同步轮次失败', { error: errorText(error) });
        ctx.logger?.warn?.(`[paseo-host] ${errorText(error)}`);
      })
      .finally(() => {
        running = false;
        if (pendingRun && !stopped) {
          pendingRun = false;
          run();
        }
      });
  };
  // Event-driven: an archive or unarchive rewrites the agent record, and a new
  // agent appears as a new JSON file. Watching the tree turns the old 30s poll
  // into a sub-second reaction; the interval below stays as a fallback for
  // missed events (watch limits, plugin reload).
  const paseoRoot = paseoHome(options.paseoRoot);
  let watcher;
  let watchTimer;
  try {
    watcher = watch(join(paseoRoot, 'agents'), { recursive: true }, (_event, filename) => {
      if (filename === null || !String(filename).endsWith('.json')) return;
      if (watchTimer !== undefined) clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        watchTimer = undefined;
        invalidatePaseoAgentsCache();
        run();
      }, 1500);
      watchTimer.unref?.();
    });
    watcher.on('error', () => {
      watcher?.close();
      watcher = undefined;
    });
  } catch {
    watcher = undefined; // the poll fallback still covers it
  }

  // A sub-5s loop would re-scan every session file on each tick; treat anything
  // below that as a misconfiguration and clamp up.
  const interval = Math.max(5000, Number(options.intervalMs) || SYNC_DEFAULTS.intervalMs);
  appendLog(logFileOf(options), 'info', '同步循环已启动', {
    pid: process.pid,
    profile: process.env.DSH_PASEO_PROFILE || process.env.DSH_PROFILE || 'unknown',
    dshHome: process.env.DSH_HOME || '',
    argv: process.argv.slice(1, 3),
    intervalMs: interval,
    ownership: options.ownership === true,
    syncTitle: options.syncTitle === true,
    syncArchive: options.syncArchive !== false,
  });
  const first = setTimeout(run, Math.max(0, Number(options.initialDelayMs) || 0));
  const timer = setInterval(run, interval);
  return () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
    if (watchTimer !== undefined) clearTimeout(watchTimer);
    watcher?.close();
    watcher = undefined;
  };
}
