/**
 * Regression check: a Paseo session must not become a DSH session until it has
 * a conversation.
 *
 * Paseo opens every agent's session just to read its composer state (commands,
 * permission presets, agent presets, plan state). Composing a DSH agent for that
 * open persisted an empty, untitled session, so every new Paseo agent left a
 * phantom row in DSH's own session list. The bridge composes the agent on the
 * first prompt instead, and only resumes a session that already holds a
 * conversation. This script drives that surface directly, without Paseo in the
 * loop:
 *
 *   1. a fresh session answers every composer read, and stores nothing
 *   2. the first prompt materializes exactly that session
 *   3. a second bridge on the same id resumes it (reopen, not a new session)
 *
 * Usage: node harness/lazy-session.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveDshCommand } from '../paseo-plugin/server/dsh-command.mjs';

const PROFILE = process.env.DSH_PASEO_PROFILE ?? 'paseo';
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh');
const SESSION_ID = `lazy-${Date.now()}`;
const PROMPT = 'Reply with exactly: ok';

/** Every stored session id visible under the DSH home, across workspaces. */
function storedSessionIds() {
  const root = join(DSH_HOME, 'sessions');
  if (!existsSync(root)) return new Set();
  const ids = new Set();
  for (const bucket of readdirSync(root)) {
    let entries;
    try {
      entries = readdirSync(join(root, bucket));
    } catch {
      continue;
    }
    for (const entry of entries) ids.add(entry);
  }
  return ids;
}

function removeStoredSession(id) {
  const root = join(DSH_HOME, 'sessions');
  if (!existsSync(root)) return;
  for (const bucket of readdirSync(root)) {
    const dir = join(root, bucket, id);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

const launch = resolveDshCommand(process.env.DSH_BINARY ?? 'dsh', process.env, process.cwd());

/**
 * Spawn one bridge runtime and expose its JSON-RPC surface.
 * @returns request/close helpers plus a promise that settles on the first turn end.
 */
function connect() {
  const child = spawn(launch.command, [...launch.args, '--profile', PROFILE], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 1;
  let buffer = '';
  let resolveTurn;
  const turnEnded = new Promise((resolve) => { resolveTurn = resolve; });

  function send(frame) {
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  function settle(frame) {
    const entry = pending.get(frame.id);
    if (entry === undefined) return false;
    pending.delete(frame.id);
    clearTimeout(entry.timer);
    if (frame.error !== undefined) entry.reject(new Error(frame.error.message ?? 'request failed'));
    else entry.resolve(frame.result);
    return true;
  }

  function handle(frame) {
    if (frame.id !== undefined && frame.method === undefined) {
      settle(frame);
      return;
    }
    if (frame.method === 'session.event') {
      if (frame.params?.event?.type === 'turn/end') resolveTurn();
      return;
    }
    if (frame.method === 'paseo/question') {
      // Nothing in this check should ask; answering keeps a stray request visible.
      send({ jsonrpc: '2.0', id: frame.id, result: { answers: [] } });
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line === '') continue;
      try {
        handle(JSON.parse(line));
      } catch {
        /* non-JSON on the protocol stream surfaces as the request that times out */
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    const text = chunk.trim();
    if (text !== '') console.log(`  [bridge] ${text}`);
  });

  function request(method, params, timeoutMs = 120000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }

  async function close() {
    try {
      await request('shutdown', {}, 20000);
    } catch {
      /* the process may already be gone */
    }
    child.stdin.end();
    child.kill();
  }

  return { request, close, turnEnded };
}

const failures = [];
function check(label, ok, detail) {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(label);
}

async function freshSession() {
  const bridge = connect();
  console.log(`  [fresh] ${SESSION_ID}`);

  // Paseo's provider queues the agent preset before initialize; that queue entry
  // must not compose anything either. A profile without a preset registry has
  // none to queue, and that is not this check's subject.
  const roster = await bridge.request('paseo/presets', { sessionId: SESSION_ID });
  const wantedPreset = roster?.available === true
    ? roster.presets.find((entry) => entry.id === roster.default)?.id ?? roster.presets[0]?.id
    : undefined;
  if (wantedPreset !== undefined) {
    const queued = await bridge.request('paseo/config/set', { sessionId: SESSION_ID, preset: wantedPreset });
    check('queued preset does not need an agent', queued?.preset === wantedPreset, `preset=${String(queued?.preset)}`);
  } else {
    check('profile mounts no preset registry', roster?.available === false);
  }

  // No provider/model: the profile's own default route is the honest subject of
  // this check, and naming one here would pin the probe to this machine's config.
  const initialized = await bridge.request('initialize', { sessionId: SESSION_ID, cwd: process.cwd() });
  check('initialize answers a route', typeof initialized?.route?.provider === 'string',
    `${initialized?.route?.provider}/${initialized?.route?.model}`);
  check('initialize composes no stored session', !storedSessionIds().has(SESSION_ID));

  const commands = await bridge.request('paseo/commands', { sessionId: SESSION_ID });
  const names = (commands?.commands ?? []).map((entry) => entry.name);
  check('composer still lists commands', names.length > 0, names.slice(0, 8).join(', '));

  const permission = await bridge.request('paseo/permission', { sessionId: SESSION_ID });
  check('composer still reports a permission preset',
    permission?.available === true && typeof permission?.current === 'string', permission?.current);
  check('reading permission composes no stored session', !storedSessionIds().has(SESSION_ID));

  const presets = await bridge.request('paseo/presets', { sessionId: SESSION_ID });
  check('composer reports a preset without an agent',
    wantedPreset === undefined ? presets?.available === false : presets?.current === wantedPreset,
    String(presets?.current));

  const usage = await bridge.request('paseo/usage', { sessionId: SESSION_ID });
  check('occupancy is unmeasured, not fabricated', usage?.available === false, JSON.stringify(usage));

  const seq = await bridge.request('paseo/seq', { sessionId: SESSION_ID });
  check('an unstarted session has boundary 0', seq?.seq === 0, JSON.stringify(seq));

  const history = await bridge.request('paseo/history', { sessionId: SESSION_ID });
  check('history of an unstarted session is empty', (history?.events ?? []).length === 0);

  const plan = await bridge.request('paseo/plan/get', { sessionId: SESSION_ID });
  check('plan state answers before the agent exists', typeof plan?.available === 'boolean', JSON.stringify(plan));
  check('reads alone compose no stored session', !storedSessionIds().has(SESSION_ID));

  // The first prompt is what makes this a conversation.
  const accepted = await bridge.request('session/prompt', {
    sessionId: SESSION_ID,
    contentBlocks: [{ type: 'text', text: PROMPT }],
  });
  check('prompt is accepted', accepted?.disposition === 'started', JSON.stringify(accepted));
  await Promise.race([bridge.turnEnded, new Promise((resolve) => setTimeout(resolve, 120000))]);
  check('first prompt composes the stored session', storedSessionIds().has(SESSION_ID));
  const after = await bridge.request('paseo/usage', { sessionId: SESSION_ID });
  check('usage becomes measurable after the turn', after?.available === true, JSON.stringify(after));

  await bridge.close();
}

async function reopenedSession() {
  const bridge = connect();
  console.log('  [reopen] same id');
  const initialized = await bridge.request('initialize', { sessionId: SESSION_ID, cwd: process.cwd() });
  check('reopen answers a route', typeof initialized?.route?.provider === 'string');

  // A session that already holds a conversation is resumed at open, so its
  // composer is complete before the next prompt — the behavior this deferral
  // must not take away.
  const usage = await bridge.request('paseo/usage', { sessionId: SESSION_ID });
  check('reopen restores stored occupancy', usage?.available === true && typeof usage?.usedTokens === 'number',
    JSON.stringify(usage));
  const commands = await bridge.request('paseo/commands', { sessionId: SESSION_ID });
  check('reopen restores the command menu', (commands?.commands ?? []).length > 0);
  const history = await bridge.request('paseo/history', { sessionId: SESSION_ID });
  check('reopen replays the conversation', (history?.events ?? []).length > 0,
    `${(history?.events ?? []).length} events`);
  const seq = await bridge.request('paseo/seq', { sessionId: SESSION_ID });
  check('reopen reports the real boundary', typeof seq?.seq === 'number' && seq.seq > 0, JSON.stringify(seq));

  await bridge.close();
}

try {
  await freshSession();
  await reopenedSession();
} catch (error) {
  console.log(`  FAIL ${error instanceof Error ? error.message : String(error)}`);
  failures.push('request sequence');
} finally {
  removeStoredSession(SESSION_ID);
  console.log(failures.length === 0 ? 'PASS' : `FAIL (${failures.join('; ')})`);
  process.exitCode = failures.length === 0 ? 0 : 1;
}
