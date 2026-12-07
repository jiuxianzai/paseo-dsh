import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildPlan } from '../lib/plan.js';

const home = mkdtempSync(join(tmpdir(), 'dsh-paseo-workspace-sync-'));
const project = join(home, 'project');
mkdirSync(project, { recursive: true });

const agent = (overrides = {}) => ({
  sessionId: 'a1',
  cwd: project,
  title: '修一下登录',
  ...overrides,
});

const dsh = (overrides = {}) => ({
  workspaces: [{ path: project, title: 'project', sessionIds: [] }],
  archived: [],
  ...overrides,
});

test('未归档、工作区已存在、未归属 → attach', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent()]]),
    paseoWorkspaces: new Map(),
    headers: [],
    dsh: dsh(),
  }, { autoCreateWorkspace: false });
  assert.equal(plan.attach.length, 1);
  assert.equal(plan.attach[0].workspaceTitle, 'project');
  assert.equal(plan.create.length, 0);
});

test('未归档、工作区不存在、目录存在 → create', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent()]]),
    paseoWorkspaces: new Map(),
    headers: [],
    dsh: dsh({ workspaces: [] }),
  }, { autoCreateWorkspace: true });
  assert.equal(plan.create.length, 1);
  assert.equal(plan.create[0].title, 'project');
});

test('Paseo 已归档、DSH 未归档 → archive，且不建项目', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent({ archivedAt: '2026-11-20T00:00:00.000Z' })]]),
    paseoWorkspaces: new Map(),
    headers: [],
    dsh: dsh({ workspaces: [] }),
  }, { autoCreateWorkspace: true });
  assert.equal(plan.archive.length, 1);
  assert.equal(plan.create.length, 0);
  assert.equal(plan.attach.length, 0);
});

test('DSH 已归档、Paseo 未归档 → 默认不恢复', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent()]]),
    paseoWorkspaces: new Map(),
    headers: [],
    dsh: dsh({ archived: ['a1'] }),
  }, {});
  assert.equal(plan.unarchive.length, 0);
  assert.ok(plan.skip.some(item => item.reason === 'archived-in-dsh'));
});

test('显式开启 unarchiveFromPaseo 才恢复', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent()]]),
    paseoWorkspaces: new Map(),
    headers: [],
    dsh: dsh({ archived: ['a1'] }),
  }, { unarchiveFromPaseo: true });
  assert.equal(plan.unarchive.length, 1);
});

test('子会话不参与', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent()]]),
    paseoWorkspaces: new Map(),
    headers: [{ id: 'a1', cwd: project, origin: 'subagent' }],
    dsh: dsh(),
  }, {});
  assert.equal(plan.attach.length, 0);
  assert.ok(plan.skip.some(item => item.reason === 'subagent'));
});

test('Paseo 无记录的纯 uuid 会话：只补已有工作区', () => {
  const plan = buildPlan({
    agents: new Map(),
    paseoWorkspaces: new Map(),
    headers: [{ id: '3dcf9d7a-1c23-4fa2-8850-a11c87e8e220', cwd: project }],
    dsh: dsh(),
  }, {});
  assert.equal(plan.attach.length, 1);
  assert.equal(plan.attach[0].orphan, true);
});

test('Paseo 无记录的纯 uuid 会话：已有工作区不存在时不建项目', () => {
  const plan = buildPlan({
    agents: new Map(),
    paseoWorkspaces: new Map(),
    headers: [{ id: '3dcf9d7a-1c23-4fa2-8850-a11c87e8e220', cwd: project }],
    dsh: dsh({ workspaces: [] }),
  }, { autoCreateWorkspace: true });
  assert.equal(plan.attach.length, 0);
  assert.equal(plan.create.length, 0);
});

test('Paseo 无记录的纯 uuid 会话：DSH 已归档时不动', () => {
  const plan = buildPlan({
    agents: new Map(),
    paseoWorkspaces: new Map(),
    headers: [{ id: '3dcf9d7a-1c23-4fa2-8850-a11c87e8e220', cwd: project }],
    dsh: dsh({ archived: ['3dcf9d7a-1c23-4fa2-8850-a11c87e8e220'] }),
  }, {});
  assert.equal(plan.attach.length, 0);
});

test('官方 session- 前缀不进入 orphan 兜底', () => {
  const plan = buildPlan({
    agents: new Map(),
    paseoWorkspaces: new Map(),
    headers: [{ id: 'session-aaaa', cwd: project }],
    dsh: dsh(),
  }, {});
  assert.equal(plan.attach.length, 0);
});

test('cwd 目录不存在时跳过', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent({ cwd: `${home}/missing` })]]),
    paseoWorkspaces: new Map(),
    headers: [],
    dsh: dsh({ workspaces: [] }),
  }, { autoCreateWorkspace: true });
  assert.equal(plan.create.length, 0);
  assert.ok(plan.skip.some(item => item.reason === 'cwd-missing'));
});

const internalCwd = '/Users/x/.paseo/plugin-data/better-paseo/title-helper';

test('内部插件会话：在 DSH 里就归档，且不建工作区', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent({ cwd: internalCwd })]]),
    paseoWorkspaces: new Map(),
    headers: [{ id: 'a1', cwd: internalCwd }],
    dsh: dsh({ workspaces: [] }),
  }, { autoCreateWorkspace: true, syncArchive: true });
  assert.equal(plan.create.length, 0);
  assert.equal(plan.attach.length, 0);
  assert.equal(plan.archive.length, 1);
  assert.equal(plan.archive[0].internal, true);
});

test('内部插件会话：不在本 Host 持久化里时不动', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent({ cwd: internalCwd })]]),
    paseoWorkspaces: new Map(),
    headers: [{ id: 'other', cwd: project }],
    dsh: dsh({ workspaces: [] }),
  }, { autoCreateWorkspace: true });
  assert.equal(plan.archive.length, 0);
  assert.ok(plan.skip.some(item => item.reason === 'internal-elsewhere'));
});

test('内部插件会话：已经归档时跳过', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent({ cwd: internalCwd })]]),
    paseoWorkspaces: new Map(),
    headers: [{ id: 'a1', cwd: internalCwd }],
    dsh: dsh({ workspaces: [], archived: ['a1'] }),
  }, {});
  assert.equal(plan.archive.length, 0);
  assert.ok(plan.skip.some(item => item.reason === 'internal'));
});

test('内部插件会话不参与 orphan 兜底', () => {
  const plan = buildPlan({
    agents: new Map(),
    paseoWorkspaces: new Map(),
    headers: [{ id: 'pure-uuid', cwd: internalCwd }],
    dsh: dsh({ workspaces: [{ path: internalCwd, title: 'title-helper', sessionIds: [] }] }),
  }, {});
  assert.equal(plan.attach.length, 0);
});


test('DSH 还没有这个会话时不 attach、也不建项目', () => {
  // Paseo 建了 agent 但一个字没发：bridge/host 不会组合会话，所以 DSH 侧没有 header。
  // 为它建项目或 attach 只会在 DSH 里留下一条空行/空项目。
  const plan = buildPlan({
    agents: new Map([['a1', agent()]]),
    paseoWorkspaces: new Map(),
    headers: [{ id: 'other', cwd: project }],
    dsh: dsh({ workspaces: [] }),
  }, { autoCreateWorkspace: true });
  assert.equal(plan.create.length, 0);
  assert.equal(plan.attach.length, 0);
  assert.ok(plan.skip.some(item => item.reason === 'not-in-dsh'));
});

test('headers 读不到时不做判断，照旧 attach', () => {
  const plan = buildPlan({
    agents: new Map([['a1', agent()]]),
    paseoWorkspaces: new Map(),
    headers: [],
    dsh: dsh(),
  }, { autoCreateWorkspace: false });
  assert.equal(plan.attach.length, 1);
  assert.equal(plan.skip.some(item => item.reason === 'not-in-dsh'), false);
});
