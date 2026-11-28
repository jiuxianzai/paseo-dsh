import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { tick } from '../lib/sync.js';

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-paseo-sync-run-'));
  const project = join(home, 'project');
  mkdirSync(project, { recursive: true });
  const paseo = join(home, 'paseo');
  const agentDir = join(paseo, 'agents', 'project');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'paseo-1.json'), JSON.stringify({
    id: 'paseo-1',
    provider: 'deepseek-harness-native',
    cwd: project,
    title: '修一下登录',
    workspaceId: 'wks_1',
    persistence: {
      metadata: {
        pluginProviderPersistence: { version: 1, data: { sessionId: 'a1' } },
      },
    },
  }));
  mkdirSync(join(paseo, 'projects'), { recursive: true });
  writeFileSync(join(paseo, 'projects', 'workspaces.json'), JSON.stringify([
    { workspaceId: 'wks_1', cwd: project, displayName: 'project' },
  ]));
  mkdirSync(join(home, 'storages'), { recursive: true });
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: {} },
  }));
  process.env.DSH_HOME = home;
  return { home, project, paseo };
}

function makeContext(overrides = {}) {
  const calls = [];
  const workspace = {
    path: overrides.project,
    title: 'project',
    sessionIds: [],
    attachSession: async (sessionId) => {
      calls.push(['attach', sessionId]);
      workspace.sessionIds.push(sessionId);
    },
  };
  const session = { id: 'a1', header: { id: 'a1', cwd: overrides.project } };
  const registry = {
    list: () => [workspace],
    archivedSessionIds: [],
    resolveByPath: async () => workspace,
    create: async () => workspace,
    archiveSession: async (sessionId) => { calls.push(['archive', sessionId]); },
    unarchiveSession: async (sessionId) => { calls.push(['unarchive', sessionId]); },
  };
  const services = {
    sessionPersistence: { list: async () => [{ header: { id: 'a1', cwd: overrides.project } }] },
    workspaceRegistry: registry,
    sessions: {
      get: (id) => (id === 'a1' ? session : undefined),
      list: () => [session],
    },
    sessionTitle: {
      get: () => ({ title: '旧标题' }),
      rename: (target, title) => { calls.push(['rename', target.id, title]); },
    },
    ...overrides.services,
  };
  const ctx = {
    get: (name) => services[name],
    logger: { info: () => {}, warn: () => {} },
  };
  return { ctx, calls, workspace, session };
}

const baseOptions = {
  paseoRoot: '',
  ownership: false,
  syncTitle: true,
  syncArchive: false,
  autoCreateWorkspace: true,
  intervalMs: 1000,
  initialDelayMs: 0,
};

test('只开标题时：rename 到 Paseo 标题，且不写工作区', async () => {
  const { project } = fixture();
  const { ctx, calls } = makeContext({ project });
  const memo = { warned: new Map(), done: new Set() };
  await tick(ctx, { ...baseOptions, paseoRoot: join(process.env.DSH_HOME, 'paseo') }, memo);
  assert.deepEqual(calls, [['rename', 'a1', '修一下登录']]);
});

test('开归属时：attach 到已有工作区', async () => {
  const { project } = fixture();
  const { ctx, calls } = makeContext({ project });
  const memo = { warned: new Map(), done: new Set() };
  await tick(ctx, {
    ...baseOptions,
    paseoRoot: join(process.env.DSH_HOME, 'paseo'),
    ownership: true,
    syncTitle: false,
  }, memo);
  assert.ok(calls.some(call => call[0] === 'attach' && call[1] === 'a1'));
});

test('Paseo 已归档：archive，且不同步标题', async () => {
  const { project, paseo } = fixture();
  const agentFile = join(paseo, 'agents', 'project', 'paseo-1.json');
  writeFileSync(agentFile, JSON.stringify({
    id: 'paseo-1',
    provider: 'deepseek-harness-native',
    cwd: project,
    title: '修一下登录',
    archivedAt: '2026-11-20T00:00:00.000Z',
    persistence: { metadata: { pluginProviderPersistence: { data: { sessionId: 'a1' } } } },
  }));
  const { ctx, calls } = makeContext({ project });
  const memo = { warned: new Map(), done: new Set() };
  await tick(ctx, {
    ...baseOptions,
    paseoRoot: paseo,
    ownership: true,
    syncArchive: true,
    syncTitle: true,
  }, memo);
  assert.deepEqual(calls, [['archive', 'a1']]);
});

test('没有 workspaceRegistry 的 profile（paseo）不会崩', async () => {
  const { project, paseo } = fixture();
  const { ctx } = makeContext({
    project,
    services: { workspaceRegistry: undefined },
  });
  const memo = { warned: new Map(), done: new Set() };
  await tick(ctx, {
    ...baseOptions,
    paseoRoot: paseo,
    ownership: true,
    syncTitle: true,
  }, memo);
  assert.ok(true);
});

test('桌面宿主在线时，paseo 会话进程不再做归属（避免并发写 workspace.json）', async () => {
  const { home, project, paseo } = fixture();
  // A live desktop host leaves its socket in DSH_HOME. `existsSync` is the whole
  // contract here, so a plain file is enough.
  writeFileSync(join(home, 'paseo-remote.sock'), '');
  const { ctx, calls } = makeContext({ project });
  const memo = { warned: new Map(), done: new Set() };
  await tick(ctx, {
    ...baseOptions,
    paseoRoot: paseo,
    ownership: true,
    syncTitle: false,
  }, memo);
  assert.deepEqual(calls.filter(([kind]) => kind === 'attach'), []);
  assert.ok(memo.warned.has('ownership-delegated'));
});

test('桌面宿主不在线时，同一进程仍然可以补归属', async () => {
  const { project, paseo } = fixture();
  const { ctx, calls } = makeContext({ project });
  const memo = { warned: new Map(), done: new Set() };
  await tick(ctx, {
    ...baseOptions,
    paseoRoot: paseo,
    ownership: true,
    syncTitle: false,
  }, memo);
  assert.deepEqual(calls, [['attach', 'a1']]);
});
