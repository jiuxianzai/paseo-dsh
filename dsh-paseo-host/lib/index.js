/**
 * dsh-paseo-host
 *
 * DSH 侧的单一 Paseo 桥：一个包同时承担两件事，装到哪个 DSH profile 由配置决定。
 *
 * 1. **host**（desktop / headless profile）：在 Host 进程里开一个仅本机可访问的
 *    unix socket，把 session controller 的 create/resolve/prompt/cancel/follow/
 *    list/archive 暴露给 paseo-dsh 的 remote transport。socket 权限 0600，
 *    不监听 TCP —— 文件权限就是认证。
 * 2. **sync**（desktop 与 paseo profile 各取所需）：
 *    - `ownership`：把 Paseo 的 paseo-dsh 会话按 cwd 归到 DSH 工作区；
 *    - `syncArchive`：Paseo 已归档 → DSH 也归档；
 *    - `syncTitle`：把 Paseo 标题写回 DSH（只对 live 会话有效，挂 paseo profile）；
 *    - `liveStatusWrite` / `liveStatusRelay`：stdio 模式下跨进程转发运行状态。
 *
 * 这两块原先分别是 `dsh-paseo-remote-host` 和 `dsh-paseo-workspace-sync`；
 * 合并的理由是它们共享同一个 `workspaceRegistry` / `sessionPersistence`，
 * 装两次只是多一份配置和一次升级同步。remote transport 落地后，状态转发只是
 * stdio 模式的兜底，不再是主路径。
 *
 * 配置既接受分组形式（`host` / `sync` 子对象），也接受旧版的扁平键，方便从
 * 两个旧包无痛迁移。
 *
 * @module dsh-paseo-host
 */
import { HOST_DEFAULTS, startHostServer } from './host.js';
import {
  SYNC_DEFAULTS,
  startLiveStatusRelay,
  startLiveStatusWriter,
  startSyncLoop,
} from './sync.js';

export const name = 'paseo-host';
export const inject = [];

/** 旧版挂在顶层的 host 键。 */
const HOST_KEYS = ['socketPath', 'maxMessages', 'historyMessages', 'debug'];
/** 旧版挂在顶层的 sync 键。 */
const SYNC_KEYS = [
  'paseoRoot', 'intervalMs', 'initialDelayMs', 'ownership', 'syncTitle', 'syncArchive',
  'unarchiveFromPaseo', 'autoCreateWorkspace', 'workspaceTitle', 'titleSkip',
  'uuidOnlyFallback', 'dryRun', 'logFile',
];

export const DEFAULTS = Object.freeze({
  enabled: true,
  host: HOST_DEFAULTS,
  sync: SYNC_DEFAULTS,
  liveStatusWrite: false,
  liveStatusRelay: true,
  statusIntervalMs: 5000,
  statusTtlMs: 30000,
  statusResendMs: 30000,
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * 配置归一化。
 *
 * 分组写法优先；顶层同名键只在分组里缺这个键时补位，这样两版配置混写也不会
 * 出现「分组里显式 false，被顶层旧值覆盖」的情况。
 */
export function normalizeConfig(raw) {
  const source = isRecord(raw) ? raw : {};
  const host = { ...HOST_DEFAULTS };
  const sync = { ...SYNC_DEFAULTS };
  if (isRecord(source.host)) Object.assign(host, source.host);
  if (isRecord(source.sync)) Object.assign(sync, source.sync);
  for (const key of HOST_KEYS) {
    if (source[key] !== undefined && !(isRecord(source.host) && source.host[key] !== undefined)) {
      host[key] = source[key];
    }
  }
  for (const key of SYNC_KEYS) {
    if (source[key] !== undefined && !(isRecord(source.sync) && source.sync[key] !== undefined)) {
      sync[key] = source[key];
    }
  }
  return {
    enabled: source.enabled !== false,
    host,
    sync,
    liveStatusWrite: source.liveStatusWrite === true,
    liveStatusRelay: source.liveStatusRelay !== false,
    statusIntervalMs: numberOr(source.statusIntervalMs, DEFAULTS.statusIntervalMs),
    statusTtlMs: numberOr(source.statusTtlMs, DEFAULTS.statusTtlMs),
    statusResendMs: numberOr(source.statusResendMs, DEFAULTS.statusResendMs),
  };
}

/**
 * cordis 插件入口。
 *
 * 两块能力各自 `inject` 自己需要的服务：host 要 `sessionController`，sync 要
 * `sessionPersistence`。缺哪个就只少哪块，不会因为一个服务没挂上而整个插件不
 * 启动。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [config]
 */
export function apply(ctx, config = {}) {
  const options = normalizeConfig(config);
  if (!options.enabled) return;

  if (options.host.enabled !== false) {
    // Both halves install through `ctx.inject` + `scoped.effect`, so cordis
    // disposes them with the plugin; there is no extra handle to keep.
    startHostServer(ctx, options.host);
  }

  ctx.inject(['sessionPersistence'], (scoped) => {
    const syncOptions = {
      ...options.sync,
      statusIntervalMs: options.statusIntervalMs,
      statusTtlMs: options.statusTtlMs,
      statusResendMs: options.statusResendMs,
    };
    if (options.liveStatusWrite) {
      scoped.effect(() => startLiveStatusWriter(scoped, syncOptions), 'paseo-live-status-writer');
    }
    if (options.liveStatusRelay) {
      scoped.effect(() => startLiveStatusRelay(scoped, syncOptions), 'paseo-live-status-relay');
    }
    const memo = { warned: new Map(), done: new Set() };
    scoped.effect(() => startSyncLoop(scoped, syncOptions, memo), 'paseo-sync-loop');
  });
}
