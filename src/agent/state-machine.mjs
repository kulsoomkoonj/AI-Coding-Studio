/**
 * Agent State Machine (Phase B)
 * Enforces explicit lifecycle states and strictly validates transitions.
 */

export const AgentState = Object.freeze({
  IDLE: 'IDLE',
  PLANNING: 'PLANNING',
  INSPECTING: 'INSPECTING',
  PROPOSAL_READY: 'PROPOSAL_READY',
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  APPLYING: 'APPLYING',
  VERIFYING: 'VERIFYING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});

// Explicit valid transition graph
const VALID_TRANSITIONS = {
  [AgentState.IDLE]: new Set([AgentState.PLANNING]),
  [AgentState.PLANNING]: new Set([AgentState.INSPECTING, AgentState.FAILED, AgentState.CANCELLED]),
  [AgentState.INSPECTING]: new Set([AgentState.PROPOSAL_READY, AgentState.FAILED, AgentState.CANCELLED]),
  [AgentState.PROPOSAL_READY]: new Set([AgentState.AWAITING_APPROVAL, AgentState.FAILED, AgentState.CANCELLED]),
  [AgentState.AWAITING_APPROVAL]: new Set([AgentState.APPLYING, AgentState.CANCELLED, AgentState.FAILED]),
  [AgentState.APPLYING]: new Set([AgentState.VERIFYING, AgentState.FAILED]),
  [AgentState.VERIFYING]: new Set([AgentState.COMPLETED, AgentState.FAILED]),
  [AgentState.COMPLETED]: new Set([AgentState.IDLE, AgentState.PLANNING]),
  [AgentState.FAILED]: new Set([AgentState.IDLE, AgentState.PLANNING]),
  [AgentState.CANCELLED]: new Set([AgentState.IDLE, AgentState.PLANNING]),
};

export class AgentStateMachine {
  constructor(initialState = AgentState.IDLE, listener = null) {
    this.currentState = initialState;
    this.history = [{ state: initialState, timestamp: new Date().toISOString() }];
    this.listener = listener;
  }

  getState() {
    return this.currentState;
  }

  canTransitionTo(nextState) {
    const allowed = VALID_TRANSITIONS[this.currentState];
    return allowed ? allowed.has(nextState) : false;
  }

  transitionTo(nextState, context = {}) {
    if (!this.canTransitionTo(nextState)) {
      throw new Error(`Invalid state transition: Cannot move from ${this.currentState} to ${nextState}`);
    }

    const previousState = this.currentState;
    this.currentState = nextState;
    const entry = {
      from: previousState,
      to: nextState,
      timestamp: new Date().toISOString(),
      ...context,
    };
    this.history.push(entry);

    if (typeof this.listener === 'function') {
      try {
        this.listener(entry);
      } catch {}
    }

    return entry;
  }

  reset() {
    this.currentState = AgentState.IDLE;
    this.history.push({ state: AgentState.IDLE, timestamp: new Date().toISOString(), reason: 'reset' });
  }

  getHistory() {
    return [...this.history];
  }
}
