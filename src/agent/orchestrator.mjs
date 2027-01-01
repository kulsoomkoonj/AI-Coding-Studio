/**
 * Agent Orchestrator (Phase A / Item 1)
 * Coordinates task planning, bounded inspection, structured proposals,
 * approval gating, isolated patch application, and verification.
 */

import { AgentState, AgentStateMachine } from './state-machine.mjs';
import { readWorkspaceFileSafe, listWorkspaceTree, searchWorkspaceText, listWorkspaceTreeRecursive } from './workspace-tools.mjs';
import { createStructuredProposal, validateProposalIntegrity } from './proposal.mjs';
import { PatchService } from './patch-service.mjs';
import { VerificationEngine } from './verification-engine.mjs';
import { globalAuditLogger } from './audit-logger.mjs';
import { getProvider } from '../ai-providers.mjs';
import { readProjectInstructions } from '../project-instructions.mjs';

export class AgentOrchestrator {
  constructor(workspaceRoot, { provider = null } = {}) {
    // workspaceRoot may be a string (fixed) or a function returning the current
    // active root, so the agent follows the user's selected project.
    this._rootResolver = typeof workspaceRoot === 'function' ? workspaceRoot : () => workspaceRoot;
    this.provider = provider;
    this.stateMachine = new AgentStateMachine(AgentState.IDLE, (event) => {
      globalAuditLogger.log('STATE_TRANSITION', { taskId: this.currentTask?.taskId, ...event });
    });
    this.patchService = new PatchService(this._rootResolver);
    this.verificationEngine = new VerificationEngine(this._rootResolver);
    this.currentTask = null;
  }

  get workspaceRoot() {
    return this._rootResolver();
  }

  getState() {
    return this.stateMachine.getState();
  }

  // Abandon any in-flight task (used when the user switches workspace).
  cancelActiveTask() {
    if (this.currentTask && this.stateMachine.canTransitionTo(AgentState.CANCELLED)) {
      try { this.stateMachine.transitionTo(AgentState.CANCELLED, { taskId: this.currentTask.taskId, reason: 'Workspace changed' }); } catch {}
    }
    this.stateMachine.reset?.();
    this.currentTask = null;
  }

  async startTask(taskDescription) {
    if (!taskDescription || typeof taskDescription !== 'string' || !taskDescription.trim()) {
      throw new Error('A non-empty task description is required to start the agent');
    }

    // Must be in an idle or terminal state to start a new task
    const state = this.getState();
    if (![AgentState.IDLE, AgentState.COMPLETED, AgentState.FAILED, AgentState.CANCELLED].includes(state)) {
      throw new Error(`Cannot start a new task while current task is in '${state}' state. Cancel or complete it first.`);
    }

    const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.currentTask = {
      taskId,
      description: taskDescription.trim(),
      plan: [],
      inspectedFiles: [],
      proposal: null,
      approvalEvent: null,
      verificationResult: null,
      error: null,
      rollbackError: null,
      createdAt: new Date().toISOString(),
    };

    globalAuditLogger.log('TASK_INITIATED', { taskId, description: this.currentTask.description });

    try {
      // 1. PLANNING
      this.stateMachine.transitionTo(AgentState.PLANNING, { taskId });
      this.currentTask.plan = [
        '1. Inspect workspace file structure and identify relevant source modules',
        '2. Read and analyze target module code and verify current behavior',
        '3. Formulate structured change proposal with unified diff and risk assessment',
        '4. Await explicit human approval (typing APPLY required)',
        '5. Apply isolated patch atomically upon authorization',
        '6. Run verification tests to guarantee zero regressions',
      ];

      // 2. INSPECTING — find the most relevant file anywhere in the project.
      this.stateMachine.transitionTo(AgentState.INSPECTING, { taskId });
      const allFiles = await listWorkspaceTreeRecursive(this.workspaceRoot);
      this.currentTask.projectFiles = allFiles.map((f) => f.path);
      const inspected = [];

      const targetPath = await this.#selectTargetFile(taskDescription, allFiles);

      if (targetPath) {
        try {
          const fileData = await readWorkspaceFileSafe(this.workspaceRoot, targetPath);
          inspected.push(fileData);
          globalAuditLogger.log('FILE_INSPECTED', { taskId, filePath: targetPath, bytes: fileData.bytes });
        } catch (err) {
          globalAuditLogger.log('INSPECTION_WARNING', { taskId, targetPath, error: err.message });
        }
      } else {
        globalAuditLogger.log('INSPECTION_WARNING', { taskId, error: 'No candidate source file found in project' });
      }

      this.currentTask.inspectedFiles = inspected;

      // 3. PROPOSAL_READY
      this.stateMachine.transitionTo(AgentState.PROPOSAL_READY, { taskId });
      const provider = this.provider ?? getProvider();
      const rawProposal = await provider.generateProposal({
        taskDescription: this.currentTask.description,
        file: inspected[0] || null,
        inspectedFiles: inspected,
        projectFiles: this.currentTask.projectFiles,
        instructions: await readProjectInstructions(this.workspaceRoot).catch(() => ''),
      });

      const structured = createStructuredProposal({
        taskId,
        filePath: rawProposal.filePath,
        operationType: rawProposal.operationType,
        originalContent: rawProposal.originalContent,
        proposedContent: rawProposal.proposedContent,
        explanation: rawProposal.explanation,
        risks: rawProposal.risks,
        proposedVerification: rawProposal.proposedVerification,
        isSimulated: rawProposal.isSimulated ?? false,
      });

      this.currentTask.proposal = structured;
      globalAuditLogger.log('PROPOSAL_GENERATED', {
        taskId,
        proposalId: structured.proposalId,
        filePath: structured.filePath,
        proposalHash: structured.proposalHash,
      });

      // 4. AWAITING_APPROVAL
      this.stateMachine.transitionTo(AgentState.AWAITING_APPROVAL, { taskId });
      return this.getTaskSummary();
    } catch (err) {
      this.currentTask.error = err.message;
      if (this.stateMachine.canTransitionTo(AgentState.FAILED)) {
        this.stateMachine.transitionTo(AgentState.FAILED, { taskId, error: err.message });
      }
      globalAuditLogger.log('TASK_FAILED', { taskId, error: err.message });
      throw err;
    }
  }

  async submitApproval({ taskId, proposalHash, confirmation }) {
    if (this.getState() !== AgentState.AWAITING_APPROVAL) {
      throw new Error(`Cannot approve task: Current state is '${this.getState()}', expected 'AWAITING_APPROVAL'`);
    }
    if (!this.currentTask || this.currentTask.taskId !== taskId) {
      throw new Error(`Task ID mismatch: Expected '${this.currentTask?.taskId}', received '${taskId}'`);
    }
    if (this.currentTask.proposal.proposalHash !== proposalHash) {
      throw new Error('Approval token does not match the active proposal hash. Request a fresh proposal.');
    }
    if (confirmation !== 'APPLY') {
      throw new Error("Explicit confirmation 'APPLY' is required to authorize file changes");
    }

    const approvalEvent = {
      taskId,
      proposalId: this.currentTask.proposal.proposalId,
      proposalHash,
      confirmation,
      timestamp: new Date().toISOString(),
    };
    this.currentTask.approvalEvent = approvalEvent;
    globalAuditLogger.log('HUMAN_APPROVAL_GRANTED', approvalEvent);

    try {
      // 5. APPLYING
      this.stateMachine.transitionTo(AgentState.APPLYING, { taskId });
      await this.patchService.applyApprovedPatch({
        proposal: this.currentTask.proposal,
        approvalEvent,
      });
      globalAuditLogger.log('PATCH_APPLIED', { taskId, filePath: this.currentTask.proposal.filePath });

      // 6. VERIFYING
      this.stateMachine.transitionTo(AgentState.VERIFYING, { taskId });
      const verifyResult = await this.verificationEngine.verifyTask(taskId);
      this.currentTask.verificationResult = verifyResult;
      globalAuditLogger.log('VERIFICATION_COMPLETE', { taskId, passed: verifyResult.passed, exitCode: verifyResult.exitCode });

      // 7. COMPLETED or FAILED based on verification outcome
      if (verifyResult.passed) {
        this.stateMachine.transitionTo(AgentState.COMPLETED, { taskId });
        globalAuditLogger.log('TASK_COMPLETED', { taskId });
      } else {
        // Auto-rollback the failed patch to keep the workspace safe, then record
        // the failure so a human-approved retry can be generated with context.
        try {
          await this.patchService.rollbackPatch(taskId);
          this.currentTask.rollbackError = null;
          globalAuditLogger.log('PATCH_ROLLED_BACK', { taskId, reason: 'verification failed' });
        } catch (rollbackErr) {
          this.currentTask.rollbackError = rollbackErr.message;
          this.currentTask.error = `Automatic rollback failed after verification failure: ${rollbackErr.message}`;
          globalAuditLogger.log('PATCH_ROLLBACK_FAILED', {
            taskId,
            reason: 'verification failed',
            error: rollbackErr.message,
          });
        }
        this.currentTask.lastFailure = {
          stderr: (verifyResult.stderr || verifyResult.stdout || '').slice(0, 1500),
          exitCode: verifyResult.exitCode,
          attempt: (this.currentTask.attempt || 1),
        };
        this.currentTask.retryAvailable = (this.currentTask.attempt || 1) < 3;
        this.stateMachine.transitionTo(AgentState.FAILED, {
          taskId,
          reason: this.currentTask.rollbackError
            ? `Verification tests failed; automatic rollback failed: ${this.currentTask.rollbackError}`
            : 'Verification tests failed',
        });
        globalAuditLogger.log('TASK_FAILED_VERIFICATION', {
          taskId,
          exitCode: verifyResult.exitCode,
          rollbackError: this.currentTask.rollbackError,
        });
      }

      return this.getTaskSummary();
    } catch (err) {
      this.currentTask.error = err.message;
      if (this.stateMachine.canTransitionTo(AgentState.FAILED)) {
        this.stateMachine.transitionTo(AgentState.FAILED, { taskId, error: err.message });
      }
      globalAuditLogger.log('APPLY_ERROR', { taskId, error: err.message });
      throw err;
    }
  }

  // Human-approved retry: after a failed verification, generate a NEW proposal
  // informed by the failure output. Still requires an explicit APPLY to apply.
  async retryTask({ taskId }) {
    if (!this.currentTask || this.currentTask.taskId !== taskId) throw new Error('Task ID mismatch');
    if (this.getState() !== AgentState.FAILED) throw new Error(`Retry only allowed from FAILED state (current: ${this.getState()})`);
    const attempt = (this.currentTask.attempt || 1) + 1;
    if (attempt > 3) throw new Error('Maximum retry attempts reached');
    this.currentTask.attempt = attempt;

    const failure = this.currentTask.lastFailure;
    const augmentedTask = `${this.currentTask.description}\n\nThe previous attempt failed verification with this output; fix the root cause:\n${failure?.stderr ?? '(no output)'}`;

    this.stateMachine.transitionTo(AgentState.PLANNING, { taskId, attempt });
    this.stateMachine.transitionTo(AgentState.INSPECTING, { taskId });
    const allFiles = await listWorkspaceTreeRecursive(this.workspaceRoot);
    this.currentTask.projectFiles = allFiles.map((f) => f.path);
    const targetPath = await this.#selectTargetFile(this.currentTask.description, allFiles);
    const inspected = [];
    if (targetPath) {
      try { inspected.push(await readWorkspaceFileSafe(this.workspaceRoot, targetPath)); } catch {}
    }
    this.currentTask.inspectedFiles = inspected;

    this.stateMachine.transitionTo(AgentState.PROPOSAL_READY, { taskId });
    const provider = this.provider ?? getProvider();
    const raw = await provider.generateProposal({
      taskDescription: augmentedTask,
      file: inspected[0] || null,
      inspectedFiles: inspected,
      projectFiles: this.currentTask.projectFiles,
      instructions: await readProjectInstructions(this.workspaceRoot).catch(() => ''),
    });
    this.currentTask.proposal = createStructuredProposal({
      taskId,
      filePath: raw.filePath,
      operationType: raw.operationType,
      originalContent: raw.originalContent,
      proposedContent: raw.proposedContent,
      explanation: `[Retry ${attempt}/3] ${raw.explanation}`,
      risks: raw.risks,
      proposedVerification: raw.proposedVerification,
      isSimulated: raw.isSimulated ?? false,
    });
    this.currentTask.lastFailure = null;
    this.stateMachine.transitionTo(AgentState.AWAITING_APPROVAL, { taskId });
    globalAuditLogger.log('TASK_RETRY_PROPOSAL', { taskId, attempt });
    return this.getTaskSummary();
  }

  rejectProposal({ taskId, reason = 'Rejected by user' }) {
    const state = this.getState();
    if (![AgentState.AWAITING_APPROVAL, AgentState.PROPOSAL_READY].includes(state)) {
      throw new Error(`Cannot reject: Current state is '${state}'`);
    }
    if (!this.currentTask || this.currentTask.taskId !== taskId) {
      throw new Error(`Task ID mismatch`);
    }

    this.stateMachine.transitionTo(AgentState.CANCELLED, { taskId, reason });
    this.currentTask.error = `Proposal rejected: ${reason}`;
    globalAuditLogger.log('PROPOSAL_REJECTED', { taskId, reason });
    return this.getTaskSummary();
  }

  cancelTask({ taskId, reason = 'Cancelled by user' }) {
    if (!this.currentTask || this.currentTask.taskId !== taskId) {
      throw new Error('Task ID mismatch');
    }
    if (this.stateMachine.canTransitionTo(AgentState.CANCELLED)) {
      this.stateMachine.transitionTo(AgentState.CANCELLED, { taskId, reason });
      globalAuditLogger.log('TASK_CANCELLED', { taskId, reason });
    }
    return this.getTaskSummary();
  }

  async rollback(taskId) {
    if (!this.currentTask || this.currentTask.taskId !== taskId) {
      throw new Error('Task ID mismatch');
    }

    const res = await this.patchService.rollbackPatch(taskId);
    globalAuditLogger.log('PATCH_ROLLED_BACK', { taskId, filePath: res.filePath });
    
    // Re-verify after rollback
    const verifyResult = await this.verificationEngine.verifyTask(taskId);
    this.currentTask.verificationResult = verifyResult;
    this.stateMachine.reset();
    return { rolledBack: true, taskId, verifyResult };
  }

  // Pick the project file most relevant to the task. Scores by (a) explicit
  // filename mention, (b) filename token overlap with the task, and (c) a
  // bounded content keyword search. Falls back to the first source file.
  async #selectTargetFile(taskDescription, files) {
    const sourceFiles = files.filter((f) => f.type === 'file');
    if (!sourceFiles.length) return null;

    const desc = taskDescription.toLowerCase();
    const CODE_EXT = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'java', 'go', 'rb', 'rs', 'php', 'c', 'cpp', 'h', 'hpp', 'cs', 'swift', 'kt', 'scala', 'vue', 'svelte', 'css', 'scss', 'html', 'json', 'yml', 'yaml', 'md', 'sql', 'sh']);
    const tokens = desc.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);

    const scored = sourceFiles.map((f) => {
      const base = f.name.toLowerCase();
      const stem = base.replace(/\.[^.]+$/, '');
      const ext = base.split('.').at(-1);
      let score = 0;
      if (desc.includes(base)) score += 50;          // exact filename mentioned
      if (stem.length >= 3 && desc.includes(stem)) score += 25;
      for (const t of tokens) if (stem.includes(t) || t.includes(stem)) score += 6;
      if (CODE_EXT.has(ext)) score += 2;             // prefer real code files
      return { f, score };
    });

    scored.sort((a, b) => b.score - a.score);
    if (scored[0].score > 0) return scored[0].f.path;

    // No filename signal: try a content keyword search for the strongest token.
    const keyword = tokens.sort((a, b) => b.length - a.length)[0];
    if (keyword) {
      try {
        const res = await searchWorkspaceText(this.workspaceRoot, keyword, { maxResults: 5, maxFiles: 40 });
        if (res.matches.length) return res.matches[0].file;
      } catch {}
    }

    // Final fallback: first code file, else first file.
    const firstCode = scored.find(({ f }) => CODE_EXT.has(f.name.split('.').at(-1).toLowerCase()));
    return (firstCode ?? scored[0]).f.path;
  }

  getTaskSummary() {
    return {
      state: this.getState(),
      task: this.currentTask ? {
        taskId: this.currentTask.taskId,
        description: this.currentTask.description,
        plan: this.currentTask.plan,
        inspectedFiles: this.currentTask.inspectedFiles.map((f) => ({ path: f.path, bytes: f.bytes })),
        proposal: this.currentTask.proposal,
        approvalEvent: this.currentTask.approvalEvent,
        verificationResult: this.currentTask.verificationResult,
        error: this.currentTask.error,
        rollbackError: this.currentTask.rollbackError,
        createdAt: this.currentTask.createdAt,
        attempt: this.currentTask.attempt || 1,
        retryAvailable: Boolean(this.currentTask.retryAvailable),
      } : null,
      auditLogs: globalAuditLogger.getAllLogs(20),
    };
  }
}
