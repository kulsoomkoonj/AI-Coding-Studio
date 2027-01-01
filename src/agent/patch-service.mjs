/**
 * Isolated Patch Application Service (Phase F)
 * Performs atomic writes, validates original content hashes, and provides
 * instant rollback protection.
 */

import { writeFile, readFile, rm, rename, lstat, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { resolveSafePath } from './workspace-tools.mjs';
import { validateProposalIntegrity } from './proposal.mjs';

const PROTECTED_PATCH_FILES = new Set(['package.json', 'package-lock.json']);

function contained(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function validateRelativeString(relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\0') || path.isAbsolute(relative) || relative.includes(':')) {
    throw Object.assign(new Error('Invalid workspace path'), { status: 400 });
  }
  const segments = relative.replaceAll('\\', '/').split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) {
    throw Object.assign(new Error('Path refers to a restricted or hidden item'), { status: 403 });
  }
  return segments;
}

/**
 * Resolve a patch target that may not exist yet (create operations).
 * Existing files still go through resolveSafePath for symlink and boundary checks.
 */
async function resolvePatchTarget(workspaceRoot, relativePath) {
  try {
    const resolved = await resolveSafePath(workspaceRoot, relativePath);
    return { canonical: resolved.canonical, existedBefore: true };
  } catch (err) {
    if (!/not found/i.test(err.message)) throw err;
  }

  const canonicalRoot = await realpath(workspaceRoot);
  const segments = validateRelativeString(relativePath);
  const candidate = path.resolve(canonicalRoot, ...segments);
  if (!contained(canonicalRoot, candidate)) {
    throw Object.assign(new Error('Path is outside workspace'), { status: 403 });
  }

  const parentDir = path.dirname(candidate);
  if (!contained(canonicalRoot, parentDir)) {
    throw Object.assign(new Error('Parent is outside the workspace'), { status: 403 });
  }

  let parentInfo;
  try {
    parentInfo = await lstat(parentDir);
  } catch {
    throw new Error(`Cannot create file: parent directory for '${relativePath}' does not exist`);
  }
  if (parentInfo.isSymbolicLink()) {
    throw Object.assign(new Error('Symbolic links/junctions are not allowed'), { status: 403 });
  }
  const parentCanonical = await realpath(parentDir);
  if (!contained(canonicalRoot, parentCanonical)) {
    throw Object.assign(new Error('Parent is outside the workspace'), { status: 403 });
  }

  return { canonical: path.join(parentCanonical, path.basename(candidate)), existedBefore: false };
}

async function writeFileAtomic(targetPath, content) {
  const directory = path.dirname(targetPath);
  const tempPath = path.join(
    directory,
    `.${path.basename(targetPath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );

  try {
    await writeFile(tempPath, content, { encoding: 'utf8', flag: 'wx' });
    await rename(tempPath, targetPath);
  } catch (err) {
    try { await rm(tempPath, { force: true }); } catch {}
    throw err;
  }
}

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
    const { canonical, existedBefore } = await resolvePatchTarget(this.workspaceRoot, proposal.filePath);

    // 4. Stale file detection: Read current disk content and verify hash
    let currentDiskContent = '';
    if (existedBefore) {
      currentDiskContent = await readFile(canonical, 'utf8');
    } else if (proposal.operationType === 'modify') {
      throw new Error(`Cannot modify file: '${proposal.filePath}' does not exist on disk`);
    } else if (proposal.operationType === 'delete') {
      throw new Error(`Cannot delete file: '${proposal.filePath}' does not exist on disk`);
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
      existedBefore,
      appliedAt: new Date().toISOString(),
    };

    // 6. Execute modification
    try {
      if (proposal.operationType === 'delete') {
        await rm(canonical);
      } else {
        await writeFileAtomic(canonical, proposal.proposedContent);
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
      try {
        if (existedBefore) {
          await writeFileAtomic(canonical, currentDiskContent);
        } else if (existsSync(canonical)) {
          await rm(canonical, { force: true });
        }
      } catch {}
      throw new Error(`Patch write failed: ${writeErr.message}`);
    }
  }

  async rollbackPatch(taskId) {
    const snapshot = this.appliedPatches.get(taskId);
    if (!snapshot) {
      throw new Error(`No applied patch found for taskId: '${taskId}' to roll back`);
    }

    const { canonicalPath, originalContent, filePath, existedBefore } = snapshot;
    try {
      if (existedBefore) {
        await writeFileAtomic(canonicalPath, originalContent ?? '');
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
