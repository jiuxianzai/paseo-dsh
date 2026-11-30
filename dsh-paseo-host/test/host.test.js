import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// `trace` writes under DSH_HOME; keep test runs out of the real one.
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-paseo-host-home-'));

const { startHostServer } = await import('../lib/host.js');

/**
 * A context small enough to run the host for real: services are plain objects,
 * `on` keeps the listeners so the test can raise DSH events, and `effect`
 * runs the body once and records its disposer.
 */
function mockContext(services) {
  const listeners = new Map();
  const disposers = [];
  const ctx = {
    get root() {
      return ctx;
    },
    on(event, listener) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    get(name) {
      return services.get(name);
    },
    effect(body) {
      const off = body();
      if (typeof off === 'function') disposers.push(off);
      return off;
    },
    inject(names, callback) {
      const scoped = {
        on: ctx.on,
        get: ctx.get,
        effect(body) {
          const off = body();
          if (typeof off === 'function') disposers.push(off);
          return off;
        },
        logger: { info() {}, warn() {} },
      };
      const off = callback(scoped);
      if (typeof off === 'function') disposers.push(off);
    },
  };
  return {
    ctx,
    listeners,
    dispose() {
      for (const off of disposers.reverse()) {
        try {
          off();
        } catch {
          /* already disposed */
        }
      }
    },
  };
}

function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

/** Line-delimited JSON client matching the host wire format. */
function client(socketPath) {
  const socket = connect(socketPath);
  const pending = new Map();
  const frames = [];
  let buffer = '';
  let seq = 0;
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line !== '') {
        const message = JSON.parse(line);
        if (message.frame !== undefined) frames.push(message.frame);
        const entry = message.id === undefined ? undefined : pending.get(message.id);
        if (entry !== undefined) {
          pending.delete(message.id);
          entry(message);
        }
      }
      index = buffer.indexOf('\n');
    }
  });
  return {
    socket,
    frames,
    framesOf: type => frames.filter(frame => frame.type === type),
    call(method, params = {}) {
      const id = `c${++seq}`;
      return new Promise((resolve, reject) => {
        pending.set(id, resolve);
        socket.once('error', reject);
        socket.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
  };
}

async function startHost(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'paseo-host-'));
  const project = mkdtempSync(join(tmpdir(), 'paseo-project-'));
  const socketPath = join(home, 'paseo-remote.sock');

  let resolves = 0;
  const forks = [];
  const controller = {
    // First read (resume probe) says "no such session"; the second (scope read)
    // answers with the agent that `create` just made.
    resolveAgent: async () => {
      resolves += 1;
      return resolves >= 2 ? { agent: { status: options.agentStatus } } : undefined;
    },
    create: async ({ sessionId }) => ({ sessionId }),
    follow: async function* () {},
    events: async () => ({ records: options.events ?? [] }),
    fork: async request => {
      forks.push(request);
      return { sessionId: options.forkId ?? "forked-1" };
    },
    prompt: async () => {},
    cancel: async () => {},
    selectModel: async () => ({}),
  };

  const services = new Map([
    ['sessionController', controller],
    ['workspaceRegistry', {
      resolveByPath: async () => undefined,
      create: async () => ({ id: 'wks_1', sessionIds: [], attachSession: async () => {} }),
      list: () => [],
      archivedSessionIds: [],
      archiveSession: async () => {},
    }],
    ['skills', undefined],
  ]);
  if (options.userQuestions !== false) services.set('userQuestions', {});

  const { ctx, listeners, dispose } = mockContext(services);
  startHostServer(ctx, { socketPath });
  t.after(dispose);

  await waitFor(() => existsSync(socketPath));
  return { socketPath, project, listeners, forks };
}

async function openSession(c, project) {
  await c.call('hello', { protocolVersion: 1 });
  const opened = await c.call('session/open', { sessionId: 's1', cwd: project });
  assert.equal(opened.result.sessionId, 's1');
}

test('hello reports the question capability only when the service exists', async t => {
  const withService = await startHost(t);
  const a = client(withService.socketPath);
  await once(a.socket, 'connect');
  const hello = await a.call('hello', { protocolVersion: 1 });
  assert.equal(hello.result.capabilities.question, true);
  assert.equal(hello.result.capabilities.permission, false);
  a.socket.destroy();

  const withoutService = await startHost(t, { userQuestions: false });
  const b = client(withoutService.socketPath);
  await once(b.socket, 'connect');
  const bare = await b.call('hello', { protocolVersion: 1 });
  assert.equal(bare.result.capabilities.question, false);
  assert.equal(bare.result.capabilities.permission, false);
  b.socket.destroy();
});

test('forwards a question and settles it with the client answer', async t => {
  const { socketPath, project, listeners } = await startHost(t);
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  // The desktop UI is open on this session: its composer waits for the user,
  // so Paseo is the side that answers here.
  const asked = listeners.get('user-questions/request')({
    agent: { session: { id: 's1' } },
    questions: [{ id: 'q1', question: 'Which one?', options: [{ label: 'A' }] }],
    wait: { callId: 'call1', timed: false },
    signal: new AbortController().signal,
  }, () => new Promise(() => {}));

  await waitFor(() => c.framesOf('question').length === 1);
  const frame = c.framesOf('question')[0];
  assert.equal(frame.request.requestId, frame.requestId);
  assert.equal(frame.request.questions[0].id, 'q1');

  const reply = await c.call('session/answer', {
    requestId: frame.requestId,
    answer: { answers: [{ id: 'q1', selected: ['A'] }] },
  });
  assert.equal(reply.error, undefined);
  assert.deepEqual(await asked, { answers: [{ id: 'q1', selected: ['A'] }] });
  c.socket.destroy();
});

test('maps an approval reply onto the grant string DSH expects', async t => {
  const { socketPath, project, listeners } = await startHost(t);
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  const asked = listeners.get('approval/request')({
    agent: { session: { id: 's1' } },
    callId: 'call9',
    toolName: 'Bash',
    reason: 'rm -rf build',
    signal: new AbortController().signal,
  }, () => 'fallthrough');

  await waitFor(() => c.framesOf('approval').length === 1);
  const frame = c.framesOf('approval')[0];
  assert.equal(frame.request.toolName, 'Bash');

  await c.call('session/approval', { requestId: frame.requestId, response: { behavior: 'allow' } });
  assert.equal(await asked, 'allowed-once');
  c.socket.destroy();
});

test('treats anything but an explicit allow as a rejection', async t => {
  const { socketPath, project, listeners } = await startHost(t);
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  const asked = listeners.get('approval/request')({
    agent: { session: { id: 's1' } },
    toolName: 'Bash',
    signal: new AbortController().signal,
  }, () => 'fallthrough');
  await waitFor(() => c.framesOf('approval').length === 1);

  await c.call('session/approval', {
    requestId: c.framesOf('approval')[0].requestId,
    response: {},
  });
  assert.equal(await asked, 'rejected');
  c.socket.destroy();
});

test('a cancelled question pushes request-cancelled instead of hanging', async t => {
  const { socketPath, project, listeners } = await startHost(t);
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  const controller = new AbortController();
  const asked = listeners.get('user-questions/request')({
    agent: { session: { id: 's1' } },
    questions: [{ id: 'q1', question: '?' }],
    signal: controller.signal,
  }, () => new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  await waitFor(() => c.framesOf('question').length === 1);

  controller.abort();
  await assert.rejects(asked);
  await waitFor(() => c.framesOf('request-cancelled').length === 1);
  c.socket.destroy();
});

test('a dropped connection leaves the question to DSH', async t => {
  const { socketPath, project, listeners } = await startHost(t);
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  const asked = listeners.get('user-questions/request')({
    agent: { session: { id: 's1' } },
    questions: [{ id: 'q1', question: '?' }],
    signal: new AbortController().signal,
  }, () => new Promise(resolve => setTimeout(() => resolve('dsh-answer'), 50)));
  await waitFor(() => c.framesOf('question').length === 1);

  // Paseo's card dies with the socket; the desktop composer keeps waiting and
  // its answer is the one the turn uses.
  c.socket.destroy();
  assert.equal(await asked, 'dsh-answer');
});

test('falls through to DSH when no Paseo connection owns the session', async t => {
  const { listeners } = await startHost(t);
  const result = await listeners.get('user-questions/request')({
    agent: { session: { id: 'other' } },
    questions: [{ id: 'q1', question: '?' }],
    signal: new AbortController().signal,
  }, () => 'fallthrough');
  assert.equal(result, 'fallthrough');
});

test('rewind forks the prefix before the turn that owns the seq', async t => {
  const events = [
    { type: 'event', event: { seq: 1, type: 'turn/start' } },
    { type: 'event', event: { seq: 2, type: 'user/message' } },
    { type: 'event', event: { seq: 3, type: 'assistant/message' } },
    { type: 'event', event: { seq: 4, type: 'turn/end' } },
  ];
  const { socketPath, project, forks } = await startHost(t, { events });
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  const reply = await c.call('session/rewind', { sessionId: 's1', seq: 2 });
  assert.equal(reply.result.sessionId, 'forked-1');
  assert.equal(forks.length, 1);
  assert.equal(forks[0].sessionId, 's1');
  // turn/start is seq 1, so the kept prefix is everything before it.
  assert.equal(forks[0].atSeq, 0);
  c.socket.destroy();
});

test('current-seq reports the last stored event seq', async t => {
  const events = [
    { type: 'event', event: { seq: 1, type: 'turn/start' } },
    { type: 'event', event: { seq: 7, type: 'turn/end' } },
  ];
  const { socketPath, project } = await startHost(t, { events });
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);
  const reply = await c.call('session/current-seq', { sessionId: 's1' });
  assert.equal(reply.result.seq, 7);
  c.socket.destroy();
});

test('rewind refuses a seq that is not in the log', async t => {
  const { socketPath, project } = await startHost(t, { events: [] });
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);
  const reply = await c.call('session/rewind', { sessionId: 's1', seq: 99 });
  assert.ok(reply.error);
  assert.match(reply.error.message, /not in the session log/);
  c.socket.destroy();
});

test('session/status answers the live status a mid-turn open would miss', async t => {
  const { socketPath, project } = await startHost(t, { agentStatus: 'running' });
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  const reply = await c.call('session/status', { sessionId: 's1' });
  assert.equal(reply.result.status, 'running');
  c.socket.destroy();
});

test('a status transition reaches the client as a frame', async t => {
  const { socketPath, project, listeners } = await startHost(t);
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  listeners.get('api-session/status')('s1', true);
  await waitFor(() => c.framesOf('status').length === 1);
  assert.deepEqual(c.framesOf('status')[0].payload, { sessionId: 's1', status: 'running' });
  c.socket.destroy();
});

test('an answer from DSH wins and closes the Paseo card', async t => {
  const { socketPath, project, listeners } = await startHost(t);
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  let answerFromDsh;
  const asked = listeners.get('user-questions/request')({
    agent: { session: { id: 's1' } },
    questions: [{ id: 'q1', question: 'Which one?' }],
    signal: new AbortController().signal,
  }, () => new Promise(resolve => { answerFromDsh = resolve; }));

  await waitFor(() => c.framesOf('question').length === 1);
  answerFromDsh({ answers: [{ id: 'q1', selected: ['from-dsh'] }] });

  assert.deepEqual(await asked, { answers: [{ id: 'q1', selected: ['from-dsh'] }] });
  // The composer on the Paseo side must not stay open for an answered request.
  await waitFor(() => c.framesOf('request-cancelled').length === 1);
  assert.equal(c.framesOf('request-cancelled')[0].requestId, c.framesOf('question')[0].requestId);
  c.socket.destroy();
});

test('a headless DSH side still lets Paseo answer', async t => {
  const { socketPath, project, listeners } = await startHost(t);
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  // No composer below us: the waterfall reports that nobody accepted.
  const asked = listeners.get('user-questions/request')({
    agent: { session: { id: 's1' } },
    questions: [{ id: 'q1', question: '?' }],
    signal: new AbortController().signal,
  }, () => Promise.reject(new Error('no user-questions answerer accepted the request')));

  await waitFor(() => c.framesOf('question').length === 1);
  const frame = c.framesOf('question')[0];
  await c.call('session/answer', {
    requestId: frame.requestId,
    answer: { answers: [{ id: 'q1', selected: ['from-paseo'] }] },
  });
  assert.deepEqual(await asked, { answers: [{ id: 'q1', selected: ['from-paseo'] }] });
  c.socket.destroy();
});

test('a question nobody can answer rejects instead of hanging', async t => {
  const { socketPath, project, listeners } = await startHost(t);
  const c = client(socketPath);
  await once(c.socket, 'connect');
  await openSession(c, project);

  const asked = listeners.get('user-questions/request')({
    agent: { session: { id: 's1' } },
    questions: [{ id: 'q1', question: '?' }],
    signal: new AbortController().signal,
  }, () => Promise.reject(new Error('no user-questions answerer accepted the request')));
  await waitFor(() => c.framesOf('question').length === 1);

  c.socket.destroy();
  await assert.rejects(asked);
});
