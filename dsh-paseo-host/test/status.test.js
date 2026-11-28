import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readLiveStatuses, relayLiveStatuses, writeLiveStatus } from '../lib/sync.js';

function useHome() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-paseo-status-'));
  process.env.DSH_HOME = home;
  return home;
}

test('写读状态：running 为 true，过期后按 false', () => {
  useHome();
  writeLiveStatus('a1', true);
  assert.equal(readLiveStatuses(30000).get('a1'), true);
  assert.equal(readLiveStatuses(-1).get('a1'), false);
});

test('relay：变化时发事件，同状态不重复，回落后发 false', () => {
  useHome();
  const emitted = [];
  const ctx = { emit: (event, sessionId, running) => emitted.push([event, sessionId, running]) };
  const options = { statusIntervalMs: 1000, statusTtlMs: 30000, statusResendMs: 60000 };
  const state = { last: new Map(), lastSent: new Map() };

  writeLiveStatus('a1', true);
  relayLiveStatuses(ctx, options, state);
  assert.deepEqual(emitted, [['api-session/status', 'a1', true]]);

  relayLiveStatuses(ctx, options, state);
  assert.equal(emitted.length, 1);

  writeLiveStatus('a1', false);
  relayLiveStatuses(ctx, options, state);
  assert.deepEqual(emitted.at(-1), ['api-session/status', 'a1', false]);
});

test('relay：超过重发窗口会无条件重发当前状态', () => {
  useHome();
  const emitted = [];
  const ctx = { emit: (event, sessionId, running) => emitted.push([event, sessionId, running]) };
  const options = { statusIntervalMs: 1000, statusTtlMs: 30000, statusResendMs: 0 };
  const state = { last: new Map(), lastSent: new Map() };

  writeLiveStatus('a1', true);
  relayLiveStatuses(ctx, options, state);
  relayLiveStatuses(ctx, options, state);
  assert.equal(emitted.length, 2);
});
