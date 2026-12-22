import SwiftUI

@main
struct GuanlanApp: App {
    @State private var monitor = Monitor()
    @State private var updater = Updater()
    @AppStorage("setup.appearance") private var setupAppearance = Appearance.system

    var body: some Scene {
        WindowGroup {
            WindowRoot()
                .environment(monitor)
                .environment(updater)
                .preferredColorScheme((monitor.session == nil ? setupAppearance : monitor.preferences.appearance).scheme)
                .designEnvironment()
        }
        .backgroundTask(.appRefresh(BackgroundRefresh.identifier)) { [monitor] in
            await monitor.refreshInBackground()
        }
        .commands { MonitorCommands() }
    }
}

private extension Appearance {
    var scheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

private struct RouterKey: FocusedValueKey { typealias Value = WindowRouter }
private struct MonitorKey: FocusedValueKey { typealias Value = Monitor }
private extension FocusedValues {
    var guanlanRouter: WindowRouter? {
        get { self[RouterKey.self] }
        set { self[RouterKey.self] = newValue }
    }
    var guanlanMonitor: Monitor? {
        get { self[MonitorKey.self] }
        set { self[MonitorKey.self] = newValue }
    }
}

private struct MonitorCommands: Commands {
    @FocusedValue(\.guanlanRouter) private var router
    @FocusedValue(\.guanlanMonitor) private var monitor

    var body: some Commands {
        CommandMenu("Monitoring") {
            Button("Overview") { router?.navigate(to: .overview) }
                .keyboardShortcut("1").disabled(router == nil)
            Button("Attention") { router?.navigate(to: .attention) }
                .keyboardShortcut("2").disabled(router == nil)
            Button("Settings") { router?.navigate(to: .settings) }
                .keyboardShortcut("3").disabled(router == nil)
            Button("Toggle Sidebar") { router?.toggleSidebar() }
                .keyboardShortcut("s", modifiers: [.control, .command])
                .disabled(router?.layout.split != true)
            Button("Find Device") { router?.find() }
                .keyboardShortcut("f")
                .disabled(router == nil)
            Button("Refresh Fleet") { Task { await monitor?.refresh() } }
                .keyboardShortcut("r")
                .disabled(monitor == nil || monitor?.accessDenied == true)
            Button("Settings") { router?.openSettings() }
                .keyboardShortcut(",")
                .disabled(router == nil || router?.showingSettings == true)
        }
    }
}

private struct RouteRequest: Equatable {
    let route: WidgetRoute?
    let scope: UUID?
    let ready: Bool
}

private struct WindowRoot: View {
    @Environment(Monitor.self) private var monitor
    @Environment(Updater.self) private var updater
    @Environment(\.scenePhase) private var phase
    @State private var router = WindowRouter()
    @State private var windowID = UUID()
    @State private var setupSettings = false
    @State private var pending: WidgetRoute?
    @SceneStorage("Guanlan.collection") private var restoredTab = CollectionTab.fleet.rawValue

    private var routing: RouteRequest {
        RouteRequest(route: pending, scope: monitor.session?.id,
                     ready: phase == .active && !monitor.accessDenied)
    }

    private var needsList: Bool {
        !router.showingSettings && ((router.layout.split && router.columns != .detailOnly)
                                    || router.currentDestination == nil)
    }

    var body: some View {
        @Bindable var router = router
        Group {
            if monitor.session != nil && monitor.accessDenied {
                ContentUnavailableView {
                    Label("Access denied", systemImage: "lock")
                } description: {
                    Text(HubError.forbidden.message)
                } actions: {
                    Button("Sign Out", role: .destructive) { Task { await monitor.disconnect() } }
                }
            } else if let session = monitor.session {
                Workspace()
                    .id(session.id)
                    .focusedSceneValue(\.guanlanRouter, router)
                    .focusedSceneValue(\.guanlanMonitor, monitor)
                    .alert("Device changed", isPresented: $router.missingDevice) {
                        Button("Choose Device") { router.setDirectory(.all) }
                        Button("Cancel", role: .cancel) {}
                    } message: {
                        Text("This pin is no longer available. Choose a device again.")
                    }
            } else {
                TabView(selection: $setupSettings) {
                    ConnectView()
                        .tabItem { Label("Connect", systemImage: "link") }.tag(false)
                    SettingsView(localOnly: true)
                        .tabItem { Label("Settings", systemImage: "gearshape") }.tag(true)
                }
            }
        }
        .environment(router)
        .task { await monitor.bootstrapIfNeeded() }
        .overlay { PrivacyCover() }
        .onAppear { router.restoreArea(restoredTab) }
        .onChange(of: router.restoredArea) { _, area in restoredTab = area }
        .onChange(of: monitor.session?.id) { old, new in
            if old != nil, old != new {
                setupSettings = false
                self.router = WindowRouter()
                restoredTab = CollectionTab.fleet.rawValue
                pending = nil
            }
        }
        .onChange(of: phase, initial: true) { _, phase in
            monitor.scene(windowID, active: phase == .active, needsList: needsList)
            acceptReminder()
        }
        .task(id: phase == .active && monitor.bootstrap == .ready) {
            if phase == .active, monitor.bootstrap == .ready, !ProcessInfo.processInfo.arguments.contains("-guanlan-ui-testing") {
                await updater.check(manual: false)
            }
        }
        .onChange(of: needsList) { _, value in
            monitor.scene(windowID, active: phase == .active, needsList: value)
        }
        .onDisappear { monitor.scene(windowID, active: false, needsList: false) }
        .onChange(of: monitor.reminderRequest) { _, _ in acceptReminder() }
        .onChange(of: monitor.bootstrap) { _, _ in acceptReminder() }
        .onOpenURL { url in
            if let route = WidgetRoute(url: url) { pending = route }
        }
        .task(id: routing) {
            let request = routing
            guard request.ready, let route = request.route, let scope = request.scope else { return }
            if route != .settings { await monitor.refresh() }
            guard !Task.isCancelled, monitor.session?.id == scope, pending == route else { return }
            pending = nil
            router.open(route, preferences: monitor.preferences, fleet: monitor.fleet)
        }
    }

    private func acceptReminder() {
        if phase == .active, let id = monitor.reminderRequest, monitor.consumeReminder(id) {
            pending = .attention
        }
    }
}

private struct PrivacyCover: View {
    @Environment(\.scenePhase) private var phase

    var body: some View {
        if phase == .background {
            ZStack {
                Color(uiColor: .systemBackground).ignoresSafeArea()
                Label("Guanlan", systemImage: "lock.fill").font(.headline)
            }
        }
    }
}
