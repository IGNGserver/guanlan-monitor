import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import type { AlertChangedEvent } from "@dsc/shared";
import { KeyedSerialQueue } from "../serial-queue.js";
import { AlertMetrics } from "./metrics.js";
import { AlertError, check, type Settings, type Tables } from "./model.js";

type Table = keyof Tables;
const tables: Record<Table, string> = {
  sources: "alert_sources", keys: "alert_ingest_keys", identities: "alert_identities",
  incidents: "alert_incidents", events: "alert_events", receipts: "alert_idempotency",
  silences: "alert_silences", channels: "notification_channels", routes: "notification_routes",
  deliveries: "notification_outbox", attempts: "notification_delivery_attempts",
  state: "notification_state", audit: "alert_audit_log"
};
const names = Object.keys(tables) as Table[];
// Each domain record is independently addressable. Project hot keys into indexed,
// case-sensitive columns, with the same ISO UTC ordering as the local store.
const indexes: Record<Table, string[]> = {
  sources: ["!slug"], keys: ["sourceId"], identities: ["sourceId,createdAt"],
  incidents: ["!identityId,generation", "sourceId,status,lastChangedAt", "status,expiresAt", "deviceId,status", "lastChangedAt"],
  events: ["!incidentId,revision", "receivedAt", "type,receivedAt"], receipts: ["expiresAt"], silences: ["endsAt", "incidentId"],
  channels: [], routes: [], deliveries: ["!incidentId,revision,channelId", "status,nextAttemptAt", "updatedAt"],
  attempts: ["deliveryId", "at", "channelId,at", "sourceId,at"], state: [], audit: ["at"]
};
export function alertSchema(temporary = false) {
  return names.map(name => {
    const groups = indexes[name].map(x => x.replace("!", "").split(","));
    const columns = [...new Set(groups.flat())].map(field =>
      `f_${field} VARCHAR(128) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(doc, '$.${field}'))) STORED`);
    const keys = groups.map((group, i) =>
      `${indexes[name][i].startsWith("!") ? "UNIQUE " : ""}KEY ix_${i} (${group.map(x => "f_" + x).join(",")})`);
    return `CREATE ${temporary ? "TEMPORARY " : ""}TABLE IF NOT EXISTS ${tables[name]} (
      id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      doc JSON NOT NULL${[...columns, ...keys].map(x => ",\n      " + x).join("")}
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin`;
  });
}
type Snapshot = Record<Table, Map<string, unknown>>;
const initial: Settings = { ingestEnabled: true, notificationsEnabled: true, rules: [] };
type Filter = { field: string; op: "=" | "<=" | ">=" | "<" | ">"; value: string; };
export const eq = (field: string, value: string): Filter => ({ field, op: "=", value });
export const due = (field: string, value: string): Filter => ({ field, op: "<=", value });
export const since = (field: string, value: string): Filter => ({ field, op: ">=", value });

export class Transaction {
  retries = 0;
  dead = 0;
  readonly changes: AlertChangedEvent[] = [];
  private readonly modified = new Set<Table>();
  get dirty() { return this.modified.size > 0; }
  // Copy only the affected maps. Values never escape a transaction by reference.
  private writable(table: Table) {
    if (!this.modified.has(table)) {
      this.data![table] = new Map(this.data![table]);
      this.modified.add(table);
    }
    return this.data![table];
  }
  constructor(readonly settings: Settings, private db?: PoolConnection, private data?: Snapshot) { }

  async get<K extends Table>(table: K, id: string): Promise<Tables[K] | undefined> {
    if (this.data) return structuredClone(this.data[table].get(id)) as Tables[K] | undefined;
    const [rows] = await this.db!.execute<RowDataPacket[]>(`SELECT doc FROM ${tables[table]} WHERE id=?`, [id]);
    return rows[0]?.doc;
  }
  async list<K extends Table>(table: K, filters: Filter[] = [], limit?: number): Promise<Tables[K][]> {
    if (this.data) {
      const result: Tables[K][] = [];
      for (const item of this.data[table].values()) {
        if (filters.every(({ field, op, value }) => {
          const v = (item as Record<string, string>)[field];
          if (v == null) return false;
          switch (op) {
            case "=": return v === value;
            case "<=": return v <= value;
            case ">=": return v >= value;
            case "<": return v < value;
            case ">": return v > value;
          }
        })) result.push(structuredClone(item) as Tables[K]);
        if (limit && result.length >= limit) break;
      }
      return result;
    }
    const clauses = filters.map(({ field, op }) => {
      check(indexes[table].some(group => group.replace("!", "").split(",").includes(field)), 500, "invalid_index");
      return `f_${field} ${op} ?`;
    });
    const sql = `SELECT doc FROM ${tables[table]}` + (clauses.length ? " WHERE " + clauses.join(" AND ") : "")
      + (limit ? " LIMIT " + limit : "");
    const [rows] = await this.db!.execute<RowDataPacket[]>(sql, filters.map(f => f.value));
    return rows.map(row => row.doc);
  }
  async queueStats() {
    if (this.data) {
      const stats = { active: 0, pending: 0, delivered: 0, dead: 0, oldestPendingAt: null as string | null };
      for (const i of this.data.incidents.values() as Iterable<Tables["incidents"]>) {
        if (i.status === "firing") stats.active++;
      }
      for (const d of this.data.deliveries.values() as Iterable<Tables["deliveries"]>) {
        if (d.status === "dead" || d.status === "delivered") stats[d.status]++;
        else if (d.status !== "cancelled") {
          stats.pending++;
          if (!stats.oldestPendingAt || d.createdAt < stats.oldestPendingAt) stats.oldestPendingAt = d.createdAt;
        }
      }
      return stats;
    }
    const [rows] = await this.db!.query<RowDataPacket[]>(`
      SELECT (SELECT COUNT(*) FROM alert_incidents WHERE f_status='firing') AS active,
        COUNT(CASE WHEN f_status='dead' THEN 1 END) AS dead,
        COUNT(CASE WHEN f_status='delivered' THEN 1 END) AS delivered,
        COUNT(CASE WHEN f_status IN ('queued','deferred','sending') THEN 1 END) AS pending,
        MIN(CASE WHEN f_status IN ('queued','deferred','sending') THEN JSON_UNQUOTE(JSON_EXTRACT(doc,'$.createdAt')) END) AS oldest
      FROM notification_outbox`);
    const { active, dead, delivered, pending, oldest } = rows[0];
    return { active: Number(active), dead: Number(dead), delivered: Number(delivered), pending: Number(pending),
      oldestPendingAt: oldest as string | null };
  }
  async checkCapacity(sourceId: string, limit: number, hourStart?: string) {
    const source = eq("sourceId", sourceId);
    const table = hourStart ? "identities" : "incidents";
    if (this.data) {
      const filter = hourStart ? since("createdAt", hourStart) : eq("status", "firing");
      check((await this.list(table, [source, filter], limit)).length < limit, 429, "rate_limited");
    } else {
      const condition = hourStart ? "f_createdAt >= ?" : "f_status = ?";
      const [rows] = await this.db!.execute<RowDataPacket[]>(
        `SELECT COUNT(*) AS total FROM ${tables[table]} WHERE f_sourceId = ? AND ${condition}`,
        [sourceId, hourStart ?? "firing"]);
      check(Number(rows[0].total) < limit, 429, "rate_limited");
    }
  }
  async put<K extends Table>(table: K, id: string, item: Tables[K], insertOnly = false) {
    if (this.data) {
      const rows = this.writable(table);
      check(!insertOnly || !rows.has(id), 409, "duplicate_id");
      const capacity = { incidents: 10000, events: 100000, deliveries: 5000 }[table as "incidents" | "events" | "deliveries"];
      if (capacity && !rows.has(id) && rows.size >= capacity) {
        check(table === "deliveries" && [...rows.values()].filter(x =>
          ["queued", "sending", "deferred"].includes((x as Tables["deliveries"]).status)).length < capacity, 503, "ingest_capacity_exceeded");
      }
      rows.set(id, structuredClone(item));
      return;
    }
    const doc = JSON.stringify(item);
    const sql = `INSERT INTO ${tables[table]} (id,doc) VALUES (?,?)`;
    await this.db!.execute(sql + (insertOnly ? "" : " ON DUPLICATE KEY UPDATE doc=?"), insertOnly ? [id, doc] : [id, doc, doc]);
  }
  async remove(table: Table, id: string) {
    if (this.data) this.writable(table).delete(id);
    else await this.db!.execute(`DELETE FROM ${tables[table]} WHERE id=?`, [id]);
  }
  async purge(table: Table, field: string, cutoff: string, heartbeatOnly = false) {
    check(["expiresAt", "at", "endsAt", "receivedAt"].includes(field));
    if (this.data) {
      let count = 0;
      for (const [id, row] of this.data[table]) {
        if ((!heartbeatOnly || (row as Tables["events"]).type === "heartbeat") && (row as Record<string, string>)[field] < cutoff) {
          await this.remove(table, id);
          if (++count === 500) break;
        }
      }
    } else await this.db!.execute(`DELETE FROM ${tables[table]} WHERE f_${field} < ?${heartbeatOnly ? " AND f_type = 'heartbeat'" : ""} LIMIT 500`, [cutoff]);
  }
}

export class AlertStore {
  readonly metrics = new AlertMetrics();
  private snapshot?: Snapshot;
  private queue = new KeyedSerialQueue(256, 256);
  constructor(private pool: Pool | null, private path: string, private emit: (event: AlertChangedEvent) => void = () => { }) { }
  async init(temporary = false) {
    if (this.pool) {
      for (const sql of alertSchema(temporary)) await this.pool.query(sql);
      await this.pool.execute("INSERT INTO notification_state (id,doc) VALUES ('settings',?) ON DUPLICATE KEY UPDATE id=id", [JSON.stringify(initial)]);
      return;
    }
    await mkdir(dirname(this.path), { recursive: true });
    const raw = await readFile(this.path, "utf8").catch(e => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    const rows = raw === null ? null : JSON.parse(raw);
    if (raw !== null) check(rows?.version === 1 && names.every(k => Array.isArray(rows[k])), 503, "invalid_alert_store");
    this.snapshot = Object.fromEntries(names.map(k => [k, new Map(rows?.[k])])) as Snapshot;
    if (!rows) this.snapshot.state.set("settings", initial);
    check(this.snapshot.state.has("settings"), 503, "invalid_alert_store");
  }
  private async save(data: Snapshot) {
    const temp = this.path + "." + randomUUID();
    const raw = JSON.stringify({ version: 1, ...Object.fromEntries(names.map(k => [k, [...data[k]]])) });
    try {
      const handle = await open(temp, "wx", 0o600);
      try { await handle.writeFile(raw); await handle.sync(); } finally { await handle.close(); }
      await rename(temp, this.path);
    } finally { await unlink(temp).catch(() => { }); }
    this.snapshot = data;
  }
  run<T>(operation: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.queue.run("alerts", async () => {
      let tx: Transaction;
      let result: T;
      if (this.pool) {
        const db = await this.pool.getConnection();
        try {
          await db.beginTransaction();
          // Global policy fence also serializes quota checks and first insert of
          // an absent fingerprint across Hub writers. Never hold it during I/O to providers.
          const [rows] = await db.query<RowDataPacket[]>("SELECT doc FROM notification_state WHERE id='settings' FOR UPDATE");
          tx = new Transaction(rows[0].doc, db);
          result = await operation(tx);
          await db.commit();
        } catch (e) {
          await db.rollback().catch(() => db.destroy());
          throw e;
        } finally { db.release(); }
      } else {
        const draft = { ...this.snapshot! };
        tx = new Transaction(structuredClone(draft.state.get("settings")) as Settings, undefined, draft);
        result = await operation(tx);
        if (tx.dirty) await this.save(draft);
      }
      this.metrics.committed(tx);
      for (const change of tx.changes) {
        try { this.emit(change); } catch { /* clients also reconcile on reconnect */ }
      }
      return result;
    }).catch(error => {
      if (!(error instanceof AlertError) && (error?.sqlState || error?.syscall || error?.fatal)) this.metrics.storageErrors++;
      throw error;
    });
  }
}
