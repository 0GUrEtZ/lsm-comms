export type SessionTaskPriority = 0 | 1 | 2;

interface QueuedTask {
  priority: SessionTaskPriority;
  seq: number;
  coalesceKey?: string;
  run: () => Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/**
 * Per-session priority task queue:
 * - Priority 0: session lifecycle & floor control (with optional coalescing for floor bursts)
 * - Priority 1: direct wake-word commands (jumps ahead of ALL normal messages and heartbeats)
 * - Priority 2: passive normal utterances, batches, and heartbeat triggers
 */
export class SessionPriorityQueue {
  private readonly queues = new Map<string, QueuedTask[]>();
  private readonly running = new Set<string>();
  private seqCounter = 0;

  public enqueue(
    sessionId: string,
    priority: SessionTaskPriority,
    run: () => Promise<void>,
    opts?: { coalesceKey?: string; maxPendingForPriority?: number },
  ): Promise<void> {
    let list = this.queues.get(sessionId);
    if (!list) {
      list = [];
      this.queues.set(sessionId, list);
    }

    if (opts?.coalesceKey) {
      const idx = list.findIndex((item) => item.coalesceKey === opts.coalesceKey);
      if (idx >= 0) {
        const existing = list[idx]!;
        existing.run = run;
        if (priority < existing.priority) {
          existing.priority = priority;
          this.sortQueue(list);
        }
        return new Promise<void>((resolve, reject) => {
          const prevResolve = existing.resolve;
          const prevReject = existing.reject;
          existing.resolve = () => {
            prevResolve();
            resolve();
          };
          existing.reject = (err) => {
            prevReject(err);
            reject(err);
          };
        });
      }
    }

    if (opts?.maxPendingForPriority && opts.maxPendingForPriority > 0) {
      const samePriorityIndices: number[] = [];
      for (let i = 0; i < list.length; i++) {
        if (list[i]!.priority === priority) {
          samePriorityIndices.push(i);
        }
      }
      while (samePriorityIndices.length >= opts.maxPendingForPriority) {
        const dropIdx = samePriorityIndices.shift()!;
        const [dropped] = list.splice(dropIdx, 1);
        dropped?.resolve();
        for (let j = 0; j < samePriorityIndices.length; j++) {
          samePriorityIndices[j] = samePriorityIndices[j]! - 1;
        }
      }
    }

    return new Promise<void>((resolve, reject) => {
      list!.push({
        priority,
        seq: ++this.seqCounter,
        coalesceKey: opts?.coalesceKey,
        run,
        resolve,
        reject,
      });
      this.sortQueue(list!);
      if (!this.running.has(sessionId)) {
        void this.drain(sessionId);
      }
    });
  }

  public async waitIdleAll(): Promise<void> {
    while (this.running.size > 0 || this.queues.size > 0) {
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  public getPendingCount(sessionId: string): number {
    return this.queues.get(sessionId)?.length ?? 0;
  }

  private sortQueue(list: QueuedTask[]): void {
    list.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
  }

  private async drain(sessionId: string): Promise<void> {
    if (this.running.has(sessionId)) return;
    this.running.add(sessionId);
    try {
      while (true) {
        const list = this.queues.get(sessionId);
        if (!list || list.length === 0) {
          this.queues.delete(sessionId);
          break;
        }
        const next = list.shift()!;
        try {
          await next.run();
          next.resolve();
        } catch (err) {
          next.reject(err);
        }
      }
    } finally {
      this.running.delete(sessionId);
      const remaining = this.queues.get(sessionId);
      if (remaining && remaining.length > 0) {
        void this.drain(sessionId);
      }
    }
  }
}
