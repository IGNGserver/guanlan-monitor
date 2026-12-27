import { contextBridge, ipcRenderer } from "electron";
import type {
  DesktopAgentControlAction,
  LiveTopic,
  DesktopConfigPatch,
  DesktopRendererBridge,
  DesktopSnapshot,
  DesktopSnapshotRequest,
  DesktopRuntimeProfile,
  DesktopStartupSettings,
  DesktopWindowState
} from "@dsc/shared";
import { IPC_CHANNELS } from "../ipc-contract.js";
import { parseWindowMaterialArgument, type WindowMaterialBridge } from "../window-material.js";

const bridge: DesktopRendererBridge & WindowMaterialBridge = {
  alerts: {
    getCapabilities: () => ipcRenderer.invoke(IPC_CHANNELS.alerts, "capabilities"),
    getSummary: () => ipcRenderer.invoke(IPC_CHANNELS.alerts, "summary"),
    listIncidents: (query) => ipcRenderer.invoke(IPC_CHANNELS.alerts, "list", query),
    getIncident: (id) => ipcRenderer.invoke(IPC_CHANNELS.alerts, "detail", id),
    getTimeline: (id) => ipcRenderer.invoke(IPC_CHANNELS.alerts, "events", id),
    act: (id, action, revision) => ipcRenderer.invoke(IPC_CHANNELS.alerts, "act", id, action, revision)
  },
  live: {
    getLiveConnection: (deviceId: string) => ipcRenderer.invoke(IPC_CHANNELS.getLiveConnection, deviceId),
    readLive: (deviceId: string, topic: LiveTopic) => ipcRenderer.invoke(IPC_CHANNELS.readLive, deviceId, topic),
    resetLiveCredentials: (deviceId: string) => ipcRenderer.invoke(IPC_CHANNELS.resetLiveCredentials, deviceId)
  },
  initialWindowMaterial: parseWindowMaterialArgument(process.argv),
  getSnapshot: (request?: DesktopSnapshotRequest) => ipcRenderer.invoke(IPC_CHANNELS.getSnapshot, request),
  refresh: (request?: DesktopSnapshotRequest) => ipcRenderer.invoke(IPC_CHANNELS.refresh, request),
  cancelSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.cancelSnapshot),
  updateLocalConfig: (patch: DesktopConfigPatch) => ipcRenderer.invoke(IPC_CHANNELS.updateLocalConfig, patch),
  controlAgent: (action: DesktopAgentControlAction) => ipcRenderer.invoke(IPC_CHANNELS.controlAgent, action),
  saveHubConnection: (serverUrl: string, accessKey: string) => ipcRenderer.invoke(IPC_CHANNELS.saveHubConnection, serverUrl, accessKey),
  login: (accessKey: string) => ipcRenderer.invoke(IPC_CHANNELS.login, accessKey),
  logout: () => ipcRenderer.invoke(IPC_CHANNELS.logout),
  disconnectAgent: () => ipcRenderer.invoke(IPC_CHANNELS.disconnectAgent),
  cloudPush: () => ipcRenderer.invoke(IPC_CHANNELS.cloudPush),
  saveFanNote: (deviceId: string, fanId: string, note: string) => ipcRenderer.invoke(IPC_CHANNELS.saveFanNote, deviceId, fanId, note),
  deleteInstance: (deviceId: string) => ipcRenderer.invoke(IPC_CHANNELS.deleteInstance, deviceId),
  renameInstance: (deviceId: string, nextDeviceId: string) => ipcRenderer.invoke(IPC_CHANNELS.renameInstance, deviceId, nextDeviceId),
  reorderInstances: (deviceIds: string[]) => ipcRenderer.invoke(IPC_CHANNELS.reorderInstances, deviceIds),
  updateDeviceGroup: (deviceIds: string[], group: string | null) => ipcRenderer.invoke(IPC_CHANNELS.updateDeviceGroup, deviceIds, group),
  updateStartupSettings: (settings: Partial<DesktopStartupSettings>) => ipcRenderer.invoke(IPC_CHANNELS.updateStartupSettings, settings),
  openExternal: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.openExternal, url),
  getRuntimeProfile: (): Promise<DesktopRuntimeProfile> => ipcRenderer.invoke(IPC_CHANNELS.getRuntimeProfile),
  getWindowState: (): Promise<DesktopWindowState> => ipcRenderer.invoke(IPC_CHANNELS.getWindowState),
  subscribeWindowState: (listener: (state: DesktopWindowState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: DesktopWindowState) => listener(state);
    ipcRenderer.on(IPC_CHANNELS.windowStateChanged, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.windowStateChanged, handler);
  },
  getWindowMaterialCapabilities: () => ipcRenderer.invoke(IPC_CHANNELS.getWindowMaterialCapabilities),
  windowMinimize: () => ipcRenderer.invoke(IPC_CHANNELS.windowMinimize),
  windowToggleMaximize: () => ipcRenderer.invoke(IPC_CHANNELS.windowToggleMaximize),
  windowDragStart: (screenX: number, screenY: number) => { ipcRenderer.send(IPC_CHANNELS.windowDragStart, screenX, screenY); },
  windowDragMove: (screenX: number, screenY: number) => { ipcRenderer.send(IPC_CHANNELS.windowDragMove, screenX, screenY); },
  windowDragEnd: () => { ipcRenderer.send(IPC_CHANNELS.windowDragEnd); },
  windowClose: () => ipcRenderer.invoke(IPC_CHANNELS.windowClose),
  exit: () => ipcRenderer.invoke(IPC_CHANNELS.exit),
  subscribe: (listener: (snapshot: DesktopSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: DesktopSnapshot) => listener(snapshot);
    ipcRenderer.on(IPC_CHANNELS.snapshot, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.snapshot, handler);
  }
};

contextBridge.exposeInMainWorld("dsc", bridge);
