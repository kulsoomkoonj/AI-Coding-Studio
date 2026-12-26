import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createGuiServer, demoWorkspace } from '../src/gui-server.mjs';

function request(port, urlPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        Host: '127.0.0.1:4174',
        Origin: 'http://127.0.0.1:5173',
        'Content-Type': 'application/json',
        ...headers,
      },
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
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('Milestone 1: File creation, save, rename, and delete lifecycle within workspace', async (t) => {
  const server = createGuiServer({ logger: { error() {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  // 1. Create a new test file
  const testFileName = `test-m1-temp-${Date.now()}.txt`;
  const createRes = await request(port, '/api/file/create', {
    method: 'POST',
    body: { path: testFileName, type: 'file', content: 'Initial test content' },
  });
  assert.equal(createRes.status, 200);
  const createData = await createRes.json();
  assert.equal(createData.created, true);

  // 2. Read the newly created file
  const readRes = await request(port, `/api/file?path=${testFileName}`);
  assert.equal(readRes.status, 200);
  const readData = await readRes.json();
  assert.equal(readData.content, 'Initial test content');

  // 3. Edit and save the file
  const saveRes = await request(port, '/api/file/save', {
    method: 'POST',
    body: { path: testFileName, content: 'Updated test content from editor' },
  });
  assert.equal(saveRes.status, 200);
  const saveData = await saveRes.json();
  assert.equal(saveData.saved, true);

  // Verify updated content
  const verifyRes = await request(port, `/api/file?path=${testFileName}`);
  assert.equal((await verifyRes.json()).content, 'Updated test content from editor');

  // 4. Rename the file
  const renamedName = `renamed-${testFileName}`;
  const renameRes = await request(port, '/api/file/rename', {
    method: 'POST',
    body: { oldPath: testFileName, newPath: renamedName },
  });
  assert.equal(renameRes.status, 200);
  assert.equal((await renameRes.json()).renamed, true);

  // 5. Delete the file
  const deleteRes = await request(port, '/api/file/delete', {
    method: 'POST',
    body: { path: renamedName },
  });
  assert.equal(deleteRes.status, 200);
  assert.equal((await deleteRes.json()).deleted, true);

  // Confirm file is gone
  const notFoundRes = await request(port, `/api/file?path=${renamedName}`);
  assert.equal(notFoundRes.status, 404);
});

test('Milestone 1 Security: Path traversal and sensitive paths are strictly protected', async (t) => {
  const server = createGuiServer({ logger: { error() {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  // Try to create outside workspace
  const traversalCreate = await request(port, '/api/file/create', {
    method: 'POST',
    body: { path: '../escape.txt', type: 'file', content: 'malicious' },
  });
  assert.equal(traversalCreate.status, 403);

  // Try to create forbidden .env file
  const envCreate = await request(port, '/api/file/create', {
    method: 'POST',
    body: { path: '.env', type: 'file', content: 'SECRET=123' },
  });
  assert.equal(envCreate.status, 403);

  // Try to delete protected .git directory
  const gitDelete = await request(port, '/api/file/delete', {
    method: 'POST',
    body: { path: '.git' },
  });
  assert.equal(gitDelete.status, 403);

  // Try to save outside workspace
  const saveTraversal = await request(port, '/api/file/save', {
    method: 'POST',
    body: { path: '../../evil.txt', content: 'hacked' },
  });
  assert.equal(saveTraversal.status, 403);
});

test('Milestone 1: Git status, diff, scripts, and workspace endpoints', async (t) => {
  const server = createGuiServer({ logger: { error() {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  // Workspace endpoint
  const wsRes = await request(port, '/api/workspace');
  assert.equal(wsRes.status, 200);
  const wsData = await wsRes.json();
  assert.ok(wsData.name.includes('demo-workspace'));
  assert.equal(wsData.isGit, true);
  assert.ok(wsData.branch);

  // Git status endpoint
  const gitRes = await request(port, '/api/git');
  assert.equal(gitRes.status, 200);
  const gitData = await gitRes.json();
  assert.ok(gitData.branch);
  assert.ok(Array.isArray(gitData.entries));

  // Git diff endpoint
  const diffRes = await request(port, '/api/git/diff');
  assert.equal(diffRes.status, 200);
  const diffData = await diffRes.json();
  assert.ok('diff' in diffData);

  // Scripts endpoint
  const scriptsRes = await request(port, '/api/scripts');
  assert.equal(scriptsRes.status, 200);
  const scriptsData = await scriptsRes.json();
  assert.ok(scriptsData.scripts);
  assert.equal(scriptsData.scripts.test, 'node --test');
});

test('Milestone 1: Pluggable AI provider status and Mock streaming response', async (t) => {
  const server = createGuiServer({ logger: { error() {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  // Check AI status
  const aiStatus = await request(port, '/api/ai/status');
  assert.equal(aiStatus.status, 200);
  const statusData = await aiStatus.json();
  assert.ok(['ollama', 'mock', 'openai'].includes(statusData.current));
  assert.equal(statusData.available.length, 3);

  // Switch to mock provider
  const setProviderRes = await request(port, '/api/ai/provider', {
    method: 'POST',
    body: { provider: 'mock' },
  });
  assert.equal(setProviderRes.status, 200);

  // Stream mock response
  const chatRes = await request(port, '/api/chat', {
    method: 'POST',
    body: {
      mode: 'Ask',
      prompt: 'Explain what the demo calculator does',
      filePath: 'calculator.mjs',
      history: [],
    },
  });
  assert.equal(chatRes.status, 200);
  const responseText = await chatRes.text();
  assert.match(responseText, /SIMULATED MOCK AI RESPONSE/);
  assert.match(responseText, /calculator\.mjs/);
});

test('Milestone 1: Script execution rejects disallowed commands and enforces allowlist', async (t) => {
  const server = createGuiServer({ logger: { error() {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  // Try to execute a non-existent or dangerous script
  const badScript = await request(port, '/api/run', {
    method: 'POST',
    body: { script: 'malicious-rm-rf' },
  });
  assert.equal(badScript.status, 403);

  // Try to execute script with injection characters
  const injection = await request(port, '/api/run', {
    method: 'POST',
    body: { script: 'test; whoami' },
  });
  assert.equal(injection.status, 400);

  // Execute the safe allowlisted 'test' script
  const runTest = await request(port, '/api/run', {
    method: 'POST',
    body: { script: 'test' },
  });
  assert.equal(runTest.status, 200);
  const runResult = await runTest.json();
  assert.equal(runResult.script, 'test');
  assert.ok('exitCode' in runResult);
  assert.ok(runResult.durationMs >= 0);
});

test('Milestone 1 Security: Colons, protected deletions, and junction escapes are blocked', async (t) => {
  const { mkdtemp, mkdir, rm, symlink, writeFile } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { readWorkspaceFile } = await import('../src/gui-server.mjs');

  const server = createGuiServer({ logger: { error() {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  // Test colon in path (NTFS stream or drive escape)
  const colonRes = await request(port, '/api/file?path=calculator.mjs::$DATA');
  assert.equal(colonRes.status, 400);

  // Test protected file deletion
  const deletePkg = await request(port, '/api/file/delete', {
    method: 'POST',
    body: { path: 'package.json' },
  });
  assert.equal(deletePkg.status, 403);

  // Test Directory Junction escape (Windows junction without admin privileges)
  const tempParent = await mkdtemp(path.join(os.tmpdir(), 'studio-junction-'));
  const fakeWorkspace = path.join(tempParent, 'ws');
  const secretDir = path.join(tempParent, 'secret-dir');
  await mkdir(fakeWorkspace);
  await mkdir(secretDir);
  await writeFile(path.join(secretDir, 'topsecret.txt'), 'confidential');

  try {
    let junctionCreated = false;
    try {
      await symlink(secretDir, path.join(fakeWorkspace, 'junction-link'), 'junction');
      junctionCreated = true;
    } catch {}

    if (junctionCreated) {
      await assert.rejects(
        readWorkspaceFile(fakeWorkspace, 'junction-link/topsecret.txt'),
        /outside|Symbolic/
      );
    }
  } finally {
    await rm(tempParent, { recursive: true, force: true });
  }
});
