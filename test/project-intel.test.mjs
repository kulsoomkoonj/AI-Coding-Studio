import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { projectSearch, previewReplaceInFile, applyReplaceInFile, symbolIndex } from '../src/project-intel.mjs';
import { getProjectInstructions, saveProjectInstructions, readProjectInstructions } from '../src/project-instructions.mjs';

async function tmpProject(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'intel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'a.mjs'), 'export function add(a, b) { return a + b; }\nexport const mul = (a, b) => a * b;\nexport class Calc {}\n', 'utf8');
  await mkdir(path.join(dir, 'sub'), { recursive: true });
  await writeFile(path.join(dir, 'sub', 'b.py'), 'def greet(name):\n    return name\nclass Greeter:\n    pass\n', 'utf8');
  return dir;
}

test('projectSearch finds matches across nested files', async (t) => {
  const dir = await tmpProject(t);
  const res = await projectSearch(dir, 'return');
  assert.ok(res.results.length >= 2);
  assert.ok(res.results.some((r) => r.file === 'a.mjs'));
  assert.ok(res.results.some((r) => r.file === 'sub/b.py'));
});

test('projectSearch rejects short queries', async (t) => {
  const dir = await tmpProject(t);
  await assert.rejects(projectSearch(dir, 'a'), /at least 2/);
});

test('replace preview does not write; apply writes', async (t) => {
  const dir = await tmpProject(t);
  const preview = await previewReplaceInFile(dir, 'a.mjs', 'add', 'sum');
  assert.equal(preview.count, 1);
  // File unchanged after preview
  assert.match(await readFile(path.join(dir, 'a.mjs'), 'utf8'), /function add/);
  const applied = await applyReplaceInFile(dir, 'a.mjs', 'add', 'sum');
  assert.equal(applied.count, 1);
  assert.match(await readFile(path.join(dir, 'a.mjs'), 'utf8'), /function sum/);
});

test('replace stays inside workspace (path traversal blocked)', async (t) => {
  const dir = await tmpProject(t);
  await assert.rejects(previewReplaceInFile(dir, '../escape.txt', 'x', 'y'), /outside workspace|restricted|not found|Invalid/i);
});

test('symbolIndex captures JS and Python symbols', async (t) => {
  const dir = await tmpProject(t);
  const { symbols } = await symbolIndex(dir);
  const names = symbols.map((s) => s.name);
  assert.ok(names.includes('add'));
  assert.ok(names.includes('Calc'));
  assert.ok(names.includes('greet'));
  assert.ok(names.includes('Greeter'));
});

test('project instructions persist and read back', async (t) => {
  const dir = await tmpProject(t);
  assert.equal(await readProjectInstructions(dir), '');
  await saveProjectInstructions(dir, 'Use 2-space indent. Prefer named exports.');
  const got = await getProjectInstructions(dir);
  assert.match(got.content, /2-space indent/);
  assert.equal(got.path, '.studio/instructions.md');
});

test('project instructions reject oversized payloads', async (t) => {
  const dir = await tmpProject(t);
  await assert.rejects(saveProjectInstructions(dir, 'x'.repeat(17 * 1024)), /16 KB/);
});
