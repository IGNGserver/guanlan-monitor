import type {
  DesktopAgentControlAction,
  DesktopConfigPatch,
  DesktopStartupSettings,
  DesktopRuntimeProfile,
  ConsoleSnapshot
} from "@dsc/shared";
import type { ConsoleLivePort } from "@dsc/shared";
import type { ConsoleFleetPort, ConsoleReadPort, ConsoleSessionPort } from "./ports.ts";
export { networkPolicy, pollDelay } from "../helpers/networkPolicy.ts";

export interface ConsoleCapabilities {
  canManageLocalAgent: boolean;
  canUseOfflineCache: boolean;
  canChangeStartupSettings: boolean;
  canChooseUpdateChannel?: boolean;
  canControlNativeWindow: boolean;
  canConfigureConnection: boolean;
  requiresAuthentication: boolean;
  /**
   * How a live snapshot reaches this client.
   *
   * `push` is a realtime channel (the browser console subscribes to
   * `device:update` over socket.io); `poll` is a visibility-aware timer (the
   * Electron shell refreshes through the host bridge). Both are "live" data, but
   * only the push client may claim the Hub pushes its updates ("推送更新"), so
   * every data-link label is derived from this value instead of guessing from
   * the source alone.
   */
  liveDataTransport: "push" | "poll";
}

/** Only exposed by Web. Secrets never enter snapshots or the Electron bridge. */
export interface AlertAdminPort {
  read<T>(path: string): Promise<T>;
  write<T>(path: string, method: "POST" | "PUT" | "DELETE", body: object, reauth?: string): Promise<T>;
}

export interface ConsoleAdapter extends ConsoleReadPort, ConsoleSessionPort, ConsoleFleetPort {
  readonly alerts?: import("@dsc/shared").ConsoleAlertsPort;
  readonly alertAdmin?: AlertAdminPort;
  readonly live?: ConsoleLivePort;
  readonly capabilities: ConsoleCapabilities;
  updateLocalConfig?(patch: DesktopConfigPatch): Promise<ConsoleSnapshot>;
  controlAgent?(action: DesktopAgentControlAction): Promise<ConsoleSnapshot>;
  updateStartupSettings?(settings: Partial<DesktopStartupSettings>): Promise<ConsoleSnapshot>;
  cloudPush?(): Promise<ConsoleSnapshot>;
  windowMinimize?(): Promise<void>;
  windowToggleMaximize?(): Promise<boolean>;
  windowClose?(): Promise<void>;
  windowDragStart?(screenX: number, screenY: number): void;
  windowDragMove?(screenX: number, screenY: number): void;
  windowDragEnd?(): void;
  /**
   * The native window's maximize/fullscreen state, and a subscription to
   * changes made outside the renderer (taskbar, keyboard, window manager).
   * Desktop-only; the web shell leaves both undefined.
   */
  getWindowState?(): Promise<WindowState>;
  subscribeWindowState?(listener: (state: WindowState) => void): () => void;
  getWindowMaterialCapabilities?(): Promise<WindowMaterialCapabilities>;
  /**
   * The material the native window was created with. Read synchronously so the
   * first paint uses the right token set; absent on the web shell.
   */
  readonly initialWindowMaterial?: WindowMaterial;
  getRuntimeProfile?(): Promise<DesktopRuntimeProfile>;
}

export type WindowMaterial = "opaque" | "mica";

/**
 * The native window's chrome state, pushed by the desktop host.
 *
 * The renderer cannot derive this: `isMaximized()` is not settled synchronously
 * after `maximize()` on Windows, and the user can also maximize/restore from
 * the taskbar or a window-manager shortcut without touching the app. Reading it
 * once at startup and then tracking host events is the only way the caption
 * buttons' maximize/restore glyph can agree with the real window.
 */
export interface WindowState {
  maximized: boolean;
  fullscreen: boolean;
}

export function fallbackWindowState(): WindowState {
  return { maximized: false, fullscreen: false };
}

export interface WindowMaterialCapabilities {
  platform: "windows" | "other";
  windowsBuild: number | null;
  supportsMica: boolean;
  prefersReducedTransparency: boolean;
  activeMaterial: WindowMaterial;
}

export const WEB_CAPABILITIES: ConsoleCapabilities = {
  canManageLocalAgent: false,
  canUseOfflineCache: true,
  canChangeStartupSettings: false,
  canChooseUpdateChannel: true,
  canControlNativeWindow: false,
  canConfigureConnection: false,
  requiresAuthentication: true,
  liveDataTransport: "push"
};

export const DESKTOP_CAPABILITIES: ConsoleCapabilities = {
  canManageLocalAgent: true,
  canUseOfflineCache: true,
  canChangeStartupSettings: true,
  canChooseUpdateChannel: true,
  canControlNativeWindow: true,
  canConfigureConnection: true,
  requiresAuthentication: false,
  liveDataTransport: "poll"
};

export function fallbackWindowMaterialCapabilities(): WindowMaterialCapabilities {
  return {
    platform: "other",
    windowsBuild: null,
    supportsMica: false,
    prefersReducedTransparency: false,
    activeMaterial: "opaque"
  };
}

export function fallbackRuntimeProfile(): DesktopRuntimeProfile {
  return {
    isRemoteSession: false,
    memoryPressure: "normal",
    recommendedRefreshInterval: 5,
    chartPointLimit: 240,
    useOpaqueWindow: false
  };
}

export function emptyConsoleSnapshot(): ConsoleSnapshot {
  return {
    generatedAt: new Date().toISOString(),
    source: "empty",
    cache: { available: false, savedAt: null, ageSeconds: null },
    session: { authenticated: false, accessKeyConfigured: false },
    localBackend: null,
    devices: [],
    selectedDeviceId: null,
    metrics: null,
    overviewMetrics: null,
    trafficCalendar: null,
    update: null,
    startup: { openAtLogin: false, startMinimized: false }
  };
}

/** Compatibility alias while downstream integrations migrate to ConsoleAdapter. */
export type IGuanlanDataAdapter = ConsoleAdapter;
