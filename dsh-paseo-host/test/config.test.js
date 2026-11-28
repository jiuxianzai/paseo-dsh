import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply, DEFAULTS, normalizeConfig } from '../lib/index.js';
import { HOST_DEFAULTS, socketPathOf } from '../lib/host.js';
import { SYNC_DEFAULTS, startSyncLoop } from '../lib/sync.js';

test('defaults keep both halves on and the sync in shared-ownership mode', () => {
  const options = normalizeConfig(undefined);
  assert.equal(options.enabled, true);
  assert.equal(options.host.enabled, HOST_DEFAULTS.enabled);
  assert.equal(options.sync.ownership, SYNC_DEFAULTS.ownership);
  assert.equal(options.liveStatusWrite, false);
  assert.equal(options.liveStatusRelay, true);
  assert.equal(options.statusIntervalMs, DEFAULTS.statusIntervalMs);
});

test('grouped config wins over flat legacy keys', () => {
  const options = normalizeConfig({
    ownership: false,
    syncTitle: true,
    sync: { ownership: true },
    // host group is absent, so the flat socket path lands there
    socketPath: '/tmp/custom.sock',
  });
  assert.equal(options.sync.ownership, true);
  assert.equal(options.sync.syncTitle, true);
  assert.equal(options.host.socketPath, '/tmp/custom.sock');
});

test('flat legacy keys fill the groups they belong to', () => {
  const options = normalizeConfig({
    ownership: false,
    syncArchive: false,
    syncTitle: true,
    intervalMs: 10000,
    maxMessages: 5,
    debug: true,
  });
  assert.equal(options.sync.ownership, false);
  assert.equal(options.sync.syncArchive, false);
  assert.equal(options.sync.syncTitle, true);
  assert.equal(options.sync.intervalMs, 10000);
  assert.equal(options.host.maxMessages, 5);
  assert.equal(options.host.debug, true);
});

test('enabled:false is respected by the entry point', () => {
  const options = normalizeConfig({ enabled: false });
  assert.equal(options.enabled, false);
  // apply() must be a no-op rather than throwing on a bare context.
  assert.equal(apply({}, { enabled: false }), undefined);
});

test('non-numeric status knobs fall back to defaults', () => {
  const options = normalizeConfig({ statusIntervalMs: 'soon', statusTtlMs: null });
  assert.equal(options.statusIntervalMs, DEFAULTS.statusIntervalMs);
  assert.equal(options.statusTtlMs, DEFAULTS.statusTtlMs);
});

test('socketPathOf resolves the DSH home default', () => {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = '/tmp/dsh-home-test';
  try {
    assert.equal(socketPathOf({ socketPath: '' }), '/tmp/dsh-home-test/paseo-remote.sock');
    assert.equal(socketPathOf({ socketPath: '/tmp/explicit.sock' }), '/tmp/explicit.sock');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

test('startSyncLoop returns an idempotent canceller', () => {
  const calls = [];
  // Keep the test's own start-up log out of the real ~/.dsh/paseo-host.log.
  const home = mkdtempSync(join(tmpdir(), 'dsh-paseo-loop-'));
  const dispose = startSyncLoop(
    { logger: { warn: () => {} }, get: () => undefined },
    { intervalMs: 1000, initialDelayMs: 0, logFile: join(home, 'paseo-host.log') },
    { warned: new Map(), done: new Set() },
  );
  assert.equal(typeof dispose, 'function');
  dispose();
  dispose();
  assert.deepEqual(calls, []);
});
