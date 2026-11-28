require('./register-typescript.cjs');

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { RemoteTransport } = require('../server/transport/remote/transport.ts');
const { REMOTE_METHODS, REMOTE_PROTOCOL_VERSION } = require('../server/transport/remote/protocol.ts');

/**
 * A channel that can drop the carrier or fail one request, which is what a DSH
 * desktop restart looks like from the Paseo side: the socket dies, or a write
 * lands on a half-open socket and nothing ever answers.
 */
class FlakyChannel {
  constructor() {
    this.requests = [];
    this.listeners = new Set();
    this.connected = false;
    this.failNext = 0;
    this.connects = 0;
  }

  async connect() {
    this.connects += 1;
    this.connected = true;
  }

  disconnect() {
    this.connected = false;
  }

  async request(method, params) {
    if (!this.connected) throw new Error('mock channel is not connected');
    this.requests.push({ method, params });
    if (method === REMOTE_METHODS.hello) {
      return { protocolVersion: REMOTE_PROTOCOL_VERSION, host: { id: 'flaky' }, capabilities: {} };
    }
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error(`remote request timed out: ${method}`);
    }
    return {};
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close() {
    this.connected = false;
    this.listeners.clear();
  }
}

function makeTransport(channel) {
  return new RemoteTransport({
    sessionId: 's1',
    cwd: '/tmp/project',
    route: { provider: 'p', model: 'm' },
    mode: 'build',
    models: [],
    thinkingOptions: [],
    capabilities: [],
    emit: () => {},
    onEvent: () => {},
    onStatus: () => {},
    onQuestion: async () => ({ answers: [] }),
  }, channel);
}

test('请求超时后重连并重试，prompt 的 requestId 保持不变', async () => {
  const channel = new FlakyChannel();
  const transport = makeTransport(channel);

  await transport.start();
  channel.failNext = 1;

  await transport.prompt('hi');

  const prompts = channel.requests.filter(entry => entry.method === REMOTE_METHODS.sessionPrompt);
  assert.equal(prompts.length, 2, '应当重试一次');
  assert.equal(prompts[0].params.requestId, prompts[1].params.requestId, '重试必须复用同一个 requestId');
  assert.equal(channel.connects, 2, '应当重新建立一次连接');

  await transport.shutdown();
});

test('重连后的 session/open 不再带模型，避免重置用户选择', async () => {
  const channel = new FlakyChannel();
  const transport = makeTransport(channel);

  await transport.start();
  channel.failNext = 1;
  await transport.prompt('hi');

  const opens = channel.requests.filter(entry => entry.method === REMOTE_METHODS.sessionOpen);
  assert.equal(opens.length, 2, '应当重新 open 一次以恢复 Host 侧订阅');
  assert.equal(opens[0].params.provider, 'p');
  assert.equal(opens[0].params.model, 'm');
  assert.equal(opens[1].params.provider, undefined);
  assert.equal(opens[1].params.model, undefined);

  await transport.shutdown();
});

test('连接断开后下一次调用自动重连', async () => {
  const channel = new FlakyChannel();
  const transport = makeTransport(channel);

  await transport.start();
  channel.disconnect();

  await transport.prompt('hi');

  assert.equal(channel.requests.filter(entry => entry.method === REMOTE_METHODS.sessionPrompt).length, 1);
  assert.equal(channel.connects, 2);

  await transport.shutdown();
});

test('协议版本不匹配不重试', async () => {
  const channel = new FlakyChannel();
  channel.request = async function request(method, params) {
    this.requests.push({ method, params });
    if (method === REMOTE_METHODS.hello) return { protocolVersion: 99, host: { id: 'flaky' }, capabilities: {} };
    return {};
  };
  const transport = makeTransport(channel);

  await assert.rejects(() => transport.start(), /protocol/);
  assert.equal(channel.connects, 1, '协议错误不是连接问题，不应重连');
});
