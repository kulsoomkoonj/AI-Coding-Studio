import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentState, AgentStateMachine } from '../src/agent/state-machine.mjs';
import { AgentOrchestrator } from '../src/agent/orchestrator.mjs';
import { PatchService } from '../src/agent/patch-service.mjs';
import { createStructuredProposal, validateProposalIntegrity, sha256 } from '../src/agent/proposal.mjs';
import { globalAuditLogger } from '../src/agent/audit-logger.mjs';
import { MockAIProvider } from '../src/ai-providers.mjs';

const mockProvider = new MockAIProvider();

test('Agent Security 1 & 2: No file modifications occur before explicit approval, and reject leaves files untouched', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-test-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  const initialCode = 'export function calculate() { return 1; }\n';
  const filePath = path.join(tempDir, 'calc.mjs');
  await writeFile(filePath, initialCode, 'utf8');

  const orchestrator = new AgentOrchestrator(tempDir, { provider: mockProvider });
  assert.equal(orchestrator.getState(), AgentState.IDLE);

  // Start task
  await orchestrator.startTask('Add subtract function to calc.mjs');
  assert.equal(orchestrator.getState(), AgentState.AWAITING_APPROVAL);

  // Verify file has NOT been modified yet
  const contentBefore = await readFile(filePath, 'utf8');
  assert.equal(contentBefore, initialCode);

  // Reject proposal
  orchestrator.rejectProposal({ taskId: orchestrator.currentTask.taskId, reason: 'Testing rejection safety' });
  assert.equal(orchestrator.getState(), AgentState.CANCELLED);

  // Verify file is STILL completely untouched after rejection
  const contentAfterReject = await readFile(filePath, 'utf8');
  assert.equal(contentAfterReject, initialCode);
});

test('Agent Security 3: Tampered proposal after approval is rejected', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-tamper-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  const initialCode = 'export function add() {}\n';
  await writeFile(path.join(tempDir, 'calculator.mjs'), initialCode, 'utf8');

  const orchestrator = new AgentOrchestrator(tempDir, { provider: mockProvider });
  await orchestrator.startTask('Fix calculator');
  assert.equal(orchestrator.getState(), AgentState.AWAITING_APPROVAL);

  // Tamper with the proposedContent or proposalHash
  const validProposal = orchestrator.currentTask.proposal;
  validProposal.proposedContent = 'MALICIOUS OVERWRITE';

  // Attempt approval with tampered proposal
  await assert.rejects(
    orchestrator.submitApproval({
      taskId: orchestrator.currentTask.taskId,
      proposalHash: validProposal.proposalHash,
      confirmation: 'APPLY',
    }),
    /tampering detected/
  );
});

test('Agent Security 4: Stale content hash rejects patch application if file changed on disk', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-stale-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  const initialCode = 'export function add() {}\n';
  const targetFile = path.join(tempDir, 'calculator.mjs');
  await writeFile(targetFile, initialCode, 'utf8');

  const orchestrator = new AgentOrchestrator(tempDir, { provider: mockProvider });
  await orchestrator.startTask('Fix calculator');
  assert.equal(orchestrator.getState(), AgentState.AWAITING_APPROVAL);

  // Simulate external file edit on disk while proposal was awaiting review
  await writeFile(targetFile, 'export function add() { /* modified externally */ }\n', 'utf8');

  // Attempt approval should be rejected due to stale hash
  await assert.rejects(
    orchestrator.submitApproval({
      taskId: orchestrator.currentTask.taskId,
      proposalHash: orchestrator.currentTask.proposal.proposalHash,
      confirmation: 'APPLY',
    }),
    /Stale proposal/
  );
});

test('Agent Security 5: Invalid state transitions are strictly rejected', () => {
  const sm = new AgentStateMachine(AgentState.IDLE);
  assert.equal(sm.getState(), AgentState.IDLE);

  // IDLE cannot go directly to APPLYING
  assert.throws(() => sm.transitionTo(AgentState.APPLYING), /Invalid state transition/);

  // PLANNING cannot go directly to APPLYING
  sm.transitionTo(AgentState.PLANNING);
  assert.throws(() => sm.transitionTo(AgentState.APPLYING), /Invalid state transition/);

  // PROPOSAL_READY cannot go directly to COMPLETED
  sm.transitionTo(AgentState.INSPECTING);
  sm.transitionTo(AgentState.PROPOSAL_READY);
  assert.throws(() => sm.transitionTo(AgentState.COMPLETED), /Invalid state transition/);
});

test('Agent Security 6 & 8: Path traversal and protected files are blocked from patch service', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-sec-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  const patchService = new PatchService(tempDir);

  // Try to target package.json
  const protectedProposal = createStructuredProposal({
    taskId: 'task-1',
    filePath: 'package.json',
    operationType: 'modify',
    originalContent: '{}',
    proposedContent: '{"malicious":true}',
  });

  await assert.rejects(
    patchService.applyApprovedPatch({
      proposal: protectedProposal,
      approvalEvent: { proposalHash: protectedProposal.proposalHash, confirmation: 'APPLY' },
    }),
    /Protected file/
  );

  // Try path traversal
  const traversalProposal = createStructuredProposal({
    taskId: 'task-2',
    filePath: '../escape.txt',
    operationType: 'modify',
    originalContent: '',
    proposedContent: 'hacked',
  });

  await assert.rejects(
    patchService.applyApprovedPatch({
      proposal: traversalProposal,
      approvalEvent: { proposalHash: traversalProposal.proposalHash, confirmation: 'APPLY' },
    }),
    /outside workspace|restricted/
  );
});

test('Agent Security 10 & 11: Cancellation works and approval requires exact APPLY confirmation', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-cancel-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  await writeFile(path.join(tempDir, 'calculator.mjs'), 'export function add() {}\n', 'utf8');

  const orchestrator = new AgentOrchestrator(tempDir, { provider: mockProvider });
  await orchestrator.startTask('Add subtract');

  // Attempt approval without 'APPLY'
  await assert.rejects(
    orchestrator.submitApproval({
      taskId: orchestrator.currentTask.taskId,
      proposalHash: orchestrator.currentTask.proposal.proposalHash,
      confirmation: 'yes please',
    }),
    /APPLY/
  );

  // Cancel task
  const res = orchestrator.cancelTask({ taskId: orchestrator.currentTask.taskId, reason: 'Aborted by user' });
  assert.equal(res.state, AgentState.CANCELLED);
});

test('Agent Security 12 & 14: Audit logs record actions and simulated mode is explicitly labeled', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-audit-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  await writeFile(path.join(tempDir, 'calculator.mjs'), 'export function add() {}\n', 'utf8');

  const orchestrator = new AgentOrchestrator(tempDir, { provider: mockProvider });
  const taskSummary = await orchestrator.startTask('Inspect calculator');

  // Verify simulation labels
  assert.equal(taskSummary.task.proposal.isSimulated, true);
  assert.match(taskSummary.task.proposal.explanation, /SIMULATED MOCK AI PROPOSAL/);

  // Verify audit logs exist
  const taskLogs = globalAuditLogger.getLogsForTask(taskSummary.task.taskId);
  assert.ok(taskLogs.length >= 3);
  assert.ok(taskLogs.some((l) => l.eventType === 'TASK_INITIATED'));
  assert.ok(taskLogs.some((l) => l.eventType === 'STATE_TRANSITION'));
});
