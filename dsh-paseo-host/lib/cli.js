#!/usr/bin/env node
/**
 * 只读预览：算出 dsh-paseo-host 会做什么，不写任何文件。
 *
 *   node lib/cli.js
 *   node lib/cli.js --json
 *   node lib/cli.js --include-archived
 *   node lib/cli.js --no-uuid-fallback
 *   node lib/cli.js --workspace-title display-name
 *
 * 需要 DSH 正在运行才会真正生效——这里只是计划。
 *
 * @module dsh-paseo-host/cli
 */
import { readSessionHeaders } from './headers.js';
import { buildPlan } from './plan.js';
import { isUsefulTitle, scan } from './scan.js';

function parseArgs(argv) {
  const options = {
    json: false,
    includeArchived: false,
    autoCreateWorkspace: true,
    syncArchive: true,
    uuidOnlyFallback: true,
    workspaceTitle: 'dirname',
    paseoRoot: '',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--json':
        options.json = true;
        break;
      case '--include-archived':
        options.includeArchived = true;
        break;
      case '--no-auto-create':
        options.autoCreateWorkspace = false;
        break;
      case '--no-archive':
        options.syncArchive = false;
        break;
      case '--no-uuid-fallback':
        options.uuidOnlyFallback = false;
        break;
      case '--workspace-title':
        options.workspaceTitle = argv[index + 1] === 'display-name' ? 'display-name' : 'dirname';
        index += 1;
        break;
      case '--paseo-root':
        options.paseoRoot = argv[index + 1] ?? '';
        index += 1;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        break;
    }
  }
  return options;
}

function printPlan(plan, context) {
  const lines = [];
  lines.push(`Paseo paseo-dsh 会话：${context.agents} 条`);
  lines.push(`DSH 会话 header：${context.headers} 条`);
  lines.push(`DSH 工作区：${context.workspaces} 个（已归档会话 ${context.archived} 条）`);
  lines.push('');

  const section = (title, items, format) => {
    lines.push(`${title}（${items.length}）`);
    if (items.length === 0) lines.push('  -');
    for (const item of items) lines.push(`  - ${format(item)}`);
    lines.push('');
  };

  section('加入现有工作区', plan.attach, item => `${item.sessionId}  →  ${item.workspaceTitle}  (${item.cwd})${item.orphan === true ? '  [Paseo 已无记录]' : ''}`);
  section('新建工作区并加入', plan.create, item => `${item.sessionId}  →  新建「${item.title}」  (${item.cwd})`);
  section('归档', plan.archive, item => `${item.sessionId}  ${item.title ?? ''}`.trim());
  section('恢复归档', plan.unarchive, item => `${item.sessionId}  ${item.title ?? ''}`.trim());
  section('同步标题（仅 live 会话生效）', plan.relabel.filter(item => isUsefulTitle(item.title)), item => `${item.sessionId}  ←  ${item.title}`);

  const skipped = plan.skip.reduce((group, item) => {
    group[item.reason] = (group[item.reason] ?? 0) + 1;
    return group;
  }, {});
  lines.push(`跳过（${plan.skip.length}）`);
  for (const [reason, count] of Object.entries(skipped)) lines.push(`  - ${reason}: ${count}`);
  if (plan.skip.length === 0) lines.push('  -');

  console.log(lines.join('\n'));
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  console.log('用法: node lib/cli.js [--json] [--include-archived] [--no-auto-create] [--no-archive] [--no-uuid-fallback] [--workspace-title dirname|display-name] [--paseo-root DIR]');
  process.exit(0);
}

const data = scan({ paseoRoot: options.paseoRoot });
const headers = await readSessionHeaders(data.home);
const plan = buildPlan({
  agents: data.agents,
  paseoWorkspaces: data.paseoWorkspaces,
  headers,
  dsh: data.dsh,
}, {
  autoCreateWorkspace: options.autoCreateWorkspace,
  syncArchive: options.syncArchive,
  includeArchivedPaseo: options.includeArchived,
  workspaceTitle: options.workspaceTitle,
  uuidOnlyFallback: options.uuidOnlyFallback,
  wantTitle: true,
});

if (options.json) {
  console.log(JSON.stringify({
    paseoRoot: data.paseoRoot,
    dshHome: data.home,
    agents: data.agents.size,
    headers: headers.length,
    workspaces: data.dsh.workspaces.length,
    archived: data.dsh.archived.length,
    plan,
  }, null, 2));
} else {
  printPlan(plan, {
    agents: data.agents.size,
    headers: headers.length,
    workspaces: data.dsh.workspaces.length,
    archived: data.dsh.archived.length,
  });
}
