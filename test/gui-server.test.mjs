import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createGuiServer, demoWorkspace, listTree, originAllowed, readWorkspaceFile } from '../src/gui-server.mjs';

test('demo workspace tree and file reads stay within the workspace', async (t) => {
  let tree;
  try { tree = await listTree(demoWorkspace); }
  catch (error) { if (error.code === 'EPERM') return t.skip('Codex sandbox denied filesystem access inside node:test worker'); throw error; }
  assert.ok(tree.some((entry) => entry.name === 'calculator.mjs'));
  assert.ok(!tree.some((entry) => entry.name === '.git'));
  const file = await readWorkspaceFile(demoWorkspace, 'calculator.mjs');
  assert.match(file.content, /percentageOf/);
  await assert.rejects(readWorkspaceFile(demoWorkspace, '../package.json'), /outside|Invalid/);
  await assert.rejects(readWorkspaceFile(demoWorkspace, '.git/config'), /outside/);
});

test('workspace file reader rejects symlink escapes', async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'studio-security-'));
  const root = path.join(parent, 'workspace');
  await mkdir(root);
  await writeFile(path.join(parent, 'secret.txt'), 'not for the viewer');
  try {
    try { await symlink(path.join(parent, 'secret.txt'), path.join(root, 'escape.txt')); }
    catch (error) { if (error.code === 'EPERM') return t.skip('Codex sandbox does not permit creating symlinks'); throw error; }
    await assert.rejects(readWorkspaceFile(root, 'escape.txt'), /Symbolic links/);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

import http from 'node:http';

function makeRequest(port, urlPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({
        status: res.statusCode,
        text: () => Promise.resolve(data),
        json: () => Promise.resolve(data ? JSON.parse(data) : {}),
      }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('GUI API validates host and origin and exposes GET only', async (t) => {
  const server = createGuiServer({ logger: { error() {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const headers = { Host: '127.0.0.1:4174', Origin: 'http://127.0.0.1:5173' };
  let good;
  try { good = await makeRequest(port, '/api/tree', { headers }); }
  catch (error) { if (error.code === 'EACCES' || error.code === 'EPERM') return t.skip('Codex sandbox denied loopback client sockets'); throw error; }
  assert.equal(good.status, 200);
  const badOrigin = await makeRequest(port, '/api/tree', { headers: { ...headers, Origin: 'https://example.com' } });
  assert.equal(badOrigin.status, 403);
  const badHost = await makeRequest(port, '/api/tree', { headers: { ...headers, Host: `192.168.1.3:${port}` } });
  assert.equal(badHost.status, 403);
  const write = await makeRequest(port, '/api/tree', { method: 'POST', headers });
  assert.equal(write.status, 405);
});

test('only the intended local GUI origins are accepted', () => {
  assert.equal(originAllowed({ headers: { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' } }), true);
  assert.equal(originAllowed({ headers: { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:9999' } }), false);
});

test('chat is tool-free, streams a response, and passes only validated selected demo content', async (t) => {
  let received;
  const server = createGuiServer({ logger: { error() {} }, model: async (args) => {
    received = args;
    const bytes = new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"Safe answer"}\n\ndata: [DONE]\n\n');
    return new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
  } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const headers = { Host: '127.0.0.1:4174', Origin: 'http://127.0.0.1:5173', 'Content-Type': 'application/json' };
  let good;
  try { good = await makeRequest(port, '/api/chat', { method: 'POST', headers, body: JSON.stringify({ mode: 'Ask', prompt: 'Explain it', filePath: 'calculator.mjs', history: [] }) }); }
  catch (error) { if (error.code === 'EACCES' || error.code === 'EPERM') return t.skip('Codex sandbox denied loopback client sockets'); throw error; }
  assert.equal(good.status, 200);
  assert.equal(await good.text(), 'Safe answer');
  assert.equal(received.mode, 'Ask');
  assert.match(received.file.content, /percentageOf/);
  assert.equal(received.file.path, 'calculator.mjs');
  const traversal = await makeRequest(port, '/api/chat', { method: 'POST', headers, body: JSON.stringify({ mode: 'Audit', prompt: 'audit', filePath: '../package.json' }) });
  assert.equal(traversal.status, 403);
  const badOrigin = await makeRequest(port, '/api/chat', { method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body: JSON.stringify({ mode: 'Ask', prompt: 'hi' }) });
  assert.equal(badOrigin.status, 403);
  const invalid = await makeRequest(port, '/api/chat', { method: 'POST', headers, body: JSON.stringify({ mode: 'Fix', prompt: 'write a file' }) });
  assert.equal(invalid.status, 400);
  const write = await makeRequest(port, '/api/file?path=calculator.mjs', { method: 'POST', headers });
  assert.equal(write.status, 405);
});

test('chat adapter reports missing credentials and provider failures without exposing credentials', async () => {
  const { callModel } = await import('../src/gui-server.mjs');
  await assert.rejects(callModel({ prompt: 'hi', mode: 'Ask', history: [], file: null, apiKey: '' }), /Set OPENAI_API_KEY/);
  await assert.rejects(callModel({ prompt: 'hi', mode: 'Ask', history: [], file: null, apiKey: 'test-key', fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'quota exceeded' } }), { status: 429 }) }), /rate limit or quota/);
});
