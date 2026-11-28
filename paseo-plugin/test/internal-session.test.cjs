require('./register-typescript.cjs');

const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, lstatSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const {
  isPaseoInternalCwd,
  internalDshHomeOf,
  prepareInternalDshHome,
} = require('../server/internal-session.ts');

test('内部插件 cwd 被识别', () => {
  assert.equal(isPaseoInternalCwd('/Users/x/.paseo/plugin-data/better-paseo/title-helper'), true);
  assert.equal(isPaseoInternalCwd('/Users/x/.paseo-plugin-data/foo'), true);
  assert.equal(isPaseoInternalCwd('/Users/x/project'), false);
  assert.equal(isPaseoInternalCwd(''), false);
  assert.equal(isPaseoInternalCwd(undefined), false);
});

test('隔离 home 默认放在 DSH_HOME 下，可被环境变量覆盖', () => {
  assert.equal(internalDshHomeOf({ DSH_HOME: '/tmp/dsh-home' }), '/tmp/dsh-home/paseo-internal');
  assert.equal(
    internalDshHomeOf({ DSH_HOME: '/tmp/dsh-home', DSH_PASEO_INTERNAL_HOME: '/tmp/other' }),
    '/tmp/other',
  );
});

test('准备隔离 home：共享主 home 的 profile 与凭据，且幂等', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-internal-'));
  const home = join(base, 'paseo-internal');
  try {
    mkdirSync(join(base, 'profiles'), { recursive: true });
    writeFileSync(join(base, '.credentials.yaml'), 'OPENCODE_API_KEY: test\n');
    const env = { DSH_HOME: base };

    assert.equal(prepareInternalDshHome(env), home);
    assert.equal(existsSync(join(home, 'profiles')), true);
    assert.equal(lstatSync(join(home, 'profiles')).isSymbolicLink(), true);
    assert.equal(existsSync(join(home, '.credentials.yaml')), true);

    // 第二次调用不会因为软链接已存在而报错，也不会替换它。
    const again = prepareInternalDshHome(env);
    assert.equal(again, home);
    assert.equal(lstatSync(join(home, 'profiles')).isSymbolicLink(), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('准备隔离 home：主 home 缺少条目时仍然返回路径', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-internal-empty-'));
  try {
    assert.equal(prepareInternalDshHome({ DSH_HOME: base }), join(base, 'paseo-internal'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
