export type AlertSeverity = "info" | "warning" | "error" | "critical" | "emergency";
export type AlertStatus = "firing" | "resolved" | "expired";
export type NotificationEvent = "firing" | "severity_increased" | "repeat" | "resolved" | "expired";

export interface AlertLink {
  type: "runbook" | "dashboard" | "logs" | "other";
  title: string;
  url: string;
}

export interface AlertIntent {
  notify: boolean;
  notifyOn: NotificationEvent[];
  routeTags: string[];
}

export interface AlertEventInput extends Partial<AlertIntent> {
  action: "fire" | "update" | "heartbeat" | "resolve";
  eventId?: string;
  incidentId?: string;
  fingerprint?: string;
  service?: string;
  environment?: string;
  deviceId?: string;
  key?: string;
  severity?: AlertSeverity;
  title?: string;
  description?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  links?: AlertLink[];
  occurredAt?: string;
  sequence?: number;
  expiresAt?: string;
  heartbeatTtlSeconds?: number;
  expectedRevision?: number;
  resolution?: string;
  bypassCooldown?: boolean;
}

export interface AlertIncident {
  incidentId: string;
  sourceId: string;
  service: string;
  environment: string;
  deviceId: string | null;
  key: string | null;
  status: AlertStatus;
  severity: AlertSeverity;
  title: string;
  description: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  links: AlertLink[];
  notificationIntent: AlertIntent;
  firstFiredAt: string;
  lastSeenAt: string;
  lastChangedAt: string;
  expiresAt: string | null;
  resolvedAt: string | null;
  resolution: string | null;
  resolutionReason: string | null;
  acknowledged: boolean;
  acknowledgedAt: string | null;
  acknowledgedUntil: string | null;
  ackComment: string | null;
  silenced: boolean;
  occurrenceCount: number;
  revision: number;
}

export interface AlertDecision {
  requested: boolean;
  decision: "queued" | "deferred" | "suppressed" | "mixed";
  reason: string | null;
  queuedCount: number;
  deferredCount: number;
  suppressedCount: number;
  nextAttemptAt: string | null;
}

export interface AlertReceipt {
  ok: true;
  requestId: string;
  eventId: string;
  receiptId: string;
  incidentId: string;
  result: "created" | "merged" | "updated" | "heartbeat" | "resolved" | "already_resolved";
  status: AlertStatus;
  severity: AlertSeverity;
  revision: number;
  occurrenceCount: number;
  acceptedAt: string;
  deduplicated: boolean;
  idempotentReplay: boolean;
  notification: AlertDecision;
}

export interface AlertTimelineEvent {
  id: string;
  incidentId: string;
  revision: number;
  type: string;
  receivedAt: string;
  occurredAt: string;
  actorType: "console" | "source" | "system";
  notification: { status: string; reason?: string | null };
}

export interface AlertChangedEvent {
  schemaVersion: 1;
  incidentId: string;
  revision: number;
  change: string;
  changedAt: string;
}

export interface ConsoleAlertsPort {
  getCapabilities(): Promise<{ enabled: boolean; ingest?: boolean; notifications?: boolean }>;
  getSummary(): Promise<{ active: number; critical: number; unacknowledged: number; silenced: number }>;
  listIncidents(query: Record<string, string>): Promise<{ items: AlertIncident[]; nextCursor?: string | null }>;
  getIncident(id: string): Promise<AlertIncident>;
  getTimeline(id: string): Promise<{ items: AlertTimelineEvent[] }>;
  act(id: string, action: "ack" | "unack" | "resolve" | "silence", revision: number): Promise<void>;
  subscribe?(listener: (event?: AlertChangedEvent) => void): () => void;
}
