require('./register-typescript.cjs');

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  createTransport,
  MockRemoteChannel,
  RemoteTransport,
  StdioTransport,
  UnsupportedTransportCapabilityError,
} = require('../server/transport/index.ts');
const { REMOTE_METHODS, RemoteProtocolError } = require('../server/transport/remote/protocol.ts');

function options(overrides = {}) {
  const calls = [];
  return {
    calls,
    value: {
      sessionId: 's1',
      cwd: '/tmp/project',
      route: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      mode: 'build',
      models: [],
      thinkingOptions: [],
      capabilities: [],
      emit: () => {},
      onEvent: payload => calls.push(['event', payload]),
      onStatus: payload => calls.push(['status', payload]),
      onQuestion: async request => {
        calls.push(['question', request]);
        return { answers: [{ id: 'q1', selected: ['yes'] }] };
      },
      onApproval: async request => {
        calls.push(['approval', request]);
        return { behavior: 'allow' };
      },
      onAssistantStream: (frame, payload) => calls.push(['assistant', frame, payload]),
      onChild: payload => calls.push(['child', payload]),
      onRequestCancelled: id => calls.push(['cancelled', id]),
      onLog: () => {},
      onExit: () => {},
      onProtocolError: message => calls.push(['protocol-error', message]),
      ...overrides,
    },
  };
}

test('stdio is the default shape and advertises every capability', () => {
  const { value } = options();
  const transport = createTransport('stdio', value);
  assert.equal(transport.kind, 'stdio');
  assert.equal(transport.capabilities.history, true);
  assert.equal(transport.capabilities.plan, true);
  assert.ok(transport instanceof StdioTransport);
});

test('remote without a channel fails loudly', () => {
  const { value } = options();
  assert.throws(() => createTransport('remote', value), /requires a RemoteChannel/);
});

test('remote start negotiates hello then opens the session', async () => {
  const { value } = options();
  const channel = new MockRemoteChannel();
  const transport = createTransport('remote', value, { channel });
  await transport.start();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(
    channel.requests.map(entry => entry.method),
    [REMOTE_METHODS.hello, REMOTE_METHODS.sessionOpen, REMOTE_METHODS.sessionStatus],
  );
  const opened = channel.lastParams(REMOTE_METHODS.sessionOpen);
  assert.equal(opened.sessionId, 's1');
  assert.equal(opened.cwd, '/tmp/project');
  assert.equal(opened.provider, 'p');
  assert.ok(transport instanceof RemoteTransport);
});

test('remote surfaces the host slash menu as commands', async () => {
  const { value } = options();
  const channel = new MockRemoteChannel({
    openCommands: [{ name: 'paseo-help', description: 'Answer Paseo questions', kind: 'skill' }],
  });
  const transport = createTransport('remote', value, { channel });
  assert.equal(transport.capabilities.commands, true);
  await transport.start();
  const commands = await transport.commands();
  assert.deepEqual(commands.map(entry => entry.name), ['paseo-help']);
  assert.equal(commands[0].kind, 'skill');
  assert.equal(commands[0].description, 'Answer Paseo questions');
});

test('remote tolerates a host that reports no slash menu', async () => {
  const { value } = options();
  const channel = new MockRemoteChannel();
  const transport = createTransport('remote', value, { channel });
  await transport.start();
  assert.deepEqual(await transport.commands(), []);
});

test('remote takes its capabilities from hello instead of guessing', async () => {
  const { value } = options();
  const channel = new MockRemoteChannel({
    capabilities: { question: true, permission: true, images: false, plan: false },
  });
  const transport = createTransport('remote', value, { channel });
  // Before negotiation the baseline is conservative: a turn must never wait on
  // a card the host has not promised.
  assert.equal(transport.capabilities.question, false);
  assert.equal(transport.capabilities.permission, false);
  await transport.start();
  assert.equal(transport.capabilities.question, true);
  assert.equal(transport.capabilities.permission, true);
  assert.equal(transport.capabilities.images, false);
});

test('remote keeps the conservative baseline for a pre-capabilities host', async () => {
  const { value } = options();
  const channel = new MockRemoteChannel();
  const transport = createTransport('remote', value, { channel });
  await transport.start();
  assert.equal(transport.capabilities.question, false);
  assert.equal(transport.capabilities.permission, false);
  assert.equal(transport.capabilities.history, true);
});

test('remote forwards host question frames and answers them back', async () => {
  const { value, calls } = options();
  const channel = new MockRemoteChannel({ capabilities: { question: true } });
  const transport = createTransport('remote', value, { channel });
  await transport.start();
  channel.push({
    type: 'question',
    requestId: 'r1',
    request: { callId: 'call1', timed: false, questions: [{ id: 'q1', question: '?' }] },
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  const asked = calls.find(entry => entry[0] === 'question');
  assert.equal(asked[1].questions[0].id, 'q1');
  const answer = channel.lastParams(REMOTE_METHODS.sessionAnswer);
  assert.equal(answer.requestId, 'r1');
  assert.deepEqual(answer.answer, { answers: [{ id: 'q1', selected: ['yes'] }] });
});

test('remote forwards host approval frames and maps allow/deny', async () => {
  const { value, calls } = options();
  const channel = new MockRemoteChannel({ capabilities: { permission: true } });
  const transport = createTransport('remote', value, { channel });
  await transport.start();
  channel.push({
    type: 'approval',
    requestId: 'r2',
    request: { toolName: 'Bash' },
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(calls.some(entry => entry[0] === 'approval'));
  const reply = channel.lastParams(REMOTE_METHODS.sessionApproval);
  assert.equal(reply.requestId, 'r2');
  assert.deepEqual(reply.response, { behavior: 'allow' });
});

test('remote rejects a protocol mismatch', async () => {
  const { value } = options();
  const channel = new MockRemoteChannel({ protocolVersion: 999 });
  const transport = createTransport('remote', value, { channel });
  await assert.rejects(() => transport.start(), error => {
    assert.ok(error instanceof RemoteProtocolError);
    assert.equal(error.code, 'REMOTE_PROTOCOL_MISMATCH');
    return true;
  });
});

test('remote forwards frames into the same handlers as stdio', async () => {
  const { value, calls } = options();
  const channel = new MockRemoteChannel();
  const transport = createTransport('remote', value, { channel });
  await transport.start();

  channel.push({ type: 'status', payload: { sessionId: 's1', status: 'running' } });
  channel.push({ type: 'event', payload: { sessionId: 's1', event: { type: 'turn/start' } } });
  channel.push({ type: 'assistant', frame: { type: 'start', attemptId: 'a', revision: 1 } });
  channel.push({
    type: 'question',
    requestId: 'q-1',
    request: { callId: null, timed: false, questions: [] },
  });
  channel.push({
    type: 'approval',
    requestId: 'a-1',
    request: { callId: 'c', toolName: 'bash', reason: 'run' },
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.map(call => call[0]), ['status', 'event', 'assistant', 'question', 'approval']);
  assert.ok(channel.requests.some(entry => entry.method === REMOTE_METHODS.sessionAnswer));
  assert.ok(channel.requests.some(entry => entry.method === REMOTE_METHODS.sessionApproval));
});

test('remote prompt, cancel and model selection use the contract methods', async () => {
  const { value } = options();
  const channel = new MockRemoteChannel();
  const transport = createTransport('remote', value, { channel });
  await transport.start();

  await transport.prompt('hi', undefined, 'steer');
  await transport.cancel();
  await transport.setConfig({ model: 'next', reasoningEffort: 'low' });

  const promptParams = channel.lastParams(REMOTE_METHODS.sessionPrompt);
  // The request id is minted per prompt so a reconnect retry can be deduped.
  assert.match(promptParams.requestId, /^paseo-/);
  assert.deepEqual({ ...promptParams, requestId: undefined }, {
    requestId: undefined,
    sessionId: 's1',
    contentBlocks: [{ type: 'text', text: 'hi' }],
    delivery: 'steer',
  });
  assert.deepEqual(channel.lastParams(REMOTE_METHODS.sessionCancel), { sessionId: 's1' });
  assert.deepEqual(channel.lastParams(REMOTE_METHODS.sessionSelectModel), {
    sessionId: 's1',
    model: 'next',
    reasoningEffort: 'low',
  });
});

test('unsupported capabilities throw instead of pretending', async () => {
  const { value } = options();
  const transport = createTransport('remote', value, { channel: new MockRemoteChannel() });
  await transport.start();
  assert.throws(() => transport.presets(), error => {
    assert.ok(error instanceof UnsupportedTransportCapabilityError);
    assert.equal(error.capability, 'presets');
    return true;
  });
});

test('shutdown releases the subscription and closes the carrier without killing the session', async () => {
  const { value, calls } = options();
  const channel = new MockRemoteChannel();
  const transport = createTransport('remote', value, { channel });
  await transport.start();
  await transport.shutdown();

  assert.deepEqual(channel.lastParams(REMOTE_METHODS.sessionClose), { sessionId: 's1' });
  assert.equal(channel.closed, true);
  channel.push({ type: 'status', payload: { sessionId: 's1', status: 'idle' } });
  assert.ok(!calls.some(call => call[0] === 'status'));
});

test('remote forwards rewind and current-seq to the host', async () => {
  const { value } = options();
  const channel = new MockRemoteChannel({ capabilities: { rewind: true } });
  const transport = createTransport('remote', value, { channel });
  await transport.start();
  assert.equal(await transport.currentSeq(), 42);
  const forked = await transport.rewind(7);
  assert.deepEqual(forked, { sessionId: 'mock-fork' });
  const reply = channel.lastParams(REMOTE_METHODS.sessionRewind);
  assert.equal(reply.seq, 7);
  assert.equal(reply.sessionId, 's1');
});

test('remote asks for the current status so a mid-turn open is not idle', async () => {
  const { value, calls } = options();
  const channel = new MockRemoteChannel({ sessionStatus: 'running' });
  const transport = createTransport('remote', value, { channel });
  await transport.start();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls.filter(entry => entry[0] === 'status').map(entry => entry[1]), [
    { sessionId: 's1', status: 'running' },
  ]);
  transport.kill();
});

test('remote ignores a host that cannot report status', async () => {
  const { value, calls } = options();
  const channel = new MockRemoteChannel();
  const transport = createTransport('remote', value, { channel });
  await transport.start();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls.filter(entry => entry[0] === 'status').length, 0);
  transport.kill();
});
