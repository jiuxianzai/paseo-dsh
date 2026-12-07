/**
 * Regression check: a session that started a background job is not idle.
 *
 * DSH ends the turn as soon as the agent stops talking, even when a job it
 * launched is still running — and wakes the agent when the job settles. Paseo
 * only knows "busy" through a turn, so the plugin keeps the turn open while a
 * job is pending; otherwise the sidebar said "idle" during the whole job.
 *
 * The check drives the plugin (stdio transport, no Paseo in the loop) and
 * asserts the turn survives the job window:
 *   1. one turn starts
 *   2. no completion while the job runs
 *   3. the turn ends after the job settles
 *
 * Usage: node harness/turn-keepalive.mjs
 */
import { createRequire } from 'node:module';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
process.env.DSH_PASEO_TRANSPORT = 'stdio';
require('../paseo-plugin/test/register-typescript.cjs');

const plugin = require('../paseo-plugin/index.server.ts').default;
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh');
const SESSION_ID = 'keepalive-' + Date.now();
const JOB_SECONDS = 12;
const PROMPT = 'Start a background job: call the bash tool with run_in_background true running '
  + 'sleep ' + JOB_SECONDS + '. Then end your turn immediately with the single word: started. '
  + 'Do not wait for the job and do not poll it.';

const CAPABILITIES = [
  'prompt.message', 'prompt.image', 'prompt.command', 'prompt.steer', 'session.configure',
  'session.persistence', 'session.list', 'session.subsession', 'session.revert.conversation', 'permission',
];

const failures = [];
function check(label, ok, detail) {
  console.log('  ' + (ok ? 'ok  ' : 'FAIL') + '  ' + label + (detail === undefined ? '' : ' — ' + detail));
  if (!ok) failures.push(label);
}

function removeStoredSession(id) {
  const root = join(DSH_HOME, 'sessions');
  if (!existsSync(root)) return;
  for (const bucket of readdirSync(root)) {
    const dir = join(root, bucket, id);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

const started = Date.now();
const at = () => ((Date.now() - started) / 1000).toFixed(1).padStart(5) + 's';
const turns = [];
let registration;
plugin({ handle() {}, registerProvider(r) { registration = r; }, registerSettings() {}, on() {} });

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const connection = await registration.connect({ capabilities: CAPABILITIES });
connection.onEvent(event => {
  if (event.type !== 'session.turn') return;
  turns.push({ state: event.state, turnId: event.turnId, at: Date.now() - started });
  console.log('  ' + at() + '  turn ' + event.state + ' ' + event.turnId);
});

try {
  await connection.send({
    type: 'session.open',
    sessionId: SESSION_ID,
    config: { cwd: process.env.PWD ?? process.cwd(), mode: 'build' },
  });
  for (let i = 0; i < 120 && !turns.length && i < 120; i += 1) await sleep(250);
  await connection.send({
    type: 'session.prompt',
    sessionId: SESSION_ID,
    prompt: { clientMessageId: 'keepalive-1', input: { type: 'message', content: [{ type: 'text', text: PROMPT }] } },
  });
  // Long enough for the job to finish and DSH to wake the agent.
  await sleep((JOB_SECONDS + 25) * 1000);
} catch (error) {
  console.log('  FAIL  ' + (error instanceof Error ? error.message : String(error)));
  failures.push('sequence');
} finally {
  const firstStart = turns.find(turn => turn.state === 'started');
  const completions = turns.filter(turn => turn.state !== 'started');
  const firstCompletion = completions[0];
  check('one turn started', firstStart !== undefined, firstStart === undefined ? 'none' : firstStart.turnId);
  check(
    'no duplicate "started" for the same turn',
    turns.filter(turn => turn.state === 'started').length === 1,
    turns.filter(turn => turn.state === 'started').map(turn => turn.turnId).join(', '),
  );
  check(
    'the turn stayed open through the job window',
    firstCompletion !== undefined && firstCompletion.at >= JOB_SECONDS * 1000,
    firstCompletion === undefined ? 'the turn never ended' : 'ended at ' + (firstCompletion.at / 1000).toFixed(1) + 's',
  );
  check(
    'the turn ended after the job settled',
    firstCompletion !== undefined,
    firstCompletion === undefined ? 'still open after ' + ((Date.now() - started) / 1000).toFixed(0) + 's' : firstCompletion.state,
  );
  removeStoredSession(SESSION_ID);
  console.log(failures.length === 0 ? 'PASS' : 'FAIL (' + failures.join('; ') + ')');
  process.exitCode = failures.length === 0 ? 0 : 1;
  process.exit(failures.length === 0 ? 0 : 1);
}
