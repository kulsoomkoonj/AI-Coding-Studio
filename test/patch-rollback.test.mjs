import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, readdir, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PatchService } from '../src/agent/patch-service.mjs';
import { createStructuredProposal } from '../src/agent/proposal.mjs';
import { AgentOrchestrator } from '../src/agent/orchestrator.mjs';
import { AgentState } from '../src/agent/state-machine.mjs';
import { globalAuditLogger } from '../src/agent/audit-logger.mjs';
import { MockAIProvider } from '../src/ai-providers.mjs';

async function tempWorkspace(t, prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function approvalFor(proposal) {
  return { proposalHash: proposal.proposalHash, confirmation: 'APPLY' };
}

async function leftoverTempFiles(dir) {
  const names = await readdir(dir);
  return names.filter((name) => name.endsWith('.tmp'));
}

test('rollback restores an empty existing file instead of deleting it', async (t) => {
  const dir = await tempWorkspace(t, 'patch-empty-');
  const filePath = path.join(dir, 'empty.mjs');
  await writeFile(filePath, '', 'utf8');

  const patchService = new PatchService(dir);
  const proposal = createStructuredProposal({
    taskId: 'task-empty',
    filePath: 'empty.mjs',
    operationType: 'modify',
    originalContent: '',
    proposedContent: 'export const ready = true;\n',
  });

  await patchService.applyApprovedPatch({ proposal, approvalEvent: approvalFor(proposal) });
  assert.equal(await readFile(filePath, 'utf8'), 'export const ready = true;\n');
  assert.equal(patchService.getRollbackSnapshot('task-empty').existedBefore, true);
  assert.deepEqual(await leftoverTempFiles(dir), []);

  await patchService.rollbackPatch('task-empty');
  assert.equal(existsSync(filePath), true);
  assert.equal(await readFile(filePath, 'utf8'), '');
  assert.deepEqual(await leftoverTempFiles(dir), []);
});

test('rollback deletes a newly created file', async (t) => {
  const dir = await tempWorkspace(t, 'patch-new-');
  const filePath = path.join(dir, 'created.mjs');

  const patchService = new PatchService(dir);
  const proposal = createStructuredProposal({
    taskId: 'task-new',
    filePath: 'created.mjs',
    operationType: 'create',
    originalContent: '',
    proposedContent: 'export const created = true;\n',
  });

  await patchService.applyApprovedPatch({ proposal, approvalEvent: approvalFor(proposal) });
  assert.equal(existsSync(filePath), true);
  assert.equal(await readFile(filePath, 'utf8'), 'export const created = true;\n');
  assert.equal(patchService.getRollbackSnapshot('task-new').existedBefore, false);
  assert.deepEqual(await leftoverTempFiles(dir), []);

  await patchService.rollbackPatch('task-new');
  assert.equal(existsSync(filePath), false);
  assert.deepEqual(await leftoverTempFiles(dir), []);
});

test('rollback restores a modified file to its original content', async (t) => {
  const dir = await tempWorkspace(t, 'patch-mod-');
  const filePath = path.join(dir, 'calc.mjs');
  const original = 'export function add(a, b) { return a + b; }\n';
  await writeFile(filePath, original, 'utf8');

  const patchService = new PatchService(dir);
  const proposal = createStructuredProposal({
    taskId: 'task-mod',
    filePath: 'calc.mjs',
    operationType: 'modify',
    originalContent: original,
    proposedContent: 'export function add(a, b) { return a + b + 1; }\n',
  });

  await patchService.applyApprovedPatch({ proposal, approvalEvent: approvalFor(proposal) });
  assert.equal(await readFile(filePath, 'utf8'), 'export function add(a, b) { return a + b + 1; }\n');
  assert.equal(patchService.getRollbackSnapshot('task-mod').existedBefore, true);
  assert.deepEqual(await leftoverTempFiles(dir), []);

  await patchService.rollbackPatch('task-mod');
  assert.equal(existsSync(filePath), true);
  assert.equal(await readFile(filePath, 'utf8'), original);
  assert.deepEqual(await leftoverTempFiles(dir), []);
});

test('failed automatic rollback is surfaced on the task and audit log', async (t) => {
  const dir = await tempWorkspace(t, 'patch-rollback-fail-');
  await writeFile(path.join(dir, 'calculator.mjs'), 'export function add() {}\n', 'utf8');
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'rollback-fail-workspace',
    private: true,
    type: 'module',
    scripts: { test: 'node fail.mjs' },
  }), 'utf8');
  await writeFile(
    path.join(dir, 'fail.mjs'),
    "console.error('verification boom');\nprocess.exit(1);\n",
    'utf8',
  );

  const orchestrator = new AgentOrchestrator(dir, { provider: new MockAIProvider() });
  await orchestrator.startTask('Fix calculator');
  assert.equal(orchestrator.getState(), AgentState.AWAITING_APPROVAL);

  orchestrator.patchService.rollbackPatch = async () => {
    throw new Error('simulated rollback disk failure');
  };

  const summary = await orchestrator.submitApproval({
    taskId: orchestrator.currentTask.taskId,
    proposalHash: orchestrator.currentTask.proposal.proposalHash,
    confirmation: 'APPLY',
  });

  assert.equal(summary.state, AgentState.FAILED);
  assert.match(summary.task.rollbackError, /simulated rollback disk failure/);
  assert.match(summary.task.error, /Automatic rollback failed/);
  assert.equal(summary.task.verificationResult.passed, false);

  const logs = globalAuditLogger.getLogsForTask(summary.task.taskId);
  assert.ok(logs.some((entry) => entry.eventType === 'PATCH_ROLLBACK_FAILED'));
  assert.ok(logs.some((entry) => entry.eventType === 'TASK_FAILED_VERIFICATION' && entry.rollbackError));
});

test('rollback failure from an unwritable workspace is reported by PatchService', async (t) => {
  const dir = await tempWorkspace(t, 'patch-unwritable-');
  const filePath = path.join(dir, 'calc.mjs');
  const original = 'export const n = 1;\n';
  await writeFile(filePath, original, 'utf8');

  const patchService = new PatchService(dir);
  const proposal = createStructuredProposal({
    taskId: 'task-unwritable',
    filePath: 'calc.mjs',
    operationType: 'modify',
    originalContent: original,
    proposedContent: 'export const n = 2;\n',
  });

  await patchService.applyApprovedPatch({ proposal, approvalEvent: approvalFor(proposal) });
  await chmod(dir, 0o555);
  t.after(async () => {
    try { await chmod(dir, 0o755); } catch {}
  });

  await assert.rejects(patchService.rollbackPatch('task-unwritable'), /Rollback failed/);
  await chmod(dir, 0o755);
  assert.equal(await readFile(filePath, 'utf8'), 'export const n = 2;\n');
});
