import React from "react";
import { useWorkspace } from "./WorkspaceContext";
import { OverviewPage } from "./pages/OverviewPage";
import { DevicesPage } from "./pages/DevicesPage";
import { LazyAlertsPage, LazyDeviceDetailsPage as DeviceDetailsPage, LazySettingsPage as SettingsPage } from "./LazyPages";
import { EmptyState, ErrorSurface, LoadingSurface } from "./pages/shared";

/** Route-only assembly. Pages own their data view and interaction state. */
export function RouteView() {
  const { route, error, refresh, loading, snapshot } = useWorkspace();
  if (route.kind === "settings") return <SettingsPage />;
  if (loading && !snapshot) return <LoadingSurface />;
  if (route.kind === "alerts") return <LazyAlertsPage />;
  if (route.kind === "devices") return <DevicesPage />;
  if (route.kind === "device") return <DeviceDetailsPage />;
  if (error && !snapshot?.devices.length) return <ErrorSurface title="无法同步设备状态" detail={error} onRetry={() => void refresh()} />;
  return <OverviewPage />;
}

export { EmptyState };
