import type {
  DesktopAgentControlAction,
  DesktopConfigPatch,
  ConsoleSnapshot,
  DesktopRuntimeProfile,
  DesktopStartupSettings,
  DeviceSummary,
  MetricWindow,
  TrafficCalendarMode
} from "@dsc/shared";
import type { ConsoleAdapter, WindowState } from "../../services/adapter";
import type { InteractionScaleSetting, PointerType } from "../../helpers/density";
import type { ResponsiveTier, ScreenOrientation } from "../../helpers/layout";
import type { SettingsSection, WorkspaceRoute } from "../routes";
import type { WebLayoutPreference } from "../../helpers/presentation";
import type { HealthThresholds } from "../health";
import type { NetworkMode } from "../../helpers/networkPolicy";

/**
 * Outcome of the desktop "save and connect" action. `saved-unauthenticated`
 * means the address is on disk but the Hub did not accept the credential.
 */
export type HubConnectionSaveResult = "connected" | "saved-unauthenticated" | "failed";

export interface WorkspaceContextValue {
  route: WorkspaceRoute;
  navigate: (route: WorkspaceRoute) => void;
  openSettings: (section?: SettingsSection) => void;
  closeSettings: () => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  snapshot: ConsoleSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  mutationPending: boolean;
  error: string | null;
  notice: { tone: "success" | "error" | "info"; text: string } | null;
  allDevices: DeviceSummary[];
  devices: DeviceSummary[];
  selectedDevice: DeviceSummary | null;
  metricsWindow: MetricWindow;
  setMetricsWindow: (window: MetricWindow) => void;
  trafficMode: TrafficCalendarMode;
  setTrafficMode: (mode: TrafficCalendarMode) => void;
  trafficAnchor: string;
  shiftTrafficAnchor: (direction: -1 | 1) => void;
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  commandOpen: boolean;
  setCommandOpen: (open: boolean) => void;
  theme: "system" | "light" | "dark";
  setTheme: (theme: "system" | "light" | "dark") => void;
  /**
   * `theme` resolved against the operating system, in exactly one place.
   * Consumers that need a concrete light/dark choice read this instead of running
   * their own `prefers-color-scheme` listener.
   */
  resolvedTheme: "light" | "dark";
  webLayout: WebLayoutPreference;
  setWebLayout: (layout: WebLayoutPreference) => void;
  density: InteractionScaleSetting;
  setDensity: (density: InteractionScaleSetting) => void;
  /** Resource thresholds every surface judges device health against. */
  healthThresholds: HealthThresholds;
  setHealthThresholds: (thresholds: HealthThresholds) => void;
  refreshInterval: 5 | 10 | 30;
  networkMode: NetworkMode;
  setNetworkMode: (mode: NetworkMode) => void;
  setRefreshInterval: (interval: 5 | 10 | 30) => void;
  refresh: (options?: { checkUpdates?: boolean }) => Promise<void>;
  updateLocalConfig: (patch: DesktopConfigPatch) => Promise<boolean>;
  controlAgent: (action: DesktopAgentControlAction) => Promise<boolean>;
  saveHubConnection: (serverUrl: string, accessKey: string) => Promise<HubConnectionSaveResult>;
  updateStartupSettings: (settings: Partial<DesktopStartupSettings>) => Promise<boolean>;
  cloudPush: () => Promise<boolean>;
  saveFanNote: (deviceId: string, fanId: string, note: string) => Promise<boolean>;
  deleteInstance: (deviceId: string) => Promise<boolean>;
  /** Present when the active shell implements the admin rename endpoint. */
  renameInstance?: (deviceId: string, nextDeviceId: string) => Promise<boolean>;
  reorderInstances: (deviceIds: string[]) => Promise<boolean>;
  updateDeviceGroup: (deviceIds: string[], group: string | null) => Promise<boolean>;
  syncDeviceGroupMembers: (
    assignDeviceIds: string[],
    group: string | null,
    removeDeviceIds: string[]
  ) => Promise<boolean>;
  minimizeWindow: () => Promise<void>;
  toggleMaximizeWindow: () => Promise<boolean>;
  closeWindow: () => Promise<void>;
  adapterDragStart: (screenX: number, screenY: number) => void;
  adapterDragMove: (screenX: number, screenY: number) => void;
  adapterDragEnd: () => void;
  login: (accessKey: string) => Promise<boolean>;
  logout: () => Promise<void>;
  disconnectAgent: () => Promise<boolean>;
  openExternal: (url: string) => Promise<void>;
  alerts?: ConsoleAdapter["alerts"];
  alertAdmin?: ConsoleAdapter["alertAdmin"];
  capabilities: ConsoleAdapter["capabilities"];
  orientation: "portrait" | "landscape";
  isTouch: boolean;
  inputMode: PointerType;
  layoutTier: ResponsiveTier;
  runtimeProfile: DesktopRuntimeProfile;
  lowResourceMode: boolean;
  chartPointLimit: number;
  /** Native window chrome state; the web shell reports the fallback (never maximized). */
  windowState: WindowState;
}

export function getStoredTheme(): "system" | "light" | "dark" {
  const value = typeof window === "undefined" ? "system" : localStorage.getItem("dsc-theme");
  return value === "light" || value === "dark" ? value : "system";
}

export function getStoredDensity(): InteractionScaleSetting {
  const value = typeof window === "undefined" ? "auto" : localStorage.getItem("dsc-density");
  return value === "compact" || value === "touch" || value === "comfortable" ? value : "auto";
}

export function getStoredRefreshInterval(): 5 | 10 | 30 {
  const value = typeof window === "undefined" ? "10" : localStorage.getItem("dsc-refresh-interval");
  return value === "5" || value === "30" ? Number(value) as 5 | 30 : 10;
}

/**
 * Turn a transport or bridge failure code into something a user can act on.
 *
 * Every message states the fact first and the next step second, and none of
 * them exceeds one sentence: the previous set mixed commands ("请输入中枢地址")
 * with descriptions ("中枢地址无效") at wildly different lengths, so two
 * failures that needed the same action read as three different problems.
 */
export function formatWorkspaceError(error: unknown, fallback: string): string {
  const structuredCode = typeof error === "object" && error !== null && "code" in error
    && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code.trim().toLowerCase()
    : "";
  const structuredStatus = typeof error === "object" && error !== null && "status" in error
    && typeof (error as { status?: unknown }).status === "number"
    ? String((error as { status: number }).status)
    : "";
  const rawMessage = error instanceof Error && error.message ? error.message.trim().toLowerCase() : "";
  if (structuredCode || rawMessage || structuredStatus) {
    const messages: Record<string, string> = {
      hub_server_url_invalid: "中枢地址无效。请使用以 http:// 或 https:// 开头的完整地址。",
      hub_server_url_missing: "还没有配置中枢地址。请在连接页填写中枢地址。",
      hub_server_url_required: "缺少中枢地址。请输入完整地址，例如 http://服务器IP:38472。",
      hub_access_key_required: "缺少访问密钥。请输入中枢的访问密钥。",
      access_key_required: "缺少访问密钥。请输入中枢的访问密钥。",
      hub_address_saved_login_failed: "中枢地址已保存，但认证未通过。请核对访问密钥与中枢服务状态后重试。",
      hub_login_required: "当前连接尚未认证。请在连接页重新连接中枢。",
      login_failed: "访问密钥不正确。请核对后重新输入。",
      unauthorized: "当前会话已失效。请重新认证后再操作。",
      invalid_group_name: "分组名称不可用（不能使用保留名称或控制字符），请更换名称后重试。",
      invalid_group_payload: "分组请求参数无效。请刷新列表后重试。",
      invalid_reorder_payload: "设备排序请求无效。请刷新列表后重试。",
      invalid_device_id: "设备 ID 格式无效。请检查输入后重试。",
      device_id_conflict: "目标设备 ID 已存在（含历史残留记录），请更换其他 ID。",
      device_online: "设备当前在线，请先停止该设备的 Agent 上报后再重命名 ID。",
      device_not_found: "所选设备已不存在或已被移除。请刷新设备列表后重试。",
      request_timeout: "请求超时。请检查网络后重试。",
      request_cancelled: "请求已取消。请重试。",
      local_agent_unavailable: "本机 Agent 当前不可用。请先在设置里启动服务。",
      cloud_push_unavailable: "当前环境不支持同步到中枢。请在桌面端执行同步。",
      desktop_bridge_unavailable: "桌面桥接暂不可用。请重新打开观澜后重试。",
      // The fallback adapter used before the preload bridge answers; users only
      // ever saw the generic fallback text, which named no cause at all.
      desktop_bridge_not_ready: "桌面桥接尚未就绪。请稍候几秒，或重新打开观澜。",
      startup_settings_unavailable: "当前环境不支持修改启动设置。请在桌面端修改。"
    };
    if (structuredCode && messages[structuredCode]) return messages[structuredCode];
    if (rawMessage && messages[rawMessage]) return messages[rawMessage];
    // IPC wraps a rejection as "Error invoking remote method …: Error: <code>",
    // so the address-saved outcome also has to match by substring.
    if (rawMessage.includes("hub_address_saved_login_failed")) return messages.hub_address_saved_login_failed;
    for (const key of ["invalid_group_name", "invalid_group_payload", "device_not_found", "invalid_reorder_payload"] as const) {
      if (rawMessage.includes(key)) return messages[key];
    }
    const status = structuredStatus
      || rawMessage.match(/(?:hub_|agent_backend_|api_error:)(401|403|404|408|429|500|502|503|504)(?::|$)/)?.[1];
    if (status === "401" || status === "403") return "认证未被接受。请检查访问密钥或重新完成当前会话认证。";
    if (status === "404") return "找不到目标资源或服务。请刷新列表或核对中枢地址。";
    if (["408", "504"].includes(status ?? "")) return "服务响应超时。请检查网络后重试。";
    if (status === "429") return "操作过于频繁。请稍候再试。";
    if (["500", "502", "503"].includes(status ?? "")) return "服务暂时不可用。请稍后重试。";
    if (rawMessage.includes("timeout") || rawMessage.includes("timed out")) return "请求超时。请检查网络后重试。";
    if (rawMessage.includes("network") || rawMessage.includes("fetch") || rawMessage.includes("failed to fetch")) return "网络连接失败。请检查网络与中枢地址后重试。";
    return fallback;
  }
  return fallback;
}

/**
 * True when a save rejected because the Hub did not accept the credential
 * after the address had already been persisted. Electron wraps the IPC
 * rejection message, so the code is matched by substring.
 */
export function isHubAddressSavedLoginFailure(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes("hub_address_saved_login_failed");
}
