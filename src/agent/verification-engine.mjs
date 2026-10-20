/**
 * Post-Patch Verification Engine (Phase G)
 * Executes allowlisted workspace tests to verify that applied patches
 * truly resolve the issue without regressions.
 */

import { executeWorkspaceScript } from '../gui-server.mjs';

export class VerificationEngine {
  constructor(workspaceRoot) {
    this._rootResolver = typeof workspaceRoot === 'function' ? workspaceRoot : () => workspaceRoot;
  }

  get workspaceRoot() {
    return this._rootResolver();
  }

  async verifyTask(taskId, { scriptName = 'test' } = {}) {
    const startTime = Date.now();
    try {
      const result = await executeWorkspaceScript(this.workspaceRoot, scriptName);
      const passed = result.exitCode === 0;

      return {
        taskId,
        verified: true,
        passed,
        script: scriptName,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        summary: passed
          ? `All tests passed cleanly in ${result.durationMs}ms.`
          : `Verification failed with exit code ${result.exitCode}. Rollback is recommended.`,
      };
    } catch (err) {
      return {
        taskId,
        verified: false,
        passed: false,
        script: scriptName,
        exitCode: 1,
        durationMs: Date.now() - startTime,
        stdout: '',
        stderr: err.message,
        summary: `Verification execution failed to start: ${err.message}`,
      };
    }
  }
}
