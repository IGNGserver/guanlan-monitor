import { app, shell } from "electron";
import { DeviceUpdates } from "./device-updates.js";
import path from "node:path";
import type {
  DesktopAgentBackendState,
  DesktopAgentControlAction,
  DesktopConfigPatch,
  DesktopRendererBridge,
  DesktopSnapshot,
  DesktopSnapshotRequest,
  DesktopStartupSettings,
  DeviceSummary,
  MetricWindow,
  TrafficCalendarMode
} from "@dsc/shared";
import { mergeAgentConfig, saveHubConnectionResiliently } from "./agent-connection.js";
import { AgentManager } from "./agent-manager.js";
import { readJsonFile, writeJsonAtomically } from "./atomic-json.js";
import { DesktopCacheStore } from "./cache-store.js";
import { credentialFilePath, HubClient } from "./hub-client.js";
import { LocalConfigStore } from "./local-config.js";
import { desktopUpdatePlatform } from "./platform.js";
import type { RawAgentBackendState } from "./types.js";

const DEFAULT_METRIC_WINDOW: MetricWindow = "5m";
const DEFAULT_TRAFFIC_MODE: TrafficCalendarMode = "day";
const TRAFFIC_CALENDAR_CACHE_TTL_MS = 60_000;
const BACKGROUND_LOCAL_BACKEND_POLL_MS = 30_000;

type CachedTrafficCalendar = {
  key: string;
  value: NonNullable<DesktopSnapshot["trafficCalendar"]>;
  savedAt: number;
};
type LiveData = Pick<DesktopSnapshot, "localBackend" | "devices" | "selectedDeviceId" | "metrics" | "overviewMetrics" | "trafficCalendar" | "update"> & { authenticated: boolean };

export class DesktopController {
  readonly bridge: Omit<DesktopRendererBridge, "subscribe" | "getRuntimeProfile" | "getWindowState" | "subscribeWindowState" | "windowMinimize" | "windowToggleMaximize" | "windowDragStart" | "windowDragMove" | "windowDragEnd" | "windowClose">;
  private readonly agent: AgentManager;
  private readonly hub: HubClient;
  private readonly updates: DeviceUpdates;
  private updateInfo: DesktopSnapshot["update"] = null;
  private readonly cache: DesktopCacheStore;
  private readonly localConfig: LocalConfigStore;
  private readonly listeners = new Set<(snapshot: DesktopSnapshot) => void>();
  private currentSnapshot: DesktopSnapshot | null = null;
  private refreshInFlight: Promise<DesktopSnapshot> | null = null;
  private queuedRefreshRequest: DesktopSnapshotRequest | null = null;
  private metricWindow: MetricWindow = DEFAULT_METRIC_WINDOW;
  private selectedDeviceId: string | null = null;
  private trafficMode: TrafficCalendarMode = DEFAULT_TRAFFIC_MODE;
  private trafficAnchor = new Date().toISOString();
  private trafficCalendarCache: CachedTrafficCalendar | null = null;
  private startup: DesktopStartupSettings = { openAtLogin: false, startMinimized: false };
  private request: DesktopSnapshotRequest = {};
  private snapshotAbort = new AbortController();
  private generation = 0;
  private localBackend: DesktopSnapshot["localBackend"] = null;
  private lastLocalBackendReadAt = 0;
  private agentRead: Promise<void> | null = null;
  private failures = 0;
  private summaryDurationMs = 0;
  private nextAutoReadAt = 0;
  private started = false;
  private connectionChanging = false;
  // Release acceptance launches the installed executable directly and passes
  // an explicit marker. Keep the fixture opt-in even if the packaged process
  // normalizes NODE_ENV or does not inherit the test environment.
  private readonly visualFixtureEnabled = process.env.DSC_VISUAL_FIXTURE === "1"
    || process.argv.includes("--dsc-release-acceptance")
    || app.commandLine?.hasSwitch?.("dsc-release-acceptance") === true;

  constructor() {
    const userDataPath = app.getPath("userData");
    const localAppDataPath = process.env.LOCALAPPDATA ?? path.join(path.dirname(app.getPath("appData")), "Local");
    const legacyPaths = [
      path.join(localAppDataPath, "DeviceStateConsoleAgent", "agent-ui.config.json"),
      `${app.getPath("appData")}\\DeviceStateConsole\\agent-ui.config.json`,
      `${app.getPath("appData")}\\device-state-console\\agent-ui.config.json`,
      `${process.cwd()}\\agent-ui.config.json`
    ];
    this.agent = new AgentManager({
      userDataPath,
      resourcesPath: process.resourcesPath,
      backendBinary: process.env.DSC_BACKEND_BINARY
    });
    this.hub = new HubClient(credentialFilePath(userDataPath));
    this.updates = new DeviceUpdates(path.join(userDataPath, "device-updates.json"), currentDesktopVersion(), desktopUpdatePlatform(), process.arch);
    this.cache = new DesktopCacheStore(userDataPath);
    this.localConfig = new LocalConfigStore(userDataPath, legacyPaths);
    this.hub.onSessionDenied = () => {
      this.hub.invalidateSession();
      void this.clearRemote().catch(() => {});
      this.failures = 1;
      this.scheduleNextRead();
    };
    this.bridge = {
      alerts: this.hub.alerts,
      live: {
        getLiveConnection: (deviceId) => this.hub.getLiveConnection(deviceId),
        readLive: (deviceId, topic) => this.hub.readLive(deviceId, topic),
        resetLiveCredentials: (deviceId) => this.hub.resetLiveCredentials(deviceId)
      },
      getSnapshot: (request?: DesktopSnapshotRequest) => this.getSnapshot(request),
      refresh: (request?: DesktopSnapshotRequest) => this.refresh(request, Boolean(request?.checkUpdates)),
      updateLocalConfig: (patch: DesktopConfigPatch) => this.updateLocalConfig(patch),
      controlAgent: (action: DesktopAgentControlAction) => this.controlAgent(action),
      saveHubConnection: (serverUrl: string, accessKey: string) => this.saveHubConnection(serverUrl, accessKey),
      login: (accessKey: string) => this.login(accessKey),
      logout: () => this.logout(),
      disconnectAgent: () => this.disconnectAgent(),
      cloudPush: () => this.cloudPush(),
      saveFanNote: (deviceId: string, fanId: string, note: string) => this.saveFanNote(deviceId, fanId, note),
      deleteInstance: (deviceId: string) => this.deleteInstance(deviceId),
      renameInstance: (deviceId: string, nextDeviceId: string) => this.renameInstance(deviceId, nextDeviceId),
      reorderInstances: (deviceIds: string[]) => this.reorderInstances(deviceIds),
      updateDeviceGroup: (deviceIds: string[], group: string | null) => this.updateDeviceGroup(deviceIds, group),
      updateStartupSettings: (settings: Partial<DesktopStartupSettings>) => this.updateStartupSettings(settings),
      openExternal: (url: string) => this.openExternal(url),
      exit: () => this.shutdown()
    };
  }

  async initialize(): Promise<void> {
    // The synthetic session must never import saved Hub credentials, migrate
    // local agent settings or change login items on the test host.
    if (this.visualFixtureEnabled) return;
    await Promise.all([this.hub.initialize(), this.localConfig.migrateIfNeeded()]);
    const config = await this.localConfig.read().catch(() => null);
    if (!this.hub.configuredUrl && config?.connection.serverUrl) this.hub.setServerUrl(config.connection.serverUrl);
    let preferences: Partial<DesktopStartupSettings> | null = null;
    try {
      preferences = await readJsonFile<Partial<DesktopStartupSettings>>(
        path.join(app.getPath("userData"), "desktop-preferences.json")
      );
    } catch {
      // Corrupt preferences should not prevent the desktop shell from opening.
    }
    this.startup = {
      openAtLogin: preferences?.openAtLogin ?? app.getLoginItemSettings().openAtLogin,
      startMinimized: preferences?.startMinimized ?? false,
      updateChannel: preferences?.updateChannel === "stable" ? "stable" : "preview"
    };
    app.setLoginItemSettings({ openAtLogin: this.startup.openAtLogin });
  }

  get startupSettings(): DesktopStartupSettings {
    return { ...this.startup };
  }

  subscribe(listener: (snapshot: DesktopSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async getSnapshot(request: DesktopSnapshotRequest = {}, allowRefresh = true): Promise<DesktopSnapshot> {
    if (this.visualFixtureEnabled) return this.visualFixtureSnapshot(request);
    if (this.connectionChanging) return this.currentSnapshot ?? this.emptySnapshot();
    if (!allowRefresh) return this.currentSnapshot ?? this.emptySnapshot();
    this.started = true;
    const requestChanged = this.hasRequestChanges(request);
    if (request.preferCache || !this.currentSnapshot) {
      try {
        const cached = await this.cache.read(this.hub.cacheScope);
        if (cached) {
          this.currentSnapshot = this.asCachedSnapshot(cached, undefined, request);
          void this.refresh(request);
          return this.currentSnapshot;
        }
      } catch {
        // A corrupt cache falls through to the live refresh path.
      }
    }
    if (this.currentSnapshot && !requestChanged) return this.currentSnapshot;
    return this.refresh(request);
  }

  async refresh(request: DesktopSnapshotRequest = {}, manualUpdates = false): Promise<DesktopSnapshot> {
    if (this.visualFixtureEnabled) return this.visualFixtureSnapshot(request);
    if (this.connectionChanging) return this.currentSnapshot ?? this.emptySnapshot();
    void this.checkDeviceUpdate(manualUpdates || Boolean(request.checkUpdates)).catch(() => {});
    if (this.refreshInFlight) {
      if (this.hasRequestChanges(request)) {
        this.cancelSnapshot();
        this.queuedRefreshRequest = mergeSnapshotRequests(this.queuedRefreshRequest, request);
      }
      return this.refreshInFlight;
    }
    if (request.background && !this.hasRequestChanges(request) && this.currentSnapshot && Date.now() < this.nextAutoReadAt) return this.currentSnapshot;
    this.queuedRefreshRequest = mergeSnapshotRequests(this.queuedRefreshRequest, request);

    const refresh = this.drainRefreshQueue();
    this.refreshInFlight = refresh;
    try {
      return await refresh;
    } finally {
      if (this.refreshInFlight === refresh) this.refreshInFlight = null;
    }
  }

  private async drainRefreshQueue(): Promise<DesktopSnapshot> {
    let snapshot = this.currentSnapshot;
    while (this.queuedRefreshRequest) {
      const request = this.queuedRefreshRequest;
      this.queuedRefreshRequest = null;
      snapshot = await this.refreshOnce(request);
    }
    return snapshot ?? this.emptySnapshot();
  }

  private async refreshOnce(request: DesktopSnapshotRequest): Promise<DesktopSnapshot> {
    this.applyRequest(request);
    this.snapshotAbort.abort(new Error("snapshot_superseded"));
    this.snapshotAbort = new AbortController();
    const signal = this.snapshotAbort.signal;
    const generation = ++this.generation;
    const current = () => !signal.aborted && generation === this.generation;
    this.readLocalBackend(Boolean(request.background));
    let cached: DesktopSnapshot | null = null;
    try {
      cached = await this.cache.read(this.hub.cacheScope);
    } catch {
      // A corrupt cache should degrade to live/empty state, never block refresh.
    }
    try {
      const live = await this.readLiveData(null, signal, current, Boolean(request.background));
      if (!current()) return this.currentSnapshot ?? this.emptySnapshot();
      const snapshot = this.createSnapshot("live", live, cached);
      this.currentSnapshot = snapshot;
      if (snapshot.source === "live") {
        void this.cache.write(snapshot, this.hub.cacheScope).catch(() => {});
      }
      this.scheduleNextRead();
      this.notify(snapshot);
      return snapshot;
    } catch (error) {
      if (!current()) return this.currentSnapshot ?? this.emptySnapshot();
      const denied = isHubDenied(error);
      if (denied) {
        cached = null; this.cancelSnapshot(); this.hub.invalidateSession(); this.trafficCalendarCache = null;
        void this.cache.clear().catch(() => {});
      }
      this.failures = Math.min(4, this.failures + 1);
      this.scheduleNextRead();
      const fallback = cached ? this.asCachedSnapshot(cached, error) : this.emptySnapshot(error);
      fallback.localBackend = this.localBackend;
      fallback.update = this.updateInfo;
      this.currentSnapshot = fallback;
      this.notify(fallback);
      return fallback;
    }
  }

  cancelSnapshot(): void {
    ++this.generation;
    this.snapshotAbort.abort(new Error("snapshot_superseded"));
  }

  refreshVisible(): Promise<DesktopSnapshot | void> {
    // Let the first renderer request supply its route budget instead of doing
    // a legacy full read before the window's first page is even known.
    return this.started ? this.refresh() : Promise.resolve();
  }

  private readLocalBackend(background = false): void {
    if (this.agentRead) return;
    if (
      background
      && this.localBackend
      && this.localBackend.running
      && !this.localBackend.autoRestartPending
      && Date.now() - this.lastLocalBackendReadAt < BACKGROUND_LOCAL_BACKEND_POLL_MS
    ) {
      return;
    }
    const expectedUrl = this.hub.configuredUrl;
    const pending = this.agent.start().then((state) => {
      this.lastLocalBackendReadAt = Date.now();
      const nextBackend = redactBackendState(state);
      const changed = JSON.stringify(this.localBackend) !== JSON.stringify(nextBackend);
      this.localBackend = nextBackend;
      // Agent discovery can fill a missing address, but cannot overwrite a Hub
      // changed by the user while the Agent was starting.
      if (!expectedUrl && !this.hub.configuredUrl && state.config.connection.serverUrl) {
        this.hub.setServerUrl(state.config.connection.serverUrl);
        if (this.listeners.size) {
          if (this.refreshInFlight) this.queuedRefreshRequest = mergeSnapshotRequests(this.queuedRefreshRequest, this.request);
          else void this.refresh(this.request);
        }
      }
      if (changed && this.currentSnapshot) {
        this.currentSnapshot = { ...this.currentSnapshot, localBackend: this.localBackend };
        this.notify(this.currentSnapshot);
      }
    }).catch(() => {}).finally(() => { if (this.agentRead === pending) this.agentRead = null; });
    this.agentRead = pending;
  }

  private constrained(): boolean {
    return this.request.networkMode === "saver" || (this.request.networkMode !== "standard" && this.summaryDurationMs >= 1500);
  }

  private scheduleNextRead(): void {
    this.nextAutoReadAt = Date.now() + Math.min(120_000, (this.constrained() ? 30_000 : 10_000) * 2 ** this.failures);
  }

  private async clearRemote(): Promise<void> {
    this.cancelSnapshot();
    this.queuedRefreshRequest = null;
    this.trafficCalendarCache = null;
    this.currentSnapshot = this.emptySnapshot();
    this.currentSnapshot.localBackend = this.localBackend;
    this.failures = 0; this.summaryDurationMs = 0; this.nextAutoReadAt = 0;
    this.notify(this.currentSnapshot);
    await this.cache.clear();
  }

  private refreshAfterMutation(request: DesktopSnapshotRequest = {}): Promise<DesktopSnapshot> {
    this.cancelSnapshot();
    // Even an unchanged selection must be reread after a successful write;
    // joining a pre-mutation request could otherwise return stale device data.
    this.queuedRefreshRequest = mergeSnapshotRequests(this.queuedRefreshRequest, request);
    return this.refresh(request);
  }

  private async changeConnection(change: () => Promise<void>, preserveLogoutCookie = false): Promise<void> {
    if (this.connectionChanging) throw new Error("hub_connection_change_in_progress");
    this.connectionChanging = true;
    this.hub.invalidateSession(preserveLogoutCookie);
    try {
      await this.clearRemote();
      await change();
    } catch (error) {
      await this.hub.logout();
      throw error;
    } finally {
      this.connectionChanging = false;
    }
  }

  async updateLocalConfig(patch: DesktopConfigPatch): Promise<DesktopSnapshot> {
    const rawState = await this.agent.start();
    const nextConfig = mergeAgentConfig(rawState.config, patch);
    await this.agent.updateConfig(nextConfig);
    this.lastLocalBackendReadAt = 0;
    if (nextConfig.connection.serverUrl !== this.hub.configuredUrl) {
      await this.clearRemote();
      this.hub.setServerUrl(nextConfig.connection.serverUrl);
    }
    if (nextConfig.cloudSyncEnabled && (patch.enabledDeviceIds || patch.enabledMetrics || patch.probeSelections || patch.instanceMetricConfig)) {
      try {
        await this.agent.cloudPush();
      } catch {
        // Cloud push is best-effort when offline or disconnected
      }
    }
    return this.refresh();
  }

  async controlAgent(action: DesktopAgentControlAction): Promise<DesktopSnapshot> {
    await this.agent.control(action);
    this.lastLocalBackendReadAt = 0;
    return this.refresh();
  }

  async saveHubConnection(serverUrl: string, accessKey: string): Promise<DesktopSnapshot> {
    const normalizedUrl = serverUrl.trim();
    const normalizedAccessKey = accessKey.trim();
    if (!normalizedUrl) throw new Error("hub_server_url_required");
    await this.changeConnection(async () => {
      if (!this.hub.setServerUrl(normalizedUrl)) throw new Error("hub_server_url_invalid");
      const unifiedCredential = normalizedAccessKey || this.hub.credentialForAgent;
      if (!unifiedCredential) throw new Error("hub_access_key_required");

    // The Hub ACCESS_KEY is the single credential for web, desktop and Agent uploads.
    // Keep the Agent's internal runtime config in sync without exposing a second secret field.
    // The address is written before the login attempt on purpose: a Hub outage
    // or a rejected key must not lock the user out of correcting the address.
      await saveHubConnectionResiliently(this.agent, this.hub, normalizedUrl, unifiedCredential);
      this.lastLocalBackendReadAt = 0;
    });
    return this.refresh();
  }

  async login(accessKey: string): Promise<DesktopSnapshot> {
    await this.changeConnection(async () => {
      const rawState = await this.agent.start();
      if (!this.hub.setServerUrl(rawState.config.connection.serverUrl)) throw new Error("hub_server_url_missing");
      const normalizedAccessKey = accessKey.trim();
      await this.hub.login(normalizedAccessKey);
      const nextConfig = mergeAgentConfig(rawState.config, {});
      nextConfig.connection.secret = normalizedAccessKey;
      await this.agent.updateConfig(nextConfig);
      this.lastLocalBackendReadAt = 0;
    });
    return this.refresh();
  }

  async logout(): Promise<DesktopSnapshot> {
    await this.changeConnection(() => this.hub.logout(), true);
    this.currentSnapshot = { ...this.emptySnapshot(), localBackend: this.localBackend };
    this.notify(this.currentSnapshot);
    return this.currentSnapshot;
  }

  async disconnectAgent(): Promise<DesktopSnapshot> {
    await this.changeConnection(async () => {
      const rawState = await this.agent.start();
      await this.agent.control("stop");
      const nextConfig = mergeAgentConfig(rawState.config, { cloudSyncEnabled: false });
      nextConfig.connection.secret = "";
      await this.agent.updateConfig(nextConfig);
      this.lastLocalBackendReadAt = 0;
      await this.hub.logout();
    });
    return this.refresh();
  }

  async cloudPush(): Promise<DesktopSnapshot> {
    await this.agent.cloudPush();
    this.lastLocalBackendReadAt = 0;
    return this.refresh();
  }

  async saveFanNote(deviceId: string, fanId: string, note: string): Promise<DesktopSnapshot> {
    await this.hub.saveFanNote(deviceId, fanId, note);
    return this.refreshAfterMutation({ selectedDeviceId: deviceId });
  }

  async deleteInstance(deviceId: string): Promise<DesktopSnapshot> {
    await this.hub.deleteDevice(deviceId);
    return this.refreshAfterMutation({ selectedDeviceId: this.selectedDeviceId === deviceId ? null : this.selectedDeviceId });
  }

  async renameInstance(deviceId: string, nextDeviceId: string): Promise<DesktopSnapshot> {
    await this.hub.renameDevice(deviceId, nextDeviceId);
    return this.refreshAfterMutation({ selectedDeviceId: nextDeviceId });
  }

  async reorderInstances(deviceIds: string[]): Promise<DesktopSnapshot> {
    await this.hub.reorderDevices(deviceIds);
    return this.refreshAfterMutation({ selectedDeviceId: this.selectedDeviceId });
  }

  async updateDeviceGroup(deviceIds: string[], group: string | null): Promise<DesktopSnapshot> {
    await this.hub.updateDeviceGroup(deviceIds, group);
    return this.refreshAfterMutation({ selectedDeviceId: this.selectedDeviceId });
  }

  async updateStartupSettings(settings: Partial<DesktopStartupSettings>): Promise<DesktopSnapshot> {
    this.startup = {
      openAtLogin: settings.openAtLogin ?? this.startup.openAtLogin,
      startMinimized: settings.startMinimized ?? this.startup.startMinimized,
      updateChannel: settings.updateChannel === "stable" || settings.updateChannel === "preview" ? settings.updateChannel : this.startup.updateChannel
    };
    this.updateInfo = this.updates.cached(this.startup.updateChannel ?? "preview");
    if (this.currentSnapshot) {
      this.currentSnapshot = { ...this.currentSnapshot, update: this.updateInfo, startup: this.startup };
      this.notify(this.currentSnapshot);
    }
    app.setLoginItemSettings({ openAtLogin: this.startup.openAtLogin });
    await writeJsonAtomically(path.join(app.getPath("userData"), "desktop-preferences.json"), this.startup);
    return this.refresh();
  }

  private async checkDeviceUpdate(manual: boolean): Promise<void> {
    const channel = this.startup.updateChannel ?? "preview";
    const value = await this.updates.check(channel, manual);
    const selected = this.startup.updateChannel ?? "preview";
    const nextUpdate = selected === channel ? value : this.updates.cached(selected);
    const changed = JSON.stringify(this.updateInfo) !== JSON.stringify(nextUpdate);
    this.updateInfo = nextUpdate;
    if (changed && this.currentSnapshot) {
      this.currentSnapshot = { ...this.currentSnapshot, update: this.updateInfo };
      this.notify(this.currentSnapshot);
    }
  }

  async openExternal(url: string): Promise<void> {
    const parsed = new URL(url);
    if (!(["https:", "http:"].includes(parsed.protocol))) throw new Error("external_url_scheme_not_allowed");
    await shell.openExternal(parsed.toString());
  }

  async shutdown(): Promise<void> {
    this.cancelSnapshot();
    await this.agent.stop();
    await this.cache.flush().catch(() => { /* Offline persistence is best-effort. */ });
  }

  private async readLiveData(
    rawState: RawAgentBackendState | null,
    signal?: AbortSignal,
    current: () => boolean = () => true,
    background = false
  ): Promise<LiveData> {
    const localBackend = rawState ? redactBackendState(rawState) : this.localBackend;
    let devices = [] as DesktopSnapshot["devices"];
    // Device pages are hub-backed. Never synthesize a local device entry when
    // the hub is unavailable or the agent has not uploaded its latest data.
    let selectedDeviceId = this.selectedDeviceId;
    let metrics: DesktopSnapshot["metrics"] = null;
    let overviewMetrics: DesktopSnapshot["overviewMetrics"] = null;
    let trafficCalendar: DesktopSnapshot["trafficCalendar"] = null;
    let update: DesktopSnapshot["update"] = this.updateInfo;
    let authenticated = false;

    const startedAt = Date.now();
    devices = await this.hub.listDevices(signal);
    authenticated = true;
    if (!current()) throw new Error("snapshot_superseded");
    this.summaryDurationMs = this.summaryDurationMs ? this.summaryDurationMs * 0.7 + (Date.now() - startedAt) * 0.3 : Date.now() - startedAt;
    if (!devices.some((device) => device.deviceId === selectedDeviceId)) selectedDeviceId = devices[0]?.deviceId ?? null;

    // These reads depend on device selection, but not on each other. Isolate
    // failures so a slow optional endpoint does not serialize every request.
    this.selectedDeviceId = selectedDeviceId;
    const previous = this.currentSnapshot;
    if (previous?.source === "live") {
      metrics = previous.metrics?.device.deviceId === selectedDeviceId && previous.metrics.window === this.metricWindow ? previous.metrics : null;
      overviewMetrics = previous.overviewMetrics?.window === this.metricWindow ? previous.overviewMetrics : null;
      trafficCalendar = previous.selectedDeviceId === selectedDeviceId && previous.trafficCalendar?.mode === this.trafficMode && previous.trafficCalendar.anchor === this.trafficAnchor ? previous.trafficCalendar : null;
      update = previous.update;
    }
    // Cold starts and foreground route switches publish progressively so the
    // summary paints immediately before slow chart endpoints settle. Background
    // polls while a live view is already visible coalesce into one publish at
    // completion so the renderer does not repaint 5 times per cycle.
    const progressivePublish = !(background && previous?.source === "live");
    const state = () => ({ localBackend: this.localBackend ?? localBackend, devices, selectedDeviceId, metrics, overviewMetrics, trafficCalendar, update, authenticated });
    const publish = () => {
      if (!current()) return;
      this.currentSnapshot = this.createSnapshot("live", state(), null);
      this.notify(this.currentSnapshot);
      void this.cache.write(this.currentSnapshot, this.hub.cacheScope).catch(() => {});
    };
    if (progressivePublish) publish();
    const include = this.request.include ?? { deviceMetrics: true, overviewMetrics: true, trafficCalendar: true };
    const budget = this.constrained() ? 120 : undefined;
    let optionalFailed = false;
    const optional = async <T,>(read: () => Promise<T>, apply: (value: T) => void) => {
      try { const value = await read(); if (current()) { apply(value); if (progressivePublish) publish(); } }
      catch (error) { if (isHubDenied(error)) throw error; if (current()) optionalFailed = true; }
    };
    const jobs: Array<() => Promise<void>> = [];
    if (include.deviceMetrics && selectedDeviceId) jobs.push(() => optional(() => this.hub.getMetrics(selectedDeviceId!, this.metricWindow, signal, budget), (value) => { metrics = value; }));
    if (include.overviewMetrics) jobs.push(() => optional(() => this.hub.getOverviewMetrics(this.metricWindow, signal, budget), (value) => { overviewMetrics = value; }));
    if (include.trafficCalendar && selectedDeviceId) jobs.push(() => optional(() => this.readTrafficCalendar(selectedDeviceId!, signal), (value) => { trafficCalendar = value; }));
    // Bounded workers, not an unbounded fan-out. Auth/summary never queue behind
    // optional reads. Updates run last and never hold refresh completion open.
    const concurrency = this.constrained() ? 1 : 2;
    const worker = async () => { while (jobs.length && current()) await jobs.shift()!(); };
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
    if (current()) {
      this.failures = optionalFailed ? Math.min(4, this.failures + 1) : 0;
      update = this.updateInfo;
    }
    return state();
  }

  private visualFixtureSnapshot(request: DesktopSnapshotRequest = {}): DesktopSnapshot {
    const devices: DeviceSummary[] = [
      {
        deviceId: "visual-host",
        hostname: "视觉验收主机",
        os: "windows",
        agentVersion: currentDesktopVersion(),
        agentChannel: "test",
        status: "online",
        lastSeenAt: "2026-09-13T10:00:00.000Z",
        cpuUsagePercent: 28,
        gpuUsagePercent: 14,
        gpuMemoryUsagePercent: 32,
        memoryUsagePercent: 48,
        memoryUsedBytes: 16_000_000_000,
        memoryTotalBytes: 32_000_000_000,
        diskUsagePercent: 61,
        diskUsedBytes: 610_000_000_000,
        diskTotalBytes: 1_000_000_000_000,
        sortOrder: 0
      },
      {
        deviceId: "visual-offline",
        hostname: "视觉验收离线设备",
        os: "linux",
        agentVersion: null,
        agentChannel: null,
        status: "offline",
        lastSeenAt: "2026-09-12T19:42:00.000Z",
        cpuUsagePercent: null,
        gpuUsagePercent: null,
        gpuMemoryUsagePercent: null,
        memoryUsagePercent: null,
        diskUsagePercent: null,
        sortOrder: 1
      }
    ];
    const selectedDeviceId = request.selectedDeviceId !== undefined
      ? request.selectedDeviceId
      : this.selectedDeviceId && devices.some((device) => device.deviceId === this.selectedDeviceId)
        ? this.selectedDeviceId
        : devices[0].deviceId;
    this.selectedDeviceId = selectedDeviceId;
    const generatedAt = "2026-09-13T10:00:00.000Z";
    return {
      generatedAt,
      source: "live",
      cache: { available: false, savedAt: null, ageSeconds: null },
      session: { authenticated: true, accessKeyConfigured: true },
      localBackend: this.visualFixtureBackend(),
      devices,
      selectedDeviceId,
      metrics: null,
      overviewMetrics: null,
      trafficCalendar: null,
      update: { available: false, currentVersion: currentDesktopVersion(), currentChannel: "test", latestVersion: currentDesktopVersion(), latestChannel: "test", releaseTag: null, releaseUrl: null, notesUrl: null, publishedAt: null, assetName: null, assetUrl: null, assetSize: null, sha256: null, installMode: "none", platform: desktopUpdatePlatform(), arch: process.arch },
      startup: this.startup
    };
  }

  /**
   * A representative local Agent for the visual fixture.
   *
   * `localBackend: null` made the "本机 Agent" page render its "not started"
   * empty state, so the desktop-only diagnostic surface had no visual evidence
   * and the smoke test could not assert it. Every diagnostic field is populated
   * with a plausible Windows install; the values carry no credential, matching
   * the redacted shape the renderer actually receives.
   */
  private visualFixtureBackend(): NonNullable<DesktopSnapshot["localBackend"]> {
    const configDir = "C:\\Users\\visual\\AppData\\Roaming\\guanlan";
    return {
      running: true,
      backendStartedAt: "2026-09-13T09:40:00.000Z",
      frontendParentPid: 8124,
      childStartedAt: "2026-09-13T09:40:04.000Z",
      connectionStatus: "已连接",
      lastChildLog: "[collector] sampled cpu=28% mem=48% disks=3 fans=2",
      lastUploadAt: "2026-09-13T09:59:30.000Z",
      lastCloudSyncAt: "2026-09-13T09:55:00.000Z",
      cloudConfigPending: false,
      lastDetectAt: "2026-09-13T09:41:00.000Z",
      lastExitAt: "2026-09-13T09:38:00.000Z",
      lastRestartAt: "2026-09-13T09:40:04.000Z",
      restartCount: 1,
      lastExitCode: 0,
      autoRestartPending: false,
      effectiveUploadIntervalSeconds: 30,
      lastIssueCategory: "network",
      lastIssueDetail: "中枢连接短暂中断，已自动恢复。",
      lastIssueAt: "2026-09-13T09:45:00.000Z",
      lastIssueCount: 1,
      lastIssueRecoveredAt: "2026-09-13T09:46:00.000Z",
      configPath: `${configDir}\\agent-ui.config.json`,
      configFileExists: true,
      syncStatePath: `${configDir}\\agent-ui.sync-state.json`,
      syncStateFileExists: true,
      diagnosticsPath: `${configDir}\\agent-ui.backend.log`,
      diagnosticsFileExists: true,
      pendingStatePath: `${configDir}\\agent-ui.pending.jsonl`,
      pendingStateFileExists: false,
      pendingSampleCount: 0,
      pendingBytes: 0,
      config: {
        configVersion: 1,
        connection: {
          serverUrl: "https://hub.example.com",
          secretConfigured: true,
          deviceId: "visual-host",
          hostname: "视觉验收主机"
        },
        sampling: { normalIntervalSeconds: 30, slowIntervalSeconds: 120 },
        enabledMetrics: ["cpuUsage", "memoryUsage", "diskUsage"],
        enabledDeviceIds: {},
        instanceMetricConfig: {},
        probeSelections: [],
        cloudSyncEnabled: true,
        dataRecordingEnabled: true,
        autoRestartCollector: true,
        autoStartCollector: true
      },
      supportedProbePlans: [],
      detectedTargets: [],
      temperatureSources: [],
      temperatureSensorBackends: [],
      agentMode: "service"
    };
  }

  private async readTrafficCalendar(deviceId: string, signal?: AbortSignal): Promise<DesktopSnapshot["trafficCalendar"]> {
    const key = [this.hub.cacheScope, deviceId, this.trafficMode, this.trafficAnchor].join("\u001f");
    const cached = this.trafficCalendarCache;
    if (cached?.key === key && Date.now() - cached.savedAt < TRAFFIC_CALENDAR_CACHE_TTL_MS) {
      return cached.value;
    }

    const value = await this.hub.getTrafficCalendar(deviceId, this.trafficMode, this.trafficAnchor, signal);
    if (!signal?.aborted) this.trafficCalendarCache = { key, value, savedAt: Date.now() };
    return value;
  }

  private createSnapshot(source: "live" | "empty", live: LiveData, cached: DesktopSnapshot | null): DesktopSnapshot {
    const now = new Date().toISOString();
    const cachedRemote = !live.authenticated ? cached : null;
    const usingCachedRemote = Boolean(cachedRemote && live.devices.length === 0 && live.metrics === null && live.trafficCalendar === null);
    const snapshot: DesktopSnapshot = {
      generatedAt: now,
      source: usingCachedRemote ? "cache" : source,
      cache: cacheState(cached),
      session: {
        authenticated: live.authenticated,
        accessKeyConfigured: this.hub.isConfigured
      },
      localBackend: live.localBackend,
      devices: usingCachedRemote ? cachedRemote?.devices ?? [] : live.devices,
      selectedDeviceId: usingCachedRemote ? cachedRemote?.selectedDeviceId ?? live.selectedDeviceId : live.selectedDeviceId,
      metrics: usingCachedRemote ? cachedRemote?.metrics ?? null : live.metrics,
      overviewMetrics: usingCachedRemote ? cachedRemote?.overviewMetrics ?? null : live.overviewMetrics,
      trafficCalendar: usingCachedRemote ? cachedRemote?.trafficCalendar ?? null : live.trafficCalendar,
      update: this.updateInfo,
      startup: this.startup
    };
    return snapshot;
  }

  private asCachedSnapshot(cached: DesktopSnapshot, error?: unknown, request = this.request): DesktopSnapshot {
    const selectedDeviceId = request.selectedDeviceId !== undefined ? request.selectedDeviceId : this.selectedDeviceId ?? cached.selectedDeviceId;
    const metricWindow = request.metricWindow ?? this.metricWindow;
    const calendarMatches = cached.selectedDeviceId === selectedDeviceId
      && (!request.trafficMode || cached.trafficCalendar?.mode === request.trafficMode)
      && (!request.trafficAnchor || cached.trafficCalendar?.anchor === request.trafficAnchor);
    return {
      ...cached,
      selectedDeviceId,
      metrics: cached.metrics?.device.deviceId === selectedDeviceId && cached.metrics.window === metricWindow ? cached.metrics : null,
      overviewMetrics: cached.overviewMetrics?.window === metricWindow ? cached.overviewMetrics : null,
      trafficCalendar: calendarMatches ? cached.trafficCalendar : null,
      // Keep the timestamp of the last successful live snapshot. The renderer
      // uses cache.savedAt for the cache age and must not confuse the moment
      // this fallback was rendered with the moment telemetry was collected.
      generatedAt: cached.generatedAt,
      source: "cache",
      cache: cacheState(cached),
      session: {
        authenticated: false,
        accessKeyConfigured: this.hub.isConfigured
      },
      update: error ? null : cached.update,
      startup: this.startup
    };
  }

  private emptySnapshot(_error?: unknown): DesktopSnapshot {
    return {
      generatedAt: new Date().toISOString(),
      source: "empty",
      cache: { available: false, savedAt: null, ageSeconds: null },
      session: { authenticated: false, accessKeyConfigured: this.hub.isConfigured },
      localBackend: null,
      devices: [],
      selectedDeviceId: null,
      metrics: null,
      overviewMetrics: null,
      trafficCalendar: null,
      update: { currentVersion: currentDesktopVersion(), currentChannel: "test", platform: desktopUpdatePlatform(), arch: process.arch, available: false, latestVersion: null, latestChannel: null, releaseTag: null, releaseUrl: null, notesUrl: null, publishedAt: null, assetName: null, assetUrl: null, assetSize: null, sha256: null, installMode: "none", message: "local_backend_unavailable" },
      startup: this.startup
    };
  }

  private applyRequest(request: DesktopSnapshotRequest): boolean {
    this.request = mergeSnapshotRequests(this.request, request);
    let changed = false;
    if (request.metricWindow && request.metricWindow !== this.metricWindow) {
      this.metricWindow = request.metricWindow;
      changed = true;
    }
    if (request.selectedDeviceId !== undefined && request.selectedDeviceId !== this.selectedDeviceId) {
      this.selectedDeviceId = request.selectedDeviceId;
      this.trafficCalendarCache = null;
      changed = true;
    }
    if (request.trafficMode && request.trafficMode !== this.trafficMode) {
      this.trafficMode = request.trafficMode;
      this.trafficCalendarCache = null;
      changed = true;
    }
    if (request.trafficAnchor && request.trafficAnchor !== this.trafficAnchor) {
      this.trafficAnchor = request.trafficAnchor;
      this.trafficCalendarCache = null;
      changed = true;
    }
    return changed;
  }

  private hasRequestChanges(request: DesktopSnapshotRequest): boolean {
    return (request.metricWindow !== undefined && request.metricWindow !== this.metricWindow)
      || (request.selectedDeviceId !== undefined && request.selectedDeviceId !== this.selectedDeviceId)
      || (request.trafficMode !== undefined && request.trafficMode !== this.trafficMode)
      || (request.trafficAnchor !== undefined && request.trafficAnchor !== this.trafficAnchor)
      || (request.networkMode !== undefined && request.networkMode !== this.request.networkMode)
      || (request.include !== undefined && JSON.stringify(request.include) !== JSON.stringify(this.request.include));
  }

  private notify(snapshot: DesktopSnapshot): void {
    for (const listener of this.listeners) listener(snapshot);
  }
}

function mergeSnapshotRequests(
  current: DesktopSnapshotRequest | null,
  next: DesktopSnapshotRequest
): DesktopSnapshotRequest {
  const merged: DesktopSnapshotRequest = { ...(current ?? {}) };
  if (next.metricWindow !== undefined) merged.metricWindow = next.metricWindow;
  if (next.selectedDeviceId !== undefined) merged.selectedDeviceId = next.selectedDeviceId;
  if (next.trafficMode !== undefined) merged.trafficMode = next.trafficMode;
  if (next.trafficAnchor !== undefined) merged.trafficAnchor = next.trafficAnchor;
  if (next.preferCache !== undefined) merged.preferCache = next.preferCache;
  if (next.include !== undefined) merged.include = next.include;
  if (next.networkMode !== undefined) merged.networkMode = next.networkMode;
  if (next.background !== undefined) merged.background = next.background;
  if (next.checkUpdates !== undefined) merged.checkUpdates = next.checkUpdates;
  return merged;
}

function isHubDenied(error: unknown): boolean { return error instanceof Error && /^hub_(?:401|403):/.test(error.message); }

function redactBackendState(state: RawAgentBackendState): DesktopAgentBackendState {
  const secret = state.config.connection.secret.trim();
  const config = { ...state.config } as unknown as DesktopAgentBackendState["config"] & Record<string, unknown>;
  delete config.virtualization;
  const scrub = (value?: string) => {
    if (!value || !secret) return value;
    return value.split(secret).join("[redacted]");
  };
  const { secret: _secret, ...connection } = state.config.connection;
  return {
    ...state,
    lastChildLog: scrub(state.lastChildLog),
    lastUploadError: scrub(state.lastUploadError),
    lastCloudSyncError: scrub(state.lastCloudSyncError),
    lastIssueDetail: scrub(state.lastIssueDetail),
    config: {
      ...config,
      configVersion: state.config.configVersion ?? 1,
      cloudSyncEnabled: state.config.cloudSyncEnabled ?? true,
      dataRecordingEnabled: state.config.dataRecordingEnabled ?? true,
      autoRestartCollector: state.config.autoRestartCollector ?? true,
      autoStartCollector: state.config.autoStartCollector ?? false,
      enabledMetrics: state.config.enabledMetrics ?? [],
      enabledDeviceIds: state.config.enabledDeviceIds ?? {},
      instanceMetricConfig: state.config.instanceMetricConfig ?? {},
      probeSelections: state.config.probeSelections ?? [],
      connection: {
        ...connection,
        secretConfigured: Boolean(secret)
      }
    },
    // Older bundled Agent builds may omit these collections or return null
    // while hardware detection has not run yet. Keep the renderer contract
    // stable so settings never fail during the first paint.
    supportedProbePlans: Array.isArray(state.supportedProbePlans)
      ? state.supportedProbePlans.map((plan) => ({
        ...plan,
        providers: Array.isArray(plan.providers) ? plan.providers : []
      }))
      : [],
    detectedTargets: Array.isArray(state.detectedTargets)
      ? state.detectedTargets.map((group) => ({
        ...group,
        instances: Array.isArray(group.instances) ? group.instances : []
      }))
      : [],
    temperatureSources: Array.isArray(state.temperatureSources) ? state.temperatureSources : [],
    temperatureSensorBackends: Array.isArray(state.temperatureSensorBackends) ? state.temperatureSensorBackends : [],
    temperatureProbeError: scrub(state.temperatureProbeError),
    agentMode: state.agentMode ?? "child"
  };
}

function cacheState(snapshot: DesktopSnapshot | null): DesktopSnapshot["cache"] {
  if (!snapshot) return { available: false, savedAt: null, ageSeconds: null };
  const savedAt = snapshot.generatedAt;
  const timestamp = Date.parse(savedAt);
  return {
    available: Number.isFinite(timestamp),
    savedAt,
    ageSeconds: Number.isFinite(timestamp) ? Math.max(0, Math.floor((Date.now() - timestamp) / 1000)) : null
  };
}

function currentDesktopVersion(): string {
  return process.env.DSC_VERSION?.trim() || app.getVersion();
}
