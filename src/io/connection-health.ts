export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

export type ConnectionHealthSnapshot = {
  status: ConnectionStatus;
  frames: number;
  states: number;
  rtt: number;
};

export class ConnectionHealth {
  private status: ConnectionStatus = 'disconnected';
  private frameTimes: number[] = [];
  private stateTimes: number[] = [];
  private nextIndex = 0;
  private readonly sentIndices = new Map<number, number>();
  private lastRtt = -1;
  private readonly pendingUpdates = new Map<string, unknown>();
  private readonly pendingRemovals = new Set<string>();

  setStatus(status: ConnectionStatus) {
    this.status = status;
    if (status !== 'connected') {
      this.frameTimes = [];
      this.stateTimes = [];
      this.sentIndices.clear();
      this.lastRtt = -1;
      this.pendingUpdates.clear();
      this.pendingRemovals.clear();
    }
  }

  queueState(updates?: Record<string, unknown>, removals?: string[]) {
    if (this.status !== 'connected') return;
    for (const [key, value] of Object.entries(updates ?? {})) {
      this.pendingUpdates.set(key, value);
      this.pendingRemovals.delete(key);
    }
    for (const key of removals ?? []) {
      this.pendingUpdates.delete(key);
      this.pendingRemovals.add(key);
    }
  }

  takeStateUpdate(indexKey: string, now: number): { updates: Record<string, unknown>; removals: string[] } | undefined {
    if (this.status !== 'connected' || (!this.pendingUpdates.size && !this.pendingRemovals.size)) return undefined;
    if (!this.pendingRemovals.has(indexKey)) {
      const index = this.nextIndex++;
      this.pendingUpdates.set(indexKey, index);
      this.sentIndices.set(index, now);
    }
    const state = { updates: Object.fromEntries(this.pendingUpdates), removals: [...this.pendingRemovals] };
    this.pendingUpdates.clear();
    this.pendingRemovals.clear();
    return state;
  }

  receiveStateIndex(index: unknown, now: number) {
    if (typeof index !== 'number') return;
    const sentAt = this.sentIndices.get(index);
    if (sentAt !== undefined) this.lastRtt = now - sentAt;
    for (const sentIndex of this.sentIndices.keys()) {
      if (sentIndex <= index) this.sentIndices.delete(sentIndex);
    }
  }

  record(frame: Record<string, unknown> | undefined, state: boolean, now: number) {
    if (this.status !== 'connected') return;
    this.prune(now);
    if (frame && Object.keys(frame).length > 0) this.frameTimes.push(now);
    if (state) this.stateTimes.push(now);
  }

  snapshot(now: number): ConnectionHealthSnapshot {
    this.prune(now);
    return {
      status: this.status,
      frames: this.frameTimes.length,
      states: this.stateTimes.length,
      rtt: Math.round(this.lastRtt),
    };
  }

  private prune(now: number) {
    while (this.frameTimes.length && now - this.frameTimes[0] >= 1000) this.frameTimes.shift();
    while (this.stateTimes.length && now - this.stateTimes[0] >= 1000) this.stateTimes.shift();
  }
}
