/**
 * Isolated Patch Application Service (Phase F)
 * Performs atomic writes, validates original content hashes, and provides
 * instant rollback protection.
 */

import { writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolveSafePath } from './workspace-tools.mjs';
import { sha256, validateProposalIntegrity } from './proposal.mjs';

const PROTECTED_PATCH_FILES = new Set(['package.json', 'package-lock.json']);

export class PatchService {
  constructor(workspaceRoot) {
    this._rootResolver = typeof workspaceRoot === 'function' ? workspaceRoot : () => workspaceRoot;
    this.appliedPatches = new Map(); // taskId -> { proposal, originalContent, appliedAt }
  }

  get workspaceRoot() {
    return this._rootResolver();
  }

  async applyApprovedPatch({ proposal, approvalEvent }) {
    if (!proposal || !approvalEvent) {
      throw new Error('Patch application requires both a valid proposal and an approvalEvent');
    }

    // 1. Verify approval event binding
    if (approvalEvent.proposalHash !== proposal.proposalHash) {
      throw new Error('Approval token does not match the proposal signature hash');
    }
    if (approvalEvent.confirmation !== 'APPLY') {
      throw new Error("Human confirmation 'APPLY' is strictly required to authorize patch application");
    }

    // 2. Reject protected files
    const baseName = proposal.filePath.split('/').at(-1).toLowerCase();
    if (PROTECTED_PATCH_FILES.has(baseName)) {
      throw new Error(`Protected file '${proposal.filePath}' cannot be modified by the agent`);
    }

    // 3. Re-resolve and revalidate workspace boundary
    const { canonical } = await resolveSafePath(this.workspaceRoot, proposal.filePath);

    // 4. Stale file detection: Read current disk content and verify hash
    let currentDiskContent = '';
    if (existsSync(canonical)) {
      currentDiskContent = await readFile(canonical, 'utf8');
    } else if (proposal.operationType === 'modify') {
      throw new Error(`Cannot modify file: '${proposal.filePath}' does not exist on disk`);
    }

    // Validate integrity (ensures file hasn't been modified since proposal was generated)
    validateProposalIntegrity(proposal, currentDiskContent);

    // 5. Create in-memory snapshot for safe rollback
    const rollbackSnapshot = {
      proposalId: proposal.proposalId,
      filePath: proposal.filePath,
      canonicalPath: canonical,
      originalContent: currentDiskContent,
      originalContentHash: proposal.originalContentHash,
      appliedAt: new Date().toISOString(),
    };

    // 6. Execute modification
    try {
      if (proposal.operationType === 'delete') {
        await rm(canonical);
      } else {
        await writeFile(canonical, proposal.proposedContent, 'utf8');
      }
      this.appliedPatches.set(proposal.taskId, rollbackSnapshot);
      return {
        success: true,
        taskId: proposal.taskId,
        filePath: proposal.filePath,
        appliedAt: rollbackSnapshot.appliedAt,
      };
    } catch (writeErr) {
      // Revert if partial failure occurs
      if (currentDiskContent && existsSync(canonical)) {
        try { await writeFile(canonical, currentDiskContent, 'utf8'); } catch {}
      }
      throw new Error(`Patch write failed: ${writeErr.message}`);
    }
  }

  async rollbackPatch(taskId) {
    const snapshot = this.appliedPatches.get(taskId);
    if (!snapshot) {
      throw new Error(`No applied patch found for taskId: '${taskId}' to roll back`);
    }

    const { canonicalPath, originalContent, filePath } = snapshot;
    try {
      if (originalContent) {
        await writeFile(canonicalPath, originalContent, 'utf8');
      } else {
        await rm(canonicalPath, { force: true });
      }
      this.appliedPatches.delete(taskId);
      return {
        rolledBack: true,
        taskId,
        filePath,
        restoredAt: new Date().toISOString(),
      };
    } catch (err) {
      throw new Error(`Rollback failed for '${filePath}': ${err.message}`);
    }
  }

  getRollbackSnapshot(taskId) {
    return this.appliedPatches.get(taskId) || null;
  }
}
