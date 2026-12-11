import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type {
  AgentPoolEventDTO,
  AgentPoolMode,
  AgentPoolStatusDTO,
  AgentSessionRequestedWebhook,
  AgentWebhookPayload,
  AgentWorkerMeetingDTO,
  AgentWorkerStatusDTO,
  MeetingCatchUpResponseDTO,
  ScaleAgentPoolInput,
} from "@lsm/shared";
import { getPlushkinConfig, invalidatePlushkinConfigCache } from "./config-client.js";
import type { SupervisorToWorkerMsg, WorkerToSupervisorMsg } from "./worker.js";

interface ManagedWorker {
  workerId: string;
  child: ChildProcess;
  pid: number | null;
  status: AgentWorkerStatusDTO["status"];
  activeSessions: number;
  activePostProcessJobs: number;
  memoryRssMb: number;
  uptimeSec: number;
  totalHandledSessions: number;
  meetings: AgentWorkerMeetingDTO[];
  startedAt: number;
  lastBusyAt: number;
  readyResolve?: () => void;
  readyPromise: Promise<void>;
}

interface PoolPolicy {
  poolMode: AgentPoolMode;
  minWorkers: number;
  maxWorkers: number;
  desiredWorkers: number;
  maxSessionsPerWorker: number;
  scaleUpUtilizationPct: number;
  scaleDownIdleSec: number;
  maxConcurrentPostProcess: number;
}

export class PlushkinPoolSupervisor {
  private workers = new Map<string, ManagedWorker>();
  private sessionToWorker = new Map<string, string>();
  private meetingToWorker = new Map<string, string>();
  private meetingToLastSession = new Map<string, string>();
  private conversationToWorker = new Map<string, string>();
  private pendingAcks = new Map<
    string,
    {
      workerId: string;
      resolve: () => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private pendingCatchUps = new Map<
    string,
    {
      workerId: string;
      resolve: (res: MeetingCatchUpResponseDTO | null) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private events: AgentPoolEventDTO[] = [];
  private workerSeq = 0;
  private isShuttingDown = false;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileInFlight: Promise<void> | null = null;
  private reconcilePending = false;
  private reconcilePendingForce = false;
  private crashTimestamps: number[] = [];
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private manualDesiredOverride: number | null = null;
  private postProcessQueue: AgentWebhookPayload[] = [];

  private policy: PoolPolicy = {
    poolMode: "auto",
    minWorkers: 1,
    maxWorkers: 6,
    desiredWorkers: 1,
    maxSessionsPerWorker: 3,
    scaleUpUtilizationPct: 70,
    scaleDownIdleSec: 120,
    maxConcurrentPostProcess: 2,
  };

  public async start(): Promise<void> {
    await this.syncPolicyFromConfig(true);
    const initialCount =
      this.policy.poolMode === "manual"
        ? this.clampWorkerCount(this.policy.desiredWorkers)
        : this.policy.minWorkers;

    const spawns: Promise<ManagedWorker>[] = [];
    for (let i = 0; i < initialCount; i++) {
      spawns.push(this.spawnWorker());
    }
    await Promise.all(spawns);

    this.reconcileTimer = setInterval(() => {
      void this.reconcilePool();
    }, 5_000);
    this.reconcileTimer.unref?.();
  }

  public stop(): void {
    this.isShuttingDown = true;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    for (const [reqId, pending] of this.pendingAcks.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Pool supervisor shutting down"));
      this.pendingAcks.delete(reqId);
    }
    for (const [reqId, pending] of this.pendingCatchUps.entries()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
      this.pendingCatchUps.delete(reqId);
    }
    for (const w of this.workers.values()) {
      try {
        w.child.send({ type: "shutdown" } satisfies SupervisorToWorkerMsg);
      } catch {
        w.child.kill();
      }
    }
    this.workers.clear();
  }

  public async stopAndDrain(timeoutMs = 2_500): Promise<void> {
    const exitPromises = Array.from(this.workers.values()).map(
      (w) =>
        new Promise<void>((resolve) => {
          if (w.child.exitCode !== null || w.child.killed) {
            resolve();
            return;
          }
          w.child.once("exit", () => resolve());
        }),
    );
    this.stop();
    if (exitPromises.length === 0) return;
    await Promise.race([
      Promise.allSettled(exitPromises),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref?.();
      }),
    ]);
  }

  private setBounded<K, V>(map: Map<K, V>, key: K, val: V, maxSize = 500): void {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private clampWorkerCount(n: number): number {
    return Math.max(this.policy.minWorkers, Math.min(this.policy.maxWorkers, Math.floor(n)));
  }

  private recordEvent(
    action: AgentPoolEventDTO["action"],
    fromWorkers: number,
    toWorkers: number,
    reason: string,
  ): void {
    this.events.unshift({
      timestamp: new Date().toISOString(),
      action,
      fromWorkers,
      toWorkers,
      reason,
    });
    if (this.events.length > 40) {
      this.events.length = 40;
    }
  }

  public async syncPolicyFromConfig(forceRefresh = false): Promise<void> {
    const cfg = await getPlushkinConfig(forceRefresh);
    const minW = Math.max(1, Math.min(16, Number(cfg.poolMinWorkers || 1)));
    const maxW = Math.max(minW, Math.min(32, Number(cfg.poolMaxWorkers || 6)));
    const desiredW = Math.max(minW, Math.min(maxW, Number(cfg.poolDesiredWorkers || minW)));

    this.policy = {
      poolMode: cfg.poolMode === "manual" ? "manual" : "auto",
      minWorkers: minW,
      maxWorkers: maxW,
      desiredWorkers: this.manualDesiredOverride !== null
        ? Math.max(minW, Math.min(maxW, this.manualDesiredOverride))
        : desiredW,
      maxSessionsPerWorker: Math.max(1, Math.min(20, Number(cfg.poolMaxSessionsPerWorker || 3))),
      scaleUpUtilizationPct: Math.max(30, Math.min(100, Number(cfg.poolScaleUpUtilizationPct || 70))),
      scaleDownIdleSec: Math.max(15, Math.min(3600, Number(cfg.poolScaleDownIdleSec || 120))),
      maxConcurrentPostProcess: Math.max(1, Math.min(8, Number(cfg.poolMaxConcurrentPostProcess || 2))),
    };
  }

  private resolveWorkerEntry(): { scriptPath: string; execArgv: string[] } {
    const isTs = import.meta.filename.endsWith(".ts");
    const scriptPath = path.resolve(import.meta.dirname, isTs ? "worker.ts" : "worker.js");
    // Inherit tsx loader flags when running under tsx watch in dev; plain node in production
    const execArgv = isTs ? process.execArgv : [];
    return { scriptPath, execArgv };
  }

  private async spawnWorker(): Promise<ManagedWorker> {
    this.workerSeq++;
    const workerId = `plushkin-${this.workerSeq}`;
    const { scriptPath, execArgv } = this.resolveWorkerEntry();

    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      readyResolve = resolve;
    });

    const child = fork(scriptPath, [], {
      execArgv,
      env: {
        ...process.env,
        PLUSHKIN_WORKER_ID: workerId,
      },
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });

    const now = Date.now();
    const managed: ManagedWorker = {
      workerId,
      child,
      pid: child.pid ?? null,
      status: "starting",
      activeSessions: 0,
      activePostProcessJobs: 0,
      memoryRssMb: 0,
      uptimeSec: 0,
      totalHandledSessions: 0,
      meetings: [],
      startedAt: now,
      lastBusyAt: now,
      readyResolve,
      readyPromise,
    };

    this.workers.set(workerId, managed);

    child.on("message", (msg: WorkerToSupervisorMsg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ready") {
        managed.pid = msg.pid;
        managed.status = managed.activeSessions >= this.policy.maxSessionsPerWorker ? "busy" : "ready";
        managed.readyResolve?.();
        return;
      }
      if (msg.type === "session_ack") {
        const pending = this.pendingAcks.get(msg.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingAcks.delete(msg.reqId);
          if (msg.ok) pending.resolve();
          else pending.reject(new Error(msg.error || "Worker rejected session"));
        }
        return;
      }
      if (msg.type === "catch_up_res") {
        const pending = this.pendingCatchUps.get(msg.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCatchUps.delete(msg.reqId);
          pending.resolve(msg.ok && msg.data ? msg.data : null);
        }
        return;
      }
      if (msg.type === "stats") {
        managed.pid = msg.pid;
        managed.activeSessions = msg.activeSessions;
        managed.activePostProcessJobs = msg.activePostProcessJobs;
        managed.memoryRssMb = msg.memoryRssMb;
        managed.uptimeSec = msg.uptimeSec;
        managed.totalHandledSessions = msg.totalHandledSessions;
        managed.meetings = msg.meetings;
        if (msg.activeSessions > 0 || msg.activePostProcessJobs > 0) {
          managed.lastBusyAt = Date.now();
        }
        managed.status = msg.draining
          ? "draining"
          : msg.activeSessions >= this.policy.maxSessionsPerWorker
            ? "busy"
            : "ready";

        this.drainPostProcessQueue();
      }
    });

    child.on("exit", (code) => {
      const wasDraining = managed.status === "draining";
      this.workers.delete(workerId);

      // Immediately reject any pending session ACKs and catch-up requests waiting on this worker
      for (const [reqId, pending] of this.pendingAcks.entries()) {
        if (pending.workerId === workerId) {
          clearTimeout(pending.timer);
          this.pendingAcks.delete(reqId);
          pending.reject(new Error(`Worker ${workerId} exited (code=${code ?? "null"})`));
        }
      }
      for (const [reqId, pending] of this.pendingCatchUps.entries()) {
        if (pending.workerId === workerId) {
          clearTimeout(pending.timer);
          this.pendingCatchUps.delete(reqId);
          pending.resolve(null);
        }
      }

      // Clean sticky mappings for this worker
      for (const [sid, wid] of this.sessionToWorker.entries()) {
        if (wid === workerId) this.sessionToWorker.delete(sid);
      }
      for (const [mid, wid] of this.meetingToWorker.entries()) {
        if (wid === workerId) this.meetingToWorker.delete(mid);
      }
      for (const [cid, wid] of this.conversationToWorker.entries()) {
        if (wid === workerId) this.conversationToWorker.delete(cid);
      }

      if (!this.isShuttingDown && !wasDraining) {
        const now = Date.now();
        this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < 60_000);
        this.crashTimestamps.push(now);
        const crashCount = this.crashTimestamps.length;
        const baseDelay =
          crashCount >= 5 ? 10_000 : Math.min(8_000, 400 * 2 ** Math.max(0, crashCount - 1));
        const jitter = Math.floor(Math.random() * 400);
        const delayMs = baseDelay + jitter;

        const before = this.workers.size + 1;
        this.recordEvent(
          "worker_restart",
          before,
          this.workers.size,
          `Воркер ${workerId} завершился неожиданно (code=${code ?? "null"}), восстановление через ${Math.round(delayMs / 100) / 10}с (сбоев за мин: ${crashCount})`,
        );

        if (!this.restartTimer) {
          this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            void this.reconcilePool();
          }, delayMs);
          this.restartTimer.unref?.();
        }
      }
    });

    // Wait up to 6s for worker ready
    await Promise.race([
      managed.readyPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 6_000)),
    ]);

    return managed;
  }

  private getNonDrainingWorkers(): ManagedWorker[] {
    return Array.from(this.workers.values()).filter(
      (w) => w.status === "ready" || w.status === "busy" || w.status === "starting",
    );
  }

  private getTotalActivePostProcess(): number {
    let total = 0;
    for (const w of this.workers.values()) {
      total += w.activePostProcessJobs;
    }
    return total;
  }

  private drainPostProcessQueue(): void {
    while (
      this.postProcessQueue.length > 0 &&
      this.getTotalActivePostProcess() < this.policy.maxConcurrentPostProcess
    ) {
      const next = this.postProcessQueue.shift();
      if (!next) break;
      const target = this.pickLeastLoadedWorker();
      if (!target) {
        this.postProcessQueue.unshift(next);
        break;
      }
      const knownSessionId =
        "meetingId" in next && next.meetingId
          ? (this.meetingToLastSession.get(next.meetingId) ?? null)
          : null;
      target.activePostProcessJobs++;
      target.child.send({
        type: "webhook_event",
        payload: next,
        knownSessionId,
      } satisfies SupervisorToWorkerMsg);
    }
  }

  private pickLeastLoadedWorker(): ManagedWorker | null {
    const candidates = this.getNonDrainingWorkers().filter(
      (w) => w.status !== "draining" && w.child.connected,
    );
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (a.activeSessions !== b.activeSessions) return a.activeSessions - b.activeSessions;
      return a.activePostProcessJobs - b.activePostProcessJobs;
    });
    return candidates[0] ?? null;
  }

  public async dispatchSessionRequested(
    payload: AgentSessionRequestedWebhook,
  ): Promise<{ workerId: string; sessionId: string }> {
    await this.syncPolicyFromConfig(false);

    // Find least-loaded worker with available capacity
    let target = this.getNonDrainingWorkers()
      .filter((w) => w.child.connected && w.activeSessions < this.policy.maxSessionsPerWorker)
      .sort((a, b) => a.activeSessions - b.activeSessions)[0];

    // Dynamic scale-up if all workers are full (or none exist yet)
    if (!target) {
      const currentCount = this.getNonDrainingWorkers().length;
      if (currentCount < this.policy.maxWorkers) {
        this.recordEvent(
          "scale_up",
          currentCount,
          currentCount + 1,
          `Автомасштабирование: все воркеры заняты, поднимаем нового «Плюшкина» для встречи ${payload.meetingId.slice(0, 8)}`,
        );
        target = await this.spawnWorker();
      } else {
        // At maxWorkers: assign to least-loaded worker even if slightly over soft capacity
        target = this.pickLeastLoadedWorker() ?? (await this.spawnWorker());
      }
    }

    const reqId = randomBytes(6).toString("hex");
    target.activeSessions++;
    target.lastBusyAt = Date.now();
    if (target.activeSessions >= this.policy.maxSessionsPerWorker) {
      target.status = "busy";
    }

    this.sessionToWorker.set(payload.sessionId, target.workerId);
    this.meetingToWorker.set(payload.meetingId, target.workerId);
    this.setBounded(this.meetingToLastSession, payload.meetingId, payload.sessionId);
    this.setBounded(this.conversationToWorker, payload.conversationId, target.workerId);

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingAcks.delete(reqId);
          reject(new Error(`Timeout dispatching session to ${target!.workerId}`));
        }, 10_000);
        this.pendingAcks.set(reqId, { workerId: target!.workerId, resolve, reject, timer });
        try {
          target!.child.send({
            type: "session_requested",
            reqId,
            payload,
          } satisfies SupervisorToWorkerMsg);
        } catch (sendErr) {
          clearTimeout(timer);
          this.pendingAcks.delete(reqId);
          reject(sendErr instanceof Error ? sendErr : new Error(String(sendErr)));
        }
      });
    } catch (err) {
      target.activeSessions = Math.max(0, target.activeSessions - 1);
      if (target.status === "busy" && target.activeSessions < this.policy.maxSessionsPerWorker) {
        target.status = "ready";
      }
      if (this.sessionToWorker.get(payload.sessionId) === target.workerId) {
        this.sessionToWorker.delete(payload.sessionId);
      }
      if (this.meetingToWorker.get(payload.meetingId) === target.workerId) {
        this.meetingToWorker.delete(payload.meetingId);
      }
      throw err;
    }

    // Proactive pre-warming in auto mode if utilization crossed scaleUpUtilizationPct
    void this.reconcilePool();

    return { workerId: target.workerId, sessionId: payload.sessionId };
  }

  public dispatchEvent(payload: AgentWebhookPayload): void {
    if (payload.event === "recording.ready") {
      const knownSessionId = this.meetingToLastSession.get(payload.meetingId) ?? null;
      if (this.getTotalActivePostProcess() >= this.policy.maxConcurrentPostProcess) {
        if (this.postProcessQueue.length < 100) this.postProcessQueue.push(payload);
        return;
      }
      const stickyId = this.meetingToWorker.get(payload.meetingId);
      const stickyCandidate = stickyId ? this.workers.get(stickyId) : null;
      const validSticky =
        stickyCandidate && stickyCandidate.status !== "draining" && stickyCandidate.child.connected
          ? stickyCandidate
          : null;
      const target = validSticky ?? this.pickLeastLoadedWorker();
      if (target && target.child.connected) {
        target.activePostProcessJobs++;
        target.child.send({
          type: "webhook_event",
          payload,
          knownSessionId,
        } satisfies SupervisorToWorkerMsg);
      } else if (this.postProcessQueue.length < 100) {
        this.postProcessQueue.push(payload);
      }
      return;
    }

    if (payload.event === "chat.mention") {
      const stickyWid = this.conversationToWorker.get(payload.conversationId);
      const stickyWorker = stickyWid ? this.workers.get(stickyWid) : null;
      const target =
        stickyWorker && stickyWorker.status !== "draining" && stickyWorker.child.connected
          ? stickyWorker
          : this.pickLeastLoadedWorker();
      if (target && target.child.connected) {
        target.child.send({ type: "webhook_event", payload } satisfies SupervisorToWorkerMsg);
      }
      return;
    }

    if ("sessionId" in payload && payload.sessionId) {
      const workerId = this.sessionToWorker.get(payload.sessionId);
      const worker = workerId ? this.workers.get(workerId) : null;
      if (worker && worker.child.connected) {
        worker.child.send({ type: "webhook_event", payload } satisfies SupervisorToWorkerMsg);
        if (payload.event === "agent.session.terminated") {
          this.sessionToWorker.delete(payload.sessionId);
        }
        return;
      }
    }

    if ("meetingId" in payload && payload.meetingId) {
      const workerId = this.meetingToWorker.get(payload.meetingId);
      const worker = workerId ? this.workers.get(workerId) : null;
      if (worker && worker.child.connected) {
        worker.child.send({ type: "webhook_event", payload } satisfies SupervisorToWorkerMsg);
        if (payload.event === "call.ended") {
          this.meetingToWorker.delete(payload.meetingId);
        }
        return;
      }
    }

    // Fallback: route to least-loaded worker (e.g. call.ended after worker restart)
    const fallback = this.pickLeastLoadedWorker();
    if (fallback && fallback.child.connected) {
      fallback.child.send({ type: "webhook_event", payload } satisfies SupervisorToWorkerMsg);
    }
  }

  public async requestCatchUp(
    sessionId: string,
    params: { meetingId?: string; requesterName?: string; sinceMinutes?: number },
  ): Promise<MeetingCatchUpResponseDTO | null> {
    const workerId = this.sessionToWorker.get(sessionId);
    const worker = workerId ? this.workers.get(workerId) : null;
    if (!worker || !worker.child.connected) return null;

    const reqId = randomBytes(6).toString("hex");
    return await new Promise<MeetingCatchUpResponseDTO | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCatchUps.delete(reqId);
        resolve(null);
      }, 16_000);
      timer.unref?.();

      this.pendingCatchUps.set(reqId, {
        workerId: worker.workerId,
        resolve,
        timer,
      });

      try {
        worker.child.send({
          type: "catch_up",
          reqId,
          sessionId,
          meetingId: params.meetingId,
          requesterName: params.requesterName,
          sinceMinutes: params.sinceMinutes,
        } satisfies SupervisorToWorkerMsg);
      } catch {
        clearTimeout(timer);
        this.pendingCatchUps.delete(reqId);
        resolve(null);
      }
    });
  }

  public triggerHeartbeatNow(sessionId: string): boolean {
    const workerId = this.sessionToWorker.get(sessionId);
    const worker = workerId ? this.workers.get(workerId) : null;
    if (!worker || !worker.child.connected) return false;
    worker.child.send({ type: "heartbeat_now", sessionId } satisfies SupervisorToWorkerMsg);
    return true;
  }

  public async reconcilePool(forceConfigRefresh = false): Promise<void> {
    if (this.isShuttingDown) return;
    if (this.reconcileInFlight) {
      this.reconcilePending = true;
      if (forceConfigRefresh) this.reconcilePendingForce = true;
      return this.reconcileInFlight;
    }

    const run = (async () => {
      let force = forceConfigRefresh;
      do {
        this.reconcilePending = false;
        this.reconcilePendingForce = false;
        await this.reconcilePoolOnce(force);
        force = this.reconcilePendingForce;
      } while (this.reconcilePending && !this.isShuttingDown);
    })();

    this.reconcileInFlight = run;
    try {
      await run;
    } finally {
      if (this.reconcileInFlight === run) {
        this.reconcileInFlight = null;
      }
    }
  }

  private async reconcilePoolOnce(forceConfigRefresh = false): Promise<void> {
    if (this.isShuttingDown) return;
    if (forceConfigRefresh) {
      invalidatePlushkinConfigCache();
      for (const w of this.workers.values()) {
        if (w.child.connected) {
          w.child.send({ type: "reload_config" } satisfies SupervisorToWorkerMsg);
        }
      }
    }
    await this.syncPolicyFromConfig(forceConfigRefresh);

    const activeWorkers = this.getNonDrainingWorkers();
    const count = activeWorkers.length;

    // 1. Always maintain at least minWorkers
    if (count < this.policy.minWorkers) {
      const needed = this.policy.minWorkers - count;
      this.recordEvent(
        "scale_up",
        count,
        this.policy.minWorkers,
        `Поддержание минимума воркеров (minWorkers=${this.policy.minWorkers})`,
      );
      for (let i = 0; i < needed; i++) {
        await this.spawnWorker();
      }
      return;
    }

    // 2. Manual mode: reconcile to desiredWorkers
    if (this.policy.poolMode === "manual") {
      const desired = this.clampWorkerCount(this.policy.desiredWorkers);
      if (count < desired) {
        this.recordEvent("manual_scale", count, desired, `Ручное масштабирование до ${desired} воркеров`);
        for (let i = 0; i < desired - count; i++) {
          await this.spawnWorker();
        }
      } else if (count > desired) {
        const excess = count - desired;
        const drainCandidates = [...activeWorkers].sort(
          (a, b) => a.activeSessions - b.activeSessions,
        );
        let drained = 0;
        for (const w of drainCandidates) {
          if (drained >= excess) break;
          w.status = "draining";
          if (w.child.connected) {
            w.child.send({ type: "drain" } satisfies SupervisorToWorkerMsg);
          }
          drained++;
        }
        if (drained > 0) {
          this.recordEvent(
            "manual_scale",
            count,
            count - drained,
            `Ручное сжатие пула до ${desired} воркеров (активные встречи завершатся мягко)`,
          );
        }
      }
      return;
    }

    // 3. Auto mode: scale up on high utilization, scale down idle workers
    const totalSessions = activeWorkers.reduce((acc, w) => acc + w.activeSessions, 0);
    const totalCapacity = Math.max(1, count * this.policy.maxSessionsPerWorker);
    const utilizationPct = Math.round((totalSessions / totalCapacity) * 100);

    if (utilizationPct >= this.policy.scaleUpUtilizationPct && count < this.policy.maxWorkers) {
      this.recordEvent(
        "scale_up",
        count,
        count + 1,
        `Загрузка ${utilizationPct}% ≥ порога ${this.policy.scaleUpUtilizationPct}% (${totalSessions}/${totalCapacity} слотов)`,
      );
      await this.spawnWorker();
      return;
    }

    if (count > this.policy.minWorkers) {
      const now = Date.now();
      const idleWorker = activeWorkers.find(
        (w) =>
          w.activeSessions === 0 &&
          w.activePostProcessJobs === 0 &&
          now - w.lastBusyAt >= this.policy.scaleDownIdleSec * 1000,
      );
      if (idleWorker) {
        // Ensure remaining workers won't immediately exceed scaleUp threshold
        const remainingCap = Math.max(1, (count - 1) * this.policy.maxSessionsPerWorker);
        const projectedUtil = Math.round((totalSessions / remainingCap) * 100);
        if (projectedUtil < this.policy.scaleUpUtilizationPct) {
          idleWorker.status = "draining";
          if (idleWorker.child.connected) {
            idleWorker.child.send({ type: "drain" } satisfies SupervisorToWorkerMsg);
          }
          this.recordEvent(
            "scale_down",
            count,
            count - 1,
            `Воркер ${idleWorker.workerId} простаивал ≥ ${this.policy.scaleDownIdleSec} сек — освобождена RAM`,
          );
        }
      }
    }
  }

  public async handleScaleCommand(input: ScaleAgentPoolInput): Promise<AgentPoolStatusDTO> {
    await this.syncPolicyFromConfig(true);
    const active = this.getNonDrainingWorkers();
    const count = active.length;

    if (input.action === "drain_worker" && input.workerId) {
      const target = this.workers.get(input.workerId);
      if (target && target.status !== "draining") {
        target.status = "draining";
        if (target.child.connected) {
          target.child.send({ type: "drain" } satisfies SupervisorToWorkerMsg);
        }
        this.recordEvent(
          "drain",
          count,
          Math.max(0, count - 1),
          `Мягкий вывод воркера ${target.workerId} администратором`,
        );
      }
      return this.getStatus();
    }

    if (input.action === "scale_up") {
      if (count < this.policy.maxWorkers) {
        const nextTarget = count + 1;
        if (this.policy.poolMode === "manual") {
          this.manualDesiredOverride = nextTarget;
          this.policy.desiredWorkers = nextTarget;
        }
        this.recordEvent("manual_scale", count, nextTarget, "Администратор добавил +1 воркера «Плюшкин»");
        await this.spawnWorker();
      }
      return this.getStatus();
    }

    if (input.action === "scale_down") {
      if (count > this.policy.minWorkers) {
        const nextTarget = count - 1;
        if (this.policy.poolMode === "manual") {
          this.manualDesiredOverride = nextTarget;
          this.policy.desiredWorkers = nextTarget;
        }
        const candidate = [...active].sort((a, b) => a.activeSessions - b.activeSessions)[0];
        if (candidate) {
          candidate.status = "draining";
          if (candidate.child.connected) {
            candidate.child.send({ type: "drain" } satisfies SupervisorToWorkerMsg);
          }
          this.recordEvent(
            "manual_scale",
            count,
            nextTarget,
            `Администратор уменьшил пул (-1 воркер: ${candidate.workerId})`,
          );
        }
      }
      return this.getStatus();
    }

    if (input.action === "set_desired" && typeof input.desiredWorkers === "number") {
      const target = this.clampWorkerCount(input.desiredWorkers);
      this.manualDesiredOverride = target;
      this.policy.desiredWorkers = target;
      if (target > count) {
        this.recordEvent("manual_scale", count, target, `Задано целевое число воркеров: ${target}`);
        for (let i = 0; i < target - count; i++) {
          await this.spawnWorker();
        }
      } else if (target < count) {
        const candidates = [...active].sort((a, b) => a.activeSessions - b.activeSessions);
        for (let i = 0; i < count - target; i++) {
          const w = candidates[i];
          if (w) {
            w.status = "draining";
            if (w.child.connected) {
              w.child.send({ type: "drain" } satisfies SupervisorToWorkerMsg);
            }
          }
        }
        this.recordEvent("manual_scale", count, target, `Задано целевое число воркеров: ${target}`);
      }
    }

    return this.getStatus();
  }

  public clearManualOverride(): void {
    this.manualDesiredOverride = null;
  }

  public getAllSessionsSnapshot(): Array<AgentWorkerMeetingDTO & { workerId: string }> {
    const out: Array<AgentWorkerMeetingDTO & { workerId: string }> = [];
    for (const w of this.workers.values()) {
      for (const m of w.meetings) {
        out.push({ ...m, workerId: w.workerId });
      }
    }
    return out;
  }

  public getStatus(): AgentPoolStatusDTO {
    const now = Date.now();
    const workersList: AgentWorkerStatusDTO[] = Array.from(this.workers.values()).map((w) => ({
      workerId: w.workerId,
      pid: w.pid,
      status: w.status,
      activeSessions: w.activeSessions,
      maxSessions: this.policy.maxSessionsPerWorker,
      memoryRssMb: w.memoryRssMb,
      uptimeSec: w.uptimeSec,
      idleSec:
        w.activeSessions > 0 || w.activePostProcessJobs > 0
          ? 0
          : Math.max(0, Math.floor((now - w.lastBusyAt) / 1000)),
      totalHandledSessions: w.totalHandledSessions,
      meetings: w.meetings,
      startedAt: new Date(w.startedAt).toISOString(),
    }));

    const nonDraining = workersList.filter((w) => w.status !== "draining");
    const totalActiveSessions = workersList.reduce((acc, w) => acc + w.activeSessions, 0);
    const totalCapacity = Math.max(1, nonDraining.length * this.policy.maxSessionsPerWorker);
    const supervisorRssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const totalMemoryRssMb =
      supervisorRssMb + workersList.reduce((acc, w) => acc + w.memoryRssMb, 0);

    return {
      available: true,
      service: "lsm-plushkin-pool-supervisor",
      poolMode: this.policy.poolMode,
      minWorkers: this.policy.minWorkers,
      maxWorkers: this.policy.maxWorkers,
      desiredWorkers: this.policy.desiredWorkers,
      maxSessionsPerWorker: this.policy.maxSessionsPerWorker,
      scaleUpUtilizationPct: this.policy.scaleUpUtilizationPct,
      scaleDownIdleSec: this.policy.scaleDownIdleSec,
      maxConcurrentPostProcess: this.policy.maxConcurrentPostProcess,
      activeWorkers: nonDraining.length,
      totalActiveSessions,
      totalCapacity,
      utilizationPct: Math.min(100, Math.round((totalActiveSessions / totalCapacity) * 100)),
      totalMemoryRssMb,
      activePostProcessJobs: this.getTotalActivePostProcess(),
      workers: workersList,
      recentEvents: this.events.slice(0, 20),
    };
  }
}
