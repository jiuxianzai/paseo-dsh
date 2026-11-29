"use strict";
// DSH → Paseo import sync: planning rules and one end-to-end pass.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
require("./register-typescript.cjs");

const plan = require("../server/import-sync-plan.ts");
const sync = require("../server/import-sync.ts");

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-28T12:00:00.000Z");

function session(overrides = {}) {
  return {
    sessionId: "s1",
    cwd: "/Users/someone/project",
    title: "A task",
    updatedAt: NOW - 1000,
    running: false,
    blank: false,
    subagent: false,
    archived: false,
    ...overrides,
  };
}

const baseConfig = {
  ...plan.IMPORT_SYNC_DEFAULTS,
  sinceDays: 7,
  maxPerRun: 10,
  pollMs: 30_000,
};

function planWith(sessions, extra = {}) {
  return plan.planImports({
    sessions,
    importedSessionIds: new Set(),
    ledger: {},
    config: baseConfig,
    now: NOW,
    ...extra,
  });
}

test("imports an ordinary recent session", () => {
  const result = planWith([session()]);
  assert.equal(result.length, 1);
  assert.equal(result[0].sessionId, "s1");
  assert.equal(result[0].title, "A task");
});

test("skips archived, subagent, blank and stale sessions by default", () => {
  const result = planWith([
    session({ sessionId: "archived", archived: true }),
    session({ sessionId: "child", subagent: true }),
    session({ sessionId: "blank", blank: true }),
    session({ sessionId: "stale", updatedAt: NOW - 8 * DAY }),
  ]);
  assert.deepEqual(result, []);
});

test("honours the include switches", () => {
  const config = {
    ...baseConfig,
    includeArchived: true,
    includeSubagents: true,
    includeBlank: true,
    sinceDays: 0,
  };
  const result = planWith(
    [
      session({ sessionId: "archived", archived: true }),
      session({ sessionId: "child", subagent: true }),
      session({ sessionId: "blank", blank: true }),
      session({ sessionId: "old", updatedAt: NOW - 900 * DAY }),
    ],
    { config },
  );
  assert.deepEqual(result.map((entry) => entry.sessionId).sort(), ["archived", "blank", "child", "old"]);
});

test("skips sessions Paseo already imports", () => {
  const result = planWith([session()], { importedSessionIds: new Set(["s1"]) });
  assert.deepEqual(result, []);
});

test("the ledger stops a deleted agent from coming back", () => {
  const ledger = { s1: { updatedAt: NOW - 1000, importedAt: NOW - 500 } };
  assert.deepEqual(planWith([session()], { ledger }), []);
});

test("new activity past the ledger timestamp is eligible again", () => {
  const ledger = { s1: { updatedAt: NOW - 5000, importedAt: NOW - 500 } };
  const result = planWith([session()], { ledger });
  assert.equal(result.length, 1);
});

test("running sessions come first, then the most recently updated", () => {
  const result = planWith([
    session({ sessionId: "idle-old", updatedAt: NOW - 5000 }),
    session({ sessionId: "idle-new", updatedAt: NOW - 100 }),
    session({ sessionId: "running", running: true, updatedAt: NOW - 50_000 }),
  ]);
  assert.deepEqual(result.map((entry) => entry.sessionId), ["running", "idle-new", "idle-old"]);
});

test("maxPerRun caps one pass", () => {
  const config = { ...baseConfig, maxPerRun: 2 };
  const result = planWith(
    [
      session({ sessionId: "a", updatedAt: NOW - 1 }),
      session({ sessionId: "b", updatedAt: NOW - 2 }),
      session({ sessionId: "c", updatedAt: NOW - 3 }),
    ],
    { config },
  );
  assert.deepEqual(result.map((entry) => entry.sessionId), ["a", "b"]);
});

test("normalizes config and rejects nonsense", () => {
  assert.deepEqual(plan.normalizeImportSyncConfig(undefined), plan.IMPORT_SYNC_DEFAULTS);
  const custom = plan.normalizeImportSyncConfig({
    enabled: false,
    pollMs: 10,
    sinceDays: -4,
    maxPerRun: 9,
    includeBlank: "yes",
    workspaceMode: "shared",
  });
  assert.equal(custom.enabled, false);
  assert.equal(custom.pollMs, 5000);
  assert.equal(custom.sinceDays, plan.IMPORT_SYNC_DEFAULTS.sinceDays);
  assert.equal(custom.maxPerRun, 9);
  assert.equal(custom.includeBlank, false);
  assert.equal(custom.workspaceMode, "shared");
  assert.equal(plan.normalizeImportSyncConfig({ workspaceMode: "nonsense" }).workspaceMode, "per-session");
});

test("toSessionSummary reads the fields the sync needs", () => {
  const summary = sync.toSessionSummary({
    sessionId: "abc",
    cwd: "/tmp/x",
    updatedAt: 1234,
    running: true,
    blank: false,
    projections: { values: { title: "Hello", subagent: { mode: "continuable" } } },
  });
  assert.deepEqual(summary, {
    sessionId: "abc",
    cwd: "/tmp/x",
    title: "Hello",
    updatedAt: 1234,
    running: true,
    blank: false,
    subagent: true,
    archived: false,
  });
  assert.equal(sync.toSessionSummary({ cwd: "/tmp/x" }), null);
  assert.equal(sync.toSessionSummary(null), null);
});

test("readImportedSessionIds collects provider persistence handles", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-import-"));
  try {
    const dir = path.join(home, "agents", "Users-You-project");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "a.json"),
      JSON.stringify({
        id: "agent-1",
        persistence: {
          metadata: {
            pluginProviderPersistence: { version: 1, data: { sessionId: "dsh-1" } },
          },
        },
      }),
    );
    fs.writeFileSync(path.join(dir, "b.json"), JSON.stringify({ id: "agent-2" }));
    const ids = sync.readImportedSessionIds(home);
    assert.deepEqual([...ids], ["dsh-1"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("one pass imports only new sessions and records them in the ledger", async () => {
  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-import-home-"));
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-import-dsh-"));
  try {
    fs.mkdirSync(path.join(dshHome, "storages"), { recursive: true });
    fs.writeFileSync(
      path.join(dshHome, "storages", "workspace.json"),
      JSON.stringify({ global: { archivedSessionIds: ["gone"] } }),
    );
    fs.writeFileSync(
      path.join(paseoHome, "paseo-dsh-import-sync.json"),
      JSON.stringify({ enabled: true, sinceDays: 0, maxPerRun: 10, pollMs: 60_000 }),
    );

    const imported = [];
    const runtime = sync.startImportSync({
      paseoHome,
      dshHome,
      socketPath: "/tmp/does-not-matter.sock",
      watch: false,
      immediate: false,
      log: () => {},
      createChannel: () => ({
        connected: true,
        connect: async () => {},
        request: async (method) => {
          if (method === "hello") return { protocolVersion: 1 };
          return {
            items: [
              {
                sessionId: "new-1",
                cwd: "/Users/someone/project",
                updatedAt: NOW,
                running: false,
                blank: false,
                projections: { values: { title: "Fresh" } },
              },
              { sessionId: "gone", cwd: "/Users/someone/project", updatedAt: NOW, projections: { values: { title: "Old" } } },
              { sessionId: "empty", cwd: "/Users/someone/project", updatedAt: NOW, blank: true },
            ],
          };
        },
        subscribe: () => () => {},
        disconnect: () => {},
        close: () => {},
      }),
      importSession: async (entry) => {
        imported.push(entry.sessionId);
        return { agentId: `agent-${entry.sessionId}` };
      },
    });

    await runtime.runOnce();
    assert.deepEqual(imported, ["new-1"]);

    // Second pass: the ledger must keep it out even though no agent file exists.
    await runtime.runOnce();
    assert.deepEqual(imported, ["new-1"]);

    const state = JSON.parse(fs.readFileSync(sync.importSyncStatePath(paseoHome), "utf8"));
    assert.equal(state.sessions["new-1"].agentId, "agent-new-1");
    runtime.stop();
  } finally {
    fs.rmSync(paseoHome, { recursive: true, force: true });
    fs.rmSync(paseoHome, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});

test("per-session mode creates its own workspace through the daemon importer", async () => {
  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-import-ws-"));
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-import-dsh2-"));
  try {
    fs.writeFileSync(
      path.join(paseoHome, "paseo-dsh-import-sync.json"),
      JSON.stringify({ enabled: true, sinceDays: 0, maxPerRun: 5, workspaceMode: "per-session" }),
    );
    const own = [];
    const shared = [];
    let closed = 0;
    const runtime = sync.startImportSync({
      paseoHome,
      dshHome,
      socketPath: "/tmp/does-not-matter.sock",
      watch: false,
      log: () => {},
      createChannel: () => ({
        connected: true,
        connect: async () => {},
        request: async (method) =>
          method === "hello"
            ? { protocolVersion: 1 }
            : {
                items: [
                  {
                    sessionId: "ws-1",
                    cwd: "/Users/someone/project",
                    updatedAt: NOW,
                    projections: { values: { title: "Own workspace" } },
                  },
                ],
              },
        subscribe: () => () => {},
        disconnect: () => {},
        close: () => {},
      }),
      importer: async () => ({
        importIntoOwnWorkspace: async (target) => {
          own.push([target.sessionId, target.title]);
          return { agentId: "agent-ws", workspaceId: "wks_1" };
        },
        importIntoSharedWorkspace: async (target) => {
          shared.push(target.sessionId);
          return { agentId: "agent-shared" };
        },
        close: async () => {
          closed += 1;
        },
      }),
    });

    await runtime.runOnce();
    assert.deepEqual(own, [["ws-1", "Own workspace"]]);
    assert.deepEqual(shared, []);
    assert.equal(closed, 1);
    runtime.stop();
  } finally {
    fs.rmSync(paseoHome, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});

test("a stale socket (host not running) is skipped, not reported as a failure", async () => {
  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-import-stale-"));
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-import-stale-dsh-"));
  try {
    // Socket path provided directly, so the existsSync guard does not apply:
    // this reproduces the "file exists, nobody listens" case after a restart.
    fs.writeFileSync(path.join(paseoHome, "paseo-dsh-import-sync.json"), JSON.stringify({ enabled: true }));
    let imported = 0;
    const lines = [];
    const runtime = sync.startImportSync({
      paseoHome,
      dshHome,
      socketPath: "/tmp/stale.sock",
      watch: false,
      log: (line) => lines.push(line),
      createChannel: () => ({
        connected: false,
        connect: async () => {
          const error = new Error("connect ECONNREFUSED /tmp/stale.sock");
          error.code = "ECONNREFUSED";
          throw error;
        },
        request: async () => ({}),
        subscribe: () => () => {},
        disconnect: () => {},
        close: () => {},
      }),
      importSession: async () => {
        imported += 1;
        return { agentId: "nope" };
      },
    });
    await runtime.runOnce();
    assert.equal(imported, 0);
    assert.deepEqual(lines.filter((line) => line.includes("failed")), []);
    runtime.stop();
  } finally {
    fs.rmSync(paseoHome, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});

test("a disabled config does nothing", async () => {  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-import-off-"));
  try {
    fs.writeFileSync(path.join(paseoHome, "paseo-dsh-import-sync.json"), JSON.stringify({ enabled: false }));
    let called = 0;
    const runtime = sync.startImportSync({
      paseoHome,
      dshHome: paseoHome,
      socketPath: "/tmp/does-not-matter.sock",
      watch: false,
      log: () => {},
      createChannel: () => {
        called += 1;
        throw new Error("must not connect");
      },
    });
    await runtime.runOnce();
    assert.equal(called, 0);
    runtime.stop();
  } finally {
    fs.rmSync(paseoHome, { recursive: true, force: true });
  }
});

function writeArchiveFixture(paseoHome, dshHome, overrides = {}) {
  const bucket = path.join(paseoHome, "agents", "proj");
  fs.mkdirSync(bucket, { recursive: true });
  fs.writeFileSync(
    path.join(bucket, "agent-x.json"),
    JSON.stringify({
      id: "agent-x",
      provider: "deepseek-harness-native",
      cwd: "/tmp/project",
      ...(overrides.agentArchivedAt === undefined ? {} : { archivedAt: overrides.agentArchivedAt }),
      persistence: {
        metadata: {
          pluginProviderPersistence: { version: 1, data: { sessionId: "s1" } },
        },
      },
    }),
  );
  fs.mkdirSync(path.join(dshHome, "storages"), { recursive: true });
  fs.writeFileSync(
    path.join(dshHome, "storages", "workspace.json"),
    JSON.stringify({
      global: { archivedSessionIds: overrides.dshArchived ?? ["s1"] },
      tables: { workspaces: {} },
    }),
  );
  fs.writeFileSync(
    path.join(paseoHome, "paseo-dsh-import-sync-state.json"),
    JSON.stringify({
      version: 1,
      sessions: {
        s1: { updatedAt: 1, importedAt: 1, agentId: "agent-x" },
      },
    }),
  );
  fs.writeFileSync(
    path.join(paseoHome, "paseo-dsh-import-sync.json"),
    JSON.stringify({ enabled: true, syncArchive: true, ...(overrides.config ?? {}) }),
  );
}

function archiveRuntime(paseoHome, dshHome, archived) {
  return sync.startImportSync({
    paseoHome,
    dshHome,
    socketPath: "/tmp/does-not-matter.sock",
    watch: false,
    immediate: true,
    createChannel: () => ({
      connect: async () => {},
      request: async () => ({ items: [] }),
      subscribe: () => () => {},
      disconnect: () => {},
      close: () => {},
    }),
    importer: async () => ({
      importIntoOwnWorkspace: async () => ({ agentId: "agent-x" }),
      importIntoSharedWorkspace: async () => ({ agentId: "agent-x" }),
      archiveAgent: async (id) => {
        archived.push(id);
      },
      close: async () => {},
    }),
  });
}

test("a DSH archive is mirrored onto the imported Paseo agent", async () => {
  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-archive-mirror-"));
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-archive-dsh-"));
  try {
    writeArchiveFixture(paseoHome, dshHome);
    const archived = [];
    const runtime = archiveRuntime(paseoHome, dshHome, archived);
    await runtime.runOnce();
    assert.deepEqual(archived, ["agent-x"]);
    runtime.stop();
  } finally {
    fs.rmSync(paseoHome, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});

test("an agent already archived in Paseo is not archived again", async () => {
  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-archive-skip-"));
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-archive-skip-dsh-"));
  try {
    writeArchiveFixture(paseoHome, dshHome, { agentArchivedAt: "2026-11-28T00:00:00.000Z" });
    const archived = [];
    const runtime = archiveRuntime(paseoHome, dshHome, archived);
    await runtime.runOnce();
    assert.deepEqual(archived, []);
    runtime.stop();
  } finally {
    fs.rmSync(paseoHome, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});

test("a session that is not archived in DSH is left alone", async () => {
  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-archive-none-"));
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-archive-none-dsh-"));
  try {
    writeArchiveFixture(paseoHome, dshHome, { dshArchived: [] });
    const archived = [];
    const runtime = archiveRuntime(paseoHome, dshHome, archived);
    await runtime.runOnce();
    assert.deepEqual(archived, []);
    runtime.stop();
  } finally {
    fs.rmSync(paseoHome, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});
