import { app, BrowserWindow, ipcMain, nativeTheme } from "electron";
import type {
  DesktopAgentControlAction,
  DesktopConfigPatch,
  DesktopWindowState,
  MetricWindow,
  DesktopSnapshotRequest,
  DesktopStartupSettings,
  TrafficCalendarMode
} from "@dsc/shared";
import { DesktopController } from "./controller.js";
import { IPC_CHANNELS } from "../ipc-contract.js";
import {
  MIN_WINDOWS_MATERIAL_BUILD,
  resolveWindowMaterial,
  type WindowMaterialCapabilities
} from "../window-material.js";
import { getDesktopRuntimeProfile } from "./runtime-profile.js";
import { isTrustedRendererUrl } from "./renderer-security.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rendererRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../renderer");

export function registerIpc(
  controller: DesktopController,
  getWindow: () => BrowserWindow | null,
  markQuitting: () => void,
  gpuFallbackActive: boolean
): void {
  const windowDragOffsets = new Map<number, { x: number; y: number }>();

  const handle = (channel: string, handler: IpcHandler) => {
    ipcMain.handle(channel, (event, ...args) => {
      assertTrustedIpcSender(event, getWindow);
      return handler(event, ...args);
    });
  };

  handle(IPC_CHANNELS.getSnapshot, (_event, request?: DesktopSnapshotRequest) => controller.getSnapshot(asSnapshotRequest(request)));
  handle(IPC_CHANNELS.cancelSnapshot, () => controller.cancelSnapshot());
  // Dispatch a fixed set of operations. Never accept renderer-supplied URLs,
  // method names for property lookup, credentials or arbitrary request bodies.
  handle(IPC_CHANNELS.alerts, (_event, operation: unknown, arg: unknown, action: unknown, revision: unknown) => {
    if (!isWindowVisible(getWindow)) throw new Error("alert_view_hidden");
    const alerts = controller.bridge.alerts!;
    if (operation === "capabilities") return alerts.getCapabilities();
    if (operation === "summary") return alerts.getSummary();
    if (operation === "list") {
      const fields = ["status", "severity", "service", "environment", "deviceId", "sourceId", "acknowledged", "silenced", "limit", "cursor"];
      if (!arg || typeof arg !== "object" || Array.isArray(arg)) throw new Error("invalid_alert_query");
      const query: Record<string, string> = {};
      for (const [key, value] of Object.entries(arg)) {
        if (!fields.includes(key) || typeof value !== "string" || value.length > 4096) throw new Error("invalid_alert_query");
        query[key] = value;
      }
      return alerts.listIncidents(query);
    }
    if (typeof arg !== "string" || !/^[a-f0-9-]{36}$/i.test(arg)) throw new Error("invalid_incident");
    if (operation === "detail") return alerts.getIncident(arg);
    if (operation === "events") return alerts.getTimeline(arg);
    if (operation === "act" && (action === "ack" || action === "unack" || action === "silence" || action === "resolve")
      && typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0) {
      return alerts.act(arg, action, revision);
    }
    throw new Error("invalid_alert_operation");
  });
  handle(IPC_CHANNELS.getLiveConnection, (_event, deviceId: unknown) => {
    if (!isWindowVisible(getWindow)) throw new Error("live_view_hidden");
    return controller.bridge.live!.getLiveConnection(asString(deviceId, "device_id"));
  });
  handle(IPC_CHANNELS.readLive, (_event, deviceId: unknown, topic: unknown) => {
    if (!isWindowVisible(getWindow)) throw new Error("live_view_hidden");
    if (topic !== "metrics" && topic !== "processes" && topic !== "docker") throw new Error("invalid_live_topic");
    return controller.bridge.live!.readLive(asString(deviceId, "device_id"), topic);
  });
  handle(IPC_CHANNELS.resetLiveCredentials, (_event, deviceId: unknown) => {
    if (!isWindowVisible(getWindow)) throw new Error("live_view_hidden");
    return controller.bridge.live!.resetLiveCredentials!(asString(deviceId, "device_id"));
  });
  handle(IPC_CHANNELS.refresh, (_event, request?: DesktopSnapshotRequest) => {
    const snapshotRequest = asSnapshotRequest(request);
    // With the window hidden the renderer may still be polling (Electron does not
    // always report a hidden window as document.hidden). Answer from the current
    // snapshot instead of driving a full hub round trip for a view nobody sees;
    // the show handler in main refreshes immediately when the window returns.
    if (!isWindowVisible(getWindow)) { controller.cancelSnapshot?.(); return controller.getSnapshot(snapshotRequest, false); }
    return controller.refresh(snapshotRequest, Boolean(snapshotRequest.checkUpdates));
  });
  handle(IPC_CHANNELS.updateLocalConfig, (_event, patch: DesktopConfigPatch) => controller.updateLocalConfig(asConfigPatch(patch)));
  handle(IPC_CHANNELS.controlAgent, (_event, action: DesktopAgentControlAction) => controller.controlAgent(asControlAction(action)));
  handle(IPC_CHANNELS.saveHubConnection, (_event, serverUrl: string, accessKey: string) => controller.saveHubConnection(asString(serverUrl, "server_url"), asString(accessKey, "access_key")));
  handle(IPC_CHANNELS.login, (_event, accessKey: string) => controller.login(asString(accessKey, "access_key")));
  handle(IPC_CHANNELS.logout, () => controller.logout());
  handle(IPC_CHANNELS.disconnectAgent, () => controller.disconnectAgent());
  handle(IPC_CHANNELS.cloudPush, () => controller.cloudPush());
  handle(IPC_CHANNELS.saveFanNote, (_event, deviceId: string, fanId: string, note: string) => controller.saveFanNote(asString(deviceId, "device_id"), asString(fanId, "fan_id"), asString(note, "fan_note")));
  handle(IPC_CHANNELS.deleteInstance, (_event, deviceId: string) => controller.deleteInstance(asString(deviceId, "device_id")));
  handle(IPC_CHANNELS.renameInstance, (_event, deviceId: string, nextDeviceId: string) => controller.renameInstance(asString(deviceId, "device_id"), asString(nextDeviceId, "next_device_id")));
  handle(IPC_CHANNELS.reorderInstances, (_event, deviceIds: unknown) => controller.reorderInstances(asStringArray(deviceIds, "device_ids")));
  handle(IPC_CHANNELS.updateDeviceGroup, (_event, deviceIds: unknown, group: unknown) => controller.updateDeviceGroup(asStringArray(deviceIds, "device_ids"), asNullableString(group, "device_group")));
  handle(IPC_CHANNELS.updateStartupSettings, (_event, settings) => controller.updateStartupSettings(asStartupSettings(settings)));
  handle(IPC_CHANNELS.openExternal, (_event, url: string) => controller.openExternal(asString(url, "external_url")));
  handle(IPC_CHANNELS.getRuntimeProfile, () => getDesktopRuntimeProfile(gpuFallbackActive));
  handle(IPC_CHANNELS.getWindowMaterialCapabilities, () => getWindowMaterialCapabilities(getWindow(), gpuFallbackActive));
  handle(IPC_CHANNELS.getWindowState, () => readWindowState(getWindow()));
  handle(IPC_CHANNELS.windowMinimize, () => {
    getWindow()?.minimize();
  });
  handle(IPC_CHANNELS.windowToggleMaximize, () => {
    const window = getWindow();
    if (!window || window.isDestroyed()) return false;
    // Report the intended state, not `isMaximized()` read straight after the
    // call: on Windows the restored/maximized flag is not settled synchronously,
    // so the renderer's toggle icon could disagree with the real window until the
    // next unrelated click.
    if (window.isMaximized()) {
      window.unmaximize();
      return false;
    }
    window.maximize();
    return true;
  });
  ipcMain.on(IPC_CHANNELS.windowDragStart, (event, screenX: unknown, screenY: unknown) => {
    if (!isTrustedIpcSender(event, getWindow)) return;
    windowDragOffsets.delete(event.sender.id);
    if (!isFiniteScreenCoordinate(screenX) || !isFiniteScreenCoordinate(screenY)) return;
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed() || window.isMaximized()) return;
    const [windowX, windowY] = window.getPosition();
    windowDragOffsets.set(event.sender.id, { x: screenX - windowX, y: screenY - windowY });
  });
  ipcMain.on(IPC_CHANNELS.windowDragMove, (event, screenX: unknown, screenY: unknown) => {
    if (!isTrustedIpcSender(event, getWindow)) return;
    if (!isFiniteScreenCoordinate(screenX) || !isFiniteScreenCoordinate(screenY)) return;
    const offset = windowDragOffsets.get(event.sender.id);
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!offset || !window || window.isDestroyed() || window.isMaximized()) return;
    window.setPosition(Math.round(screenX - offset.x), Math.round(screenY - offset.y));
  });
  ipcMain.on(IPC_CHANNELS.windowDragEnd, (event) => {
    if (!isTrustedIpcSender(event, getWindow)) return;
    windowDragOffsets.delete(event.sender.id);
  });
  handle(IPC_CHANNELS.windowClose, () => {
    getWindow()?.close();
  });
  handle(IPC_CHANNELS.exit, async () => {
    markQuitting();
    await controller.shutdown();
    app.quit();
  });

  controller.subscribe((snapshot) => {
    // A tray-resident window must not keep paying for a renderer that nobody can
    // see. Every pushed snapshot re-renders the whole console, including the
    // chart tiles, so pushing to a hidden or minimized window is pure waste. The
    // renderer re-reads on the way back up (see the show handler in main).
    if (!isWindowVisible(getWindow)) return;
    getWindow()?.webContents.send(IPC_CHANNELS.snapshot, snapshot);
  });
}

/**
 * Forward native window-state changes so the caption buttons never have to guess.
 *
 * Called from `createWindow` once the window exists — not from `registerIpc`,
 * which runs before the first window is created and would therefore attach
 * nothing. The user can maximize, restore, snap, or enter fullscreen from the
 * taskbar, a keyboard shortcut, or a window-manager gesture; none of those route
 * through the renderer's toggle handler, so the host has to push. The window's
 * own `closed` event detaches the listeners.
 *
 * Guarded on `typeof window.on` because the IPC surface is exercised with window
 * stubs in the performance regression suite.
 */
export function forwardWindowStateEvents(window: BrowserWindow | null | undefined): void {
  if (!window || typeof window.on !== "function") return;
  const emitWindowState = () => {
    if (window.isDestroyed()) return;
    window.webContents.send(IPC_CHANNELS.windowStateChanged, readWindowState(window));
  };
  window.on("maximize", emitWindowState);
  window.on("unmaximize", emitWindowState);
  window.on("enter-full-screen", emitWindowState);
  window.on("leave-full-screen", emitWindowState);
  window.once("closed", () => {
    window.removeListener("maximize", emitWindowState);
    window.removeListener("unmaximize", emitWindowState);
    window.removeListener("enter-full-screen", emitWindowState);
    window.removeListener("leave-full-screen", emitWindowState);
  });
}

function readWindowState(window: BrowserWindow | null): DesktopWindowState {
  if (!window || window.isDestroyed()) return { maximized: false, fullscreen: false };
  return {
    maximized: window.isMaximized(),
    fullscreen: window.isFullScreen()
  };
}

/**
 * Whether the console window is on screen and worth refreshing.
 *
 * A minimized or hidden window is not being read, and refreshing it costs a hub
 * round trip plus a full re-render of the chart tiles. A missing window counts as
 * not worth refreshing.
 */
function isWindowVisible(getWindow: () => BrowserWindow | null): boolean {
  const window = getWindow();
  if (!window || window.isDestroyed()) return false;
  if (window.isMinimized()) return false;
  return window.isVisible();
}

type IpcHandler = (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown;

function assertTrustedIpcSender(
  event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  getWindow: () => BrowserWindow | null
): void {
  const window = getWindow();
  if (!window || window.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== window) {
    throw new Error("untrusted_ipc_sender");
  }
  const devServerUrl = process.env.DSC_DEV_SERVER_URL ?? process.env.VITE_DEV_SERVER_URL;
  const senderUrl = "senderFrame" in event && event.senderFrame ? event.senderFrame.url : event.sender.getURL();
  if (!isTrustedRendererUrl(senderUrl, rendererRoot, devServerUrl)) {
    throw new Error("untrusted_ipc_origin");
  }
}

function isTrustedIpcSender(
  event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  getWindow: () => BrowserWindow | null
): boolean {
  try {
    assertTrustedIpcSender(event, getWindow);
    return true;
  } catch {
    return false;
  }
}

function isFiniteScreenCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function getWindowsBuild(): number | null {
  const electronProcess = process as NodeJS.Process & { getSystemVersion?: () => string };
  if (process.platform !== "win32" || typeof electronProcess.getSystemVersion !== "function") return null;
  const match = electronProcess.getSystemVersion().match(/^\d+\.\d+\.(\d+)/);
  return match ? Number(match[1]) : null;
}

function getWindowMaterialCapabilities(window: BrowserWindow | null, gpuFallbackActive: boolean): WindowMaterialCapabilities {
  const windowsBuild = getWindowsBuild();
  const prefersReducedTransparency = process.platform === "win32" && nativeTheme.prefersReducedTransparency;
  const runtimeProfile = getDesktopRuntimeProfile(gpuFallbackActive);
  const nativeMaterialSupported = Boolean(
    process.platform === "win32" &&
    windowsBuild !== null &&
    windowsBuild >= MIN_WINDOWS_MATERIAL_BUILD &&
    window &&
    !window.isDestroyed() &&
    typeof window.setBackgroundMaterial === "function" &&
    !prefersReducedTransparency
  );
  const platform = process.platform === "win32" ? "windows" : "other";
  const activeMaterial = runtimeProfile.useOpaqueWindow ? "opaque" : resolveWindowMaterial({
    platform,
    windowsBuild,
    prefersReducedTransparency,
    supportsNativeMaterial: nativeMaterialSupported
  });

  return {
    platform,
    windowsBuild,
    supportsMica: activeMaterial === "mica",
    prefersReducedTransparency,
    activeMaterial
  };
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`invalid_${field}`);
  return value;
}

function asNullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error(`invalid_${field}`);
  return value;
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`invalid_${field}`);
  return value as string[];
}

function asRecord<T extends object = Record<string, unknown>>(value: unknown): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {} as T;
  return value as T;
}

function asSnapshotRequest(value: unknown): DesktopSnapshotRequest {
  const record = asRecord(value);
  const request: DesktopSnapshotRequest = {};
  if (record.metricWindow !== undefined) request.metricWindow = asMetricWindow(record.metricWindow);
  if (record.selectedDeviceId !== undefined) {
    if (record.selectedDeviceId !== null) request.selectedDeviceId = asString(record.selectedDeviceId, "selected_device_id");
    else request.selectedDeviceId = null;
  }
  if (record.trafficMode !== undefined) request.trafficMode = asTrafficMode(record.trafficMode);
  if (record.trafficAnchor !== undefined) request.trafficAnchor = asString(record.trafficAnchor, "traffic_anchor");
  if (record.preferCache !== undefined) {
    if (typeof record.preferCache !== "boolean") throw new Error("invalid_prefer_cache");
    request.preferCache = record.preferCache;
  }
  if (record.background !== undefined) {
    if (typeof record.background !== "boolean") throw new Error("invalid_background");
    request.background = record.background;
  }
  if (record.checkUpdates !== undefined) {
    if (typeof record.checkUpdates !== "boolean") throw new Error("invalid_check_updates");
    request.checkUpdates = record.checkUpdates;
  }
  if (record.networkMode !== undefined) {
    if (!["auto", "standard", "saver"].includes(record.networkMode as string)) throw new Error("invalid_network_mode");
    request.networkMode = record.networkMode as DesktopSnapshotRequest["networkMode"];
  }
  if (record.include !== undefined) {
    if (!record.include || typeof record.include !== "object" || Array.isArray(record.include)) throw new Error("invalid_include");
    request.include = {};
    for (const key of ["deviceMetrics", "overviewMetrics", "trafficCalendar"] as const) {
      const value = (record.include as Record<string, unknown>)[key];
      if (value !== undefined && typeof value !== "boolean") throw new Error("invalid_include");
      if (typeof value === "boolean") request.include[key] = value;
    }
  }
  return request;
}

function asConfigPatch(value: unknown): DesktopConfigPatch {
  const patch = asRecord<DesktopConfigPatch>(value);
  const connection = asRecord(patch.connection);
  if ("secret" in connection) throw new Error("secret_must_use_dedicated_channel");
  return patch;
}

function asStartupSettings(value: unknown): Partial<DesktopStartupSettings> {
  const record = asRecord(value);
  const settings: Partial<DesktopStartupSettings> = {};
  for (const key of ["openAtLogin", "startMinimized"] as const) {
    const settingValue = record[key];
    if (settingValue === undefined) continue;
    if (typeof settingValue !== "boolean") throw new Error(`invalid_${key}`);
    settings[key] = settingValue;
  }
  if (record.updateChannel !== undefined) {
    if (record.updateChannel !== "stable" && record.updateChannel !== "preview") throw new Error("invalid_updateChannel");
    settings.updateChannel = record.updateChannel;
  }
  return settings;
}

function asMetricWindow(value: unknown): MetricWindow {
  const allowed: MetricWindow[] = ["1m", "5m", "15m", "1h", "6h", "24h", "1d", "7d", "1w", "30d", "1mo", "90d", "1y"];
  if (typeof value === "string" && allowed.includes(value as MetricWindow)) return value as MetricWindow;
  throw new Error("invalid_metric_window");
}

function asTrafficMode(value: unknown): TrafficCalendarMode {
  if (value === "day" || value === "week" || value === "month") return value;
  throw new Error("invalid_traffic_mode");
}

function asControlAction(value: unknown): DesktopAgentControlAction {
  if (value === "start" || value === "stop" || value === "restart" || value === "check-connection" || value === "detect-probes") return value;
  throw new Error("invalid_agent_control_action");
}
