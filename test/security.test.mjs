import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseWorkspaceArg } from '../src/security.mjs';
import { buildScriptEnv, executeWorkspaceScript } from '../src/gui-server.mjs';

test('workspace is mandatory', () => {
  assert.throws(() => parseWorkspaceArg([]), /Usage:/);
});
test('relative workspace resolves to an absolute path', () => {
  const result = parseWorkspaceArg(['--workspace', './demo-workspace']);
  assert.equal(typeof result, 'string');
  assert.ok(result.length > 3);
});

test('script env allowlist keeps runner variables and drops API keys', () => {
  const env = buildScriptEnv({
    PATH: '/usr/bin',
    HOME: '/home/studio',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    NODE_ENV: 'test',
    OPENAI_API_KEY: 'sk-secret-openai',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    GITHUB_TOKEN: 'gh-secret',
    STUDIO_SCRIPT_ENV_ALLOWLIST: '',
  });

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/studio');
  assert.equal(env.LANG, 'C.UTF-8');
  assert.equal(env.LC_ALL, 'C.UTF-8');
  assert.equal(env.NODE_ENV, 'test');
  assert.equal(env.CI, 'true');
  assert.equal(env.FORCE_COLOR, '0');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
});

test('script env allowlist can be extended without exposing unrelated secrets', () => {
  const env = buildScriptEnv({
    PATH: '/usr/bin',
    HOME: '/tmp',
    CUSTOM_TEST_FLAG: 'enabled',
    OPENAI_API_KEY: 'sk-secret-openai',
    STUDIO_SCRIPT_ENV_ALLOWLIST: 'CUSTOM_TEST_FLAG',
  }, 'CUSTOM_TEST_FLAG');

  assert.equal(env.CUSTOM_TEST_FLAG, 'enabled');
  assert.equal(env.OPENAI_API_KEY, undefined);
});

test('verification child processes do not inherit OPENAI_API_KEY', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'script-env-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'env-allowlist-workspace',
    private: true,
    type: 'module',
    scripts: { test: 'node dump-env.mjs' },
  }), 'utf8');
  await writeFile(
    path.join(dir, 'dump-env.mjs'),
    "process.stdout.write(JSON.stringify({ keys: Object.keys(process.env), openai: process.env.OPENAI_API_KEY ?? null, path: process.env.PATH ?? process.env.Path ?? null, home: process.env.HOME ?? process.env.USERPROFILE ?? null }));\n",
    'utf8',
  );

  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-secret-openai-should-not-leak';
  t.after(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  });

  const result = await executeWorkspaceScript(dir, 'test');
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const dumped = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(dumped.openai, null);
  assert.ok(dumped.path, 'PATH must be available to the test runner');
  assert.ok(dumped.home, 'HOME must be available to the test runner');
  assert.ok(!dumped.keys.includes('OPENAI_API_KEY'));
  assert.ok(!result.stdout.includes('sk-secret-openai-should-not-leak'));
});
