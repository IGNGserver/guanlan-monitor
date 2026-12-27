import type {
  DesktopRendererBridge,
  ConsoleLivePort,
  DesktopSnapshot,
  DesktopSnapshotRequest,
  DesktopRuntimeProfile,
  DesktopConfigPatch,
  DesktopAgentControlAction,
  DesktopStartupSettings
} from "@dsc/shared";
import {
  createFallbackWindowMaterialCapabilities,
  type WindowMaterial,
  type WindowMaterialBridge,
  type WindowMaterialCapabilities
} from "../../window-material";
import type { WindowState } from "@dsc/console-ui";

function createFallbackRuntimeProfile(): DesktopRuntimeProfile {
  return {
    isRemoteSession: false,
    memoryPressure: "normal",
    recommendedRefreshInterval: 5,
    chartPointLimit: 240,
    useOpaqueWindow: false
  };
}

class SafeDscBridge implements DesktopRendererBridge, WindowMaterialBridge {
  get alerts() { return this.bridge?.alerts; }

  readonly live: ConsoleLivePort = {
    getLiveConnection: (deviceId) => {
      const port = this.requireBridge().live;
      if (!port) return Promise.reject(new Error("live_agent_upgrade_required"));
      return port.getLiveConnection(deviceId);
    },
    readLive: (deviceId, topic) => {
      const port = this.requireBridge().live;
      if (!port) return Promise.reject(new Error("live_agent_upgrade_required"));
      return port.readLive(deviceId, topic);
    },
    resetLiveCredentials: (deviceId) => {
      const port = this.requireBridge().live;
      if (!port?.resetLiveCredentials) return Promise.reject(new Error("live_agent_upgrade_required"));
      return port.resetLiveCredentials(deviceId);
    }
  };
  private fallbackSnapshot: DesktopSnapshot = createEmptySnapshot();

  private get bridge(): (DesktopRendererBridge & WindowMaterialBridge) | null {
    if (typeof window !== "undefined" && window.dsc) {
      return window.dsc;
    }
    return null;
  }

  /**
   * Seeded from the preload bridge when it is present. The fallback adapter is
   * only used before the bridge answers, where there is no native window to make
   * translucent, so "opaque" is the honest default rather than an assumption.
   */
  readonly initialWindowMaterial: WindowMaterial = typeof window !== "undefined" && window.dsc
    ? window.dsc.initialWindowMaterial
    : "opaque";

  async getSnapshot(request?: DesktopSnapshotRequest): Promise<DesktopSnapshot> {
    if (this.bridge) {
      return await this.bridge.getSnapshot(request);
    }
    this.fallbackSnapshot = createEmptySnapshot(request);
    return this.fallbackSnapshot;
  }

  async refresh(request?: DesktopSnapshotRequest): Promise<DesktopSnapshot> {
    if (this.bridge) {
      return await this.bridge.refresh(request);
    }
    this.fallbackSnapshot = createEmptySnapshot(request);
    return this.fallbackSnapshot;
  }

  async cancelSnapshot(): Promise<void> { await this.bridge?.cancelSnapshot?.(); }

  async updateLocalConfig(patch: DesktopConfigPatch): Promise<DesktopSnapshot> {
    return this.requireBridge().updateLocalConfig(patch);
  }

  async controlAgent(action: DesktopAgentControlAction): Promise<DesktopSnapshot> {
    return this.requireBridge().controlAgent(action);
  }

  async saveHubConnection(serverUrl: string, accessKey: string): Promise<DesktopSnapshot> {
    return this.requireBridge().saveHubConnection(serverUrl, accessKey);
  }

  async login(accessKey: string): Promise<DesktopSnapshot> {
    return this.requireBridge().login(accessKey);
  }

  async logout(): Promise<DesktopSnapshot> {
    return this.requireBridge().logout();
  }

  async disconnectAgent(): Promise<DesktopSnapshot> {
    return this.requireBridge().disconnectAgent();
  }

  async cloudPush(): Promise<DesktopSnapshot> {
    return this.requireBridge().cloudPush();
  }

  async saveFanNote(deviceId: string, fanId: string, note: string): Promise<DesktopSnapshot> {
    return this.requireBridge().saveFanNote(deviceId, fanId, note);
  }

  async deleteInstance(deviceId: string): Promise<DesktopSnapshot> {
    return this.requireBridge().deleteInstance(deviceId);
  }

  async renameInstance(deviceId: string, nextDeviceId: string): Promise<DesktopSnapshot> {
    return this.requireBridge().renameInstance(deviceId, nextDeviceId);
  }

  async reorderInstances(deviceIds: string[]): Promise<DesktopSnapshot> {
    return this.requireBridge().reorderInstances(deviceIds);
  }

  async updateDeviceGroup(deviceIds: string[], group: string | null): Promise<DesktopSnapshot> {
    return this.requireBridge().updateDeviceGroup(deviceIds, group);
  }

  async updateStartupSettings(settings: Partial<DesktopStartupSettings>): Promise<DesktopSnapshot> {
    return this.requireBridge().updateStartupSettings(settings);
  }

  async openExternal(url: string): Promise<void> {
    return this.requireBridge().openExternal(url);
  }

  async getWindowMaterialCapabilities(): Promise<WindowMaterialCapabilities> {
    const bridge = this.bridge;
    return bridge ? await bridge.getWindowMaterialCapabilities() : createFallbackWindowMaterialCapabilities();
  }

  async getRuntimeProfile(): Promise<DesktopRuntimeProfile> {
    const bridge = this.bridge;
    return bridge ? await bridge.getRuntimeProfile() : createFallbackRuntimeProfile();
  }

  async getWindowState(): Promise<WindowState> {
    const bridge = this.bridge;
    return bridge ? await bridge.getWindowState() : { maximized: false, fullscreen: false };
  }

  subscribeWindowState(listener: (state: WindowState) => void): () => void {
    return this.bridge?.subscribeWindowState(listener) ?? (() => undefined);
  }

  async windowMinimize(): Promise<void> {
    return this.requireBridge().windowMinimize();
  }

  async windowToggleMaximize(): Promise<boolean> {
    return this.requireBridge().windowToggleMaximize();
  }

  windowDragStart(screenX: number, screenY: number): void {
    this.bridge?.windowDragStart(screenX, screenY);
  }

  windowDragMove(screenX: number, screenY: number): void {
    this.bridge?.windowDragMove(screenX, screenY);
  }

  windowDragEnd(): void {
    this.bridge?.windowDragEnd();
  }

  async windowClose(): Promise<void> {
    return this.requireBridge().windowClose();
  }

  async exit(): Promise<void> {
    return this.requireBridge().exit();
  }

  subscribe(listener: (snapshot: DesktopSnapshot) => void): () => void {
    if (this.bridge) {
      return this.bridge.subscribe(listener);
    }
    return () => undefined;
  }

  private requireBridge(): DesktopRendererBridge {
    const bridge = this.bridge;
    if (!bridge) throw new Error("desktop_bridge_unavailable");
    return bridge;
  }
}

export const dscBridge = new SafeDscBridge();

function createEmptySnapshot(request?: DesktopSnapshotRequest): DesktopSnapshot {
  return {
    generatedAt: new Date().toISOString(),
    source: "empty",
    cache: { available: false, savedAt: null, ageSeconds: null },
    session: { authenticated: false, accessKeyConfigured: false },
    localBackend: null,
    devices: [],
    selectedDeviceId: request?.selectedDeviceId ?? null,
    metrics: null,
    overviewMetrics: null,
    trafficCalendar: null,
    update: null,
    startup: { openAtLogin: false, startMinimized: false }
  };
}
