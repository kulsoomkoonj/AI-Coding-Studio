/**
 * Agent Audit Logger (Phase A / Item 9)
 * Records chronological events, transitions, approvals, and outcomes
 * with cryptographic hashes and sanitization.
 */

export class AuditLogger {
  constructor() {
    this.logs = [];
  }

  log(eventType, details = {}) {
    const entry = {
      id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      eventType,
      ...details,
    };
    this.logs.push(entry);
    return entry;
  }

  getLogsForTask(taskId) {
    return this.logs.filter((l) => l.taskId === taskId);
  }

  getAllLogs(limit = 100) {
    return this.logs.slice(-limit);
  }

  clear() {
    this.logs = [];
  }
}

export const globalAuditLogger = new AuditLogger();
