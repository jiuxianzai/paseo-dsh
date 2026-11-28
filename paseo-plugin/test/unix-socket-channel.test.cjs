require('./register-typescript.cjs');

const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const net = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const { UnixSocketChannel } = require('../server/transport/index.ts');

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'paseo-unix-'));
  return join(dir, 'r.sock');
}

function startHost(socketPath, onRequest) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== '') onRequest(socket, JSON.parse(line));
        newline = buffer.indexOf('\n');
      }
    });
  });
  return new Promise(resolve => server.listen(socketPath, () => resolve({
    server,
    close: () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close();
    },
  })));
}

function settle(ms = 50) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

test('request/response over a unix socket', async t => {
  const socketPath = fixture();
  const host = await startHost(socketPath, (socket, message) => {
    socket.write(`${JSON.stringify({
      id: message.id,
      result: { protocolVersion: 1, echo: message.method },
    })}\n`);
  });
  t.after(() => host.close());

  const channel = new UnixSocketChannel(socketPath);
  await channel.connect();
  const hello = await channel.request('hello', { protocolVersion: 1 });
  assert.deepEqual(hello, { protocolVersion: 1, echo: 'hello' });
  channel.close();
});

test('server frames reach subscribers', async t => {
  const socketPath = fixture();
  let socketRef;
  const host = await startHost(socketPath, (socket, message) => {
    socketRef = socket;
    socket.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
  });
  t.after(() => host.close());

  const channel = new UnixSocketChannel(socketPath);
  await channel.connect();
  await channel.request('hello');

  const frames = [];
  channel.subscribe(frame => frames.push(frame));
  socketRef.write(`${JSON.stringify({ frame: { type: 'status', payload: { sessionId: 's1', status: 'running' } } })}\n`);
  await settle();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, 'status');
  channel.close();
});

test('closing rejects pending requests', async t => {
  const socketPath = fixture();
  const host = await startHost(socketPath, () => {});
  t.after(() => host.close());

  const channel = new UnixSocketChannel(socketPath);
  await channel.connect();
  const pending = channel.request('hello');
  channel.close();
  await assert.rejects(() => pending, /closed/);
});
