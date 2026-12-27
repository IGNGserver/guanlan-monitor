/**
 * The canonical settings sections are identical on every client: the same id
 * always means the same page, so a user who learned the desktop settings can
 * find their way around the browser console without re-learning names.
 *
 * `workspace`, `session` and `agent` were retired section ids. They stay
 * parseable as aliases (see `legacySettingsSections`) because bookmarks and
 * chat screenshots still carry the old hashes.
 */
export type SettingsSection =
  | "alerts"
  | "general"
  | "appearance"
  | "connections"
  | "data"
  | "shortcuts"
  | "about";

/**
 * The device views that read the device on demand instead of history. They are
 * part of the route so "this machine's processes" can be bookmarked, shared and
 * opened from the command palette; history tabs stay page state.
 */
export type DeviceLiveView = "processes" | "containers";
const deviceLiveViews = new Set<string>(["processes", "containers"]);

export type WorkspaceRoute =
  | { kind: "alerts"; incidentId?: string; deviceId?: string }
  | { kind: "overview"; group?: string }
  | { kind: "devices"; group?: string }
  | { kind: "device"; deviceId: string; view?: DeviceLiveView }
  | { kind: "settings"; section: SettingsSection };

export const defaultRoute: WorkspaceRoute = { kind: "overview" };

const settingsSections = new Set<SettingsSection>([
  "alerts",
  "general",
  "appearance",
  "connections",
  "data",
  "shortcuts",
  "about"
]);

/** Retired section ids mapped onto the section that replaced them. */
const legacySettingsSections: Record<string, SettingsSection> = {
  workspace: "general",
  session: "connections",
  agent: "connections"
};

function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function normalizeRouteGroup(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed !== "all" ? trimmed : null;
}

export function parseWorkspaceHash(hash: string): WorkspaceRoute {
  const value = hash.replace(/^#/, "").replace(/^\//, "");
  if (value === "devices") return { kind: "devices" };
  if (value === "overview" || value === "") return defaultRoute;
  const [kind, rawId, rawView] = value.split("/");
  const id = rawId ? decodeSegment(rawId) : null;
  if (kind === "alerts") {
    const deviceId = rawView && id === "device" ? decodeSegment(rawView) : null;
    if (deviceId) return { kind: "alerts", deviceId };
    return id && /^[a-f0-9-]{36}$/i.test(id) ? { kind: "alerts", incidentId: id } : { kind: "alerts" };
  }
  if (kind === "devices") {
    const rawGroup = rawId === "group" ? (rawView ? decodeSegment(rawView) : null) : id;
    const group = normalizeRouteGroup(rawGroup);
    return group ? { kind: "devices", group } : { kind: "devices" };
  }
  if (kind === "overview") {
    const rawGroup = rawId === "group" ? (rawView ? decodeSegment(rawView) : null) : null;
    const group = normalizeRouteGroup(rawGroup);
    return group ? { kind: "overview", group } : defaultRoute;
  }
  // An unknown view keeps the device: the machine is what the link was about.
  if (kind === "device" && id) return rawView && deviceLiveViews.has(rawView) ? { kind: "device", deviceId: id, view: rawView as DeviceLiveView } : { kind: "device", deviceId: id };
  // The standalone hub page was folded into the overview: the connection facts
  // it used to own are now a card there, and its settings live under 连接.
  if (kind === "hub") return defaultRoute;
  if (kind === "settings") {
    if (id && settingsSections.has(id as SettingsSection)) return { kind: "settings", section: id as SettingsSection };
    // A retired id still opens the page that absorbed it instead of bouncing the
    // user back to the overview with no explanation.
    if (id && legacySettingsSections[id]) return { kind: "settings", section: legacySettingsSections[id] };
    // `#settings` without a section is the entry point the sidebar footer uses.
    if (!id) return { kind: "settings", section: "general" };
  }
  return defaultRoute;
}

export function routeFromLocation(): WorkspaceRoute {
  if (typeof window === "undefined") return defaultRoute;
  return parseWorkspaceHash(window.location.hash);
}

export function serializeWorkspaceRoute(route: WorkspaceRoute): string {
  switch (route.kind) {
    case "alerts":
      if (route.incidentId) return `#alerts/${encodeURIComponent(route.incidentId)}`;
      return route.deviceId ? `#alerts/device/${encodeURIComponent(route.deviceId)}` : "#alerts";
    case "devices": {
      const group = normalizeRouteGroup(route.group);
      return group ? `#devices/group/${encodeURIComponent(group)}` : "#devices";
    }
    case "device":
      return `#device/${encodeURIComponent(route.deviceId)}${route.view ? `/${route.view}` : ""}`;
    case "settings":
      return `#settings/${route.section}`;
    default: {
      const group = normalizeRouteGroup(route.group);
      return group ? `#overview/group/${encodeURIComponent(group)}` : "#overview";
    }
  }
}
