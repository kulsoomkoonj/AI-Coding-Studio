/**
 * Structured Change Proposals (Phase D)
 * Generates cryptographic hashes, unified diffs, and strictly validates proposals.
 */

import { createHash } from 'node:crypto';

export function sha256(content) {
  return createHash('sha256').update(content || '', 'utf8').digest('hex');
}

export function generateUnifiedDiff(filePath, originalContent = '', proposedContent = '') {
  const origLines = originalContent.split(/\r?\n/);
  const propLines = proposedContent.split(/\r?\n/);

  const diffHeader = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -1,${origLines.length} +1,${propLines.length} @@`,
  ];

  const diffBody = [];
  const maxLen = Math.max(origLines.length, propLines.length);

  // Line-by-line unified diff calculation
  for (let i = 0; i < maxLen; i++) {
    const orig = origLines[i];
    const prop = propLines[i];

    if (orig === prop) {
      if (orig !== undefined) diffBody.push(` ${orig}`);
    } else {
      if (orig !== undefined) diffBody.push(`-${orig}`);
      if (prop !== undefined) diffBody.push(`+${prop}`);
    }
  }

  return [...diffHeader, ...diffBody].join('\n');
}

export function createStructuredProposal({
  taskId,
  filePath,
  operationType = 'modify',
  originalContent = '',
  proposedContent = '',
  explanation = '',
  risks = 'Low risk: Changes strictly isolated to target file.',
  proposedVerification = 'Run workspace test suite (npm test)',
  isSimulated = false,
  ttlMinutes = 15,
}) {
  if (!taskId || !filePath) throw new Error('taskId and filePath are required to create a proposal');
  if (!['modify', 'create', 'delete'].includes(operationType)) {
    throw new Error(`Unsupported operationType: ${operationType}`);
  }

  const proposalId = `prop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const originalContentHash = sha256(originalContent);
  const unifiedDiff = generateUnifiedDiff(filePath, originalContent, proposedContent);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();

  // Canonical proposal signature payload
  const signaturePayload = JSON.stringify({
    taskId,
    proposalId,
    filePath,
    operationType,
    originalContentHash,
    proposedContent,
    explanation,
  });
  const proposalHash = sha256(signaturePayload);

  return {
    taskId,
    proposalId,
    filePath,
    operationType,
    originalContentHash,
    proposedContent,
    explanation,
    unifiedDiff,
    risks,
    proposedVerification,
    proposalHash,
    createdAt: now.toISOString(),
    expiresAt,
    isSimulated,
  };
}

export function validateProposalIntegrity(proposal, currentDiskContent = null) {
  if (!proposal || typeof proposal !== 'object') {
    throw new Error('Invalid proposal object');
  }

  // 1. Check expiration
  if (proposal.expiresAt && new Date() > new Date(proposal.expiresAt)) {
    throw new Error(`Proposal '${proposal.proposalId}' has expired. Request a fresh proposal.`);
  }

  // 2. Verify cryptographic proposal hash integrity
  const signaturePayload = JSON.stringify({
    taskId: proposal.taskId,
    proposalId: proposal.proposalId,
    filePath: proposal.filePath,
    operationType: proposal.operationType,
    originalContentHash: proposal.originalContentHash,
    proposedContent: proposal.proposedContent,
    explanation: proposal.explanation,
  });
  const expectedHash = sha256(signaturePayload);
  if (proposal.proposalHash !== expectedHash) {
    throw new Error('Proposal tampering detected: proposalHash does not match content signature');
  }

  // 3. Stale file detection: Verify against current file on disk if provided
  if (currentDiskContent !== null) {
    const currentHash = sha256(currentDiskContent);
    if (proposal.originalContentHash !== currentHash) {
      throw new Error(`Stale proposal: File '${proposal.filePath}' has changed on disk since the proposal was generated. Original hash: ${proposal.originalContentHash.slice(0, 8)}, Current disk hash: ${currentHash.slice(0, 8)}`);
    }
  }

  return true;
}
