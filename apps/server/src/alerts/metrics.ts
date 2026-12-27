import type { Options } from "./model.js";
import type { Transaction } from "./store.js";

// Process counters are separate from durable gauges. Never label metrics with
// caller-controlled fields, incident IDs, addresses or channel configuration.
export class AlertMetrics {
  private startedAt = Date.now();
  lastScanAt: string | null = null;
  lastPollAt: string | null = null;
  taskFailures = 0;
  accepted = 0;
  replayed = 0;
  rejected = 0;
  deduplicated = 0;
  limited = 0;
  storageErrors = 0;
  decisions = 0;
  expired = 0;
  acknowledged = 0;
  silenced = 0;
  retries = 0;
  dead = 0;
  ingest = new Durations();
  delivery = new Durations();

  committed(tx: Transaction) {
    this.decisions += tx.changes.length;
    for (const { change } of tx.changes) {
      if (change === "expired") this.expired++;
      if (change === "acknowledged") this.acknowledged++;
      if (change === "silenced") this.silenced++;
    }
    this.retries += tx.retries;
    this.dead += tx.dead;
  }

  async read(tx: Transaction, options: Options, redisDegraded: boolean, metrics: boolean, now: number) {
    const queue = await tx.queueStats();
    const { active, pending, dead, oldestPendingAt } = queue;
    const oldestPendingSeconds = oldestPendingAt ? Math.max(0, Math.floor((now - Date.parse(oldestPendingAt)) / 1000)) : 0;
    const elapsed = now - (this.lastPollAt ? Date.parse(this.lastPollAt) : this.startedAt);
    if (metrics) return {
      guanlan_alert_ingest_total: this.accepted,
      guanlan_alert_ingest_rejected_total: this.rejected,
      guanlan_alert_ingest_duration_ms: this.ingest.snapshot(),
      guanlan_alert_idempotent_replay_total: this.replayed,
      guanlan_alert_deduplicated_total: this.deduplicated,
      guanlan_alert_active: active,
      guanlan_alert_expired_total: this.expired,
      guanlan_alert_acknowledged_total: this.acknowledged,
      guanlan_alert_silenced_total: this.silenced,
      guanlan_notification_decisions_total: this.decisions,
      guanlan_notification_outbox_pending: pending,
      guanlan_notification_outbox_oldest_seconds: oldestPendingSeconds,
      guanlan_notification_delivery_total: this.delivery.count,
      guanlan_notification_delivery_duration_ms: this.delivery.snapshot(),
      guanlan_notification_retry_total: this.retries,
      guanlan_notification_dead_total: this.dead,
      guanlan_alert_storage_errors_total: this.storageErrors,
      guanlan_alert_rate_limit_total: this.limited,
      guanlan_alert_redis_degraded: Number(redisDegraded),
      guanlan_alert_worker_last_success_seconds: this.lastPollAt ? Math.floor(Date.parse(this.lastPollAt) / 1000) : null
    };
    const notifications = options.notifications && tx.settings.notificationsEnabled;
    const stalled = notifications && elapsed > Math.max(30000, options.pollMs * 3 + options.timeoutMs * 2);
    return {
      ...queue, oldestPendingSeconds, redisDegraded, stalled,
      status: stalled || redisDegraded || dead ? "degraded" : "ready",
      ingestEnabled: options.ingest && tx.settings.ingestEnabled, notificationsEnabled: notifications,
      accepted: this.accepted, replayed: this.replayed, rejected: this.rejected, limited: this.limited,
      taskFailures: this.taskFailures, lastScanAt: this.lastScanAt, lastPollAt: this.lastPollAt
    };
  }
}

class Durations {
  count = 0;
  private sum = 0;
  private max = 0;
  observe(start: number) {
    const elapsed = performance.now() - start;
    this.count++;
    this.sum += elapsed;
    this.max = Math.max(elapsed, this.max);
  }
  snapshot() { return { count: this.count, sum: this.sum, max: this.max }; }
}
