import SwiftUI

struct SettingsIndex: View {
    @Environment(WindowRouter.self) private var router
    var body: some View {
        List {
            Button("Settings") { router.openSettings() }
            Button("Pinned Devices") { router.openSettings(.pins) }
            Button("Attention Thresholds") { router.openSettings(.thresholds) }
            Button("Widget Sharing") { router.openSettings(.widgets) }
            Button("Daily Reminder") { router.openSettings(.reminders) }
        }
        .navigationTitle("On This Device")
    }
}

struct SettingsView: View {
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.dismiss) private var dismiss
    var localOnly = false
    @AppStorage("setup.appearance") private var setupAppearance = Appearance.system
    @State private var localPath = [SettingsPage]()
    @State private var confirming = false
    @State private var hubVersion: String?
    @Environment(\.scenePhase) private var phase
    @State private var checking = false
    @State private var versionFailure: HubError?

    var body: some View {
        let revision = router.layoutRevision
        let path = Binding(get: { router.settingsPath }, set: {
            if router.layoutRevision == revision, router.showingSettings { router.settingsPath = $0 }
        })
        NavigationStack(path: localOnly ? $localPath : path) {
            Form {
                if localOnly {
                    Section("On This Device") {
                        Picker("Appearance", selection: $setupAppearance) {
                            Text("System").tag(Appearance.system)
                            Text("Light").tag(Appearance.light)
                            Text("Dark").tag(Appearance.dark)
                        }
                        DesignExperienceControls()
                    }
                    Section("Connect to Hub") {
                        Text("Use the HTTPS address provided by your Hub administrator.")
                        SystemSettingsLink()
                    }
                } else if let account = monitor.session {
                    Section("Hub") {
                        Text(account.base).textSelection(.enabled)
                        LabeledContent("Signed in", value: account.issuedAt.formatted())
                        if !account.remembered {
                            Label("Session only. Connect again after quitting.", systemImage: "key")
                        }
                        if let time = monitor.checkedAt {
                            LabeledContent("Last confirmed", value: time.formatted())
                        }
                        if let time = monitor.attemptedAt {
                            LabeledContent("Last attempt", value: time.formatted())
                        }
                        if let problem = monitor.problem {
                            DesignStatusBanner(message: problem.message, tone: .error)
                        }
                        Button("Sign Out", role: .destructive) { confirming = true }
                            .accessibilityIdentifier("settings.logout")
                    }

                    Section("On This Device") {
                        Picker("Appearance", selection: setting(\.appearance)) {
                            Text("System").tag(Appearance.system)
                            Text("Light").tag(Appearance.light)
                            Text("Dark").tag(Appearance.dark)
                        }
                        DesignExperienceControls()
                            .accessibilityIdentifier("settings.experience")
                        NavigationLink(value: SettingsPage.pins) {
                            Label("Pinned Devices", systemImage: "pin")
                        }
                        NavigationLink(value: SettingsPage.thresholds) {
                            Label("Attention Thresholds", systemImage: "slider.horizontal.3")
                        }
                        NavigationLink(value: SettingsPage.widgets) {
                            Label("Widget Sharing", systemImage: "square.grid.2x2")
                        }
                        NavigationLink(value: SettingsPage.reminders) {
                            Label("Daily Reminder", systemImage: "bell")
                        }
                        if monitor.preferenceError {
                            Text("Couldn’t save settings. Check protected storage and try again.")
                                .foregroundStyle(.secondary)
                        }
                    }
                    Section {
                        Toggle("Background checks", isOn: setting(\.backgroundRefresh))
                        Toggle("Allow session access while locked", isOn: Binding(
                            get: { account.backgroundAccess },
                            set: { enabled in Task { await monitor.setBackgroundAccess(enabled) } }
                        ))
                        if monitor.backgroundError {
                            Text("Background App Refresh is unavailable. Check system settings and power mode.")
                            SystemSettingsLink()
                        }
                    } header: {
                        Text("Refresh")
                    } footer: {
                        Text("A remembered session is required. iOS chooses when checks run. Allowing locked access keeps the session readable after first unlock, including while the screen is locked.")
                    }
                    .disabled(!account.remembered)
                }

                Section("Updates") {
                    LabeledContent("Installed channel") {
                        Text(Bundle.main.object(forInfoDictionaryKey: "DSCReleaseChannel") as? String == "stable"
                             ? "Stable" : "Prerelease")
                    }
                    UpdateCard()
                }

                Section("About") {
                    let info = Bundle.main.infoDictionary
                    let version = info?["CFBundleShortVersionString"] as? String ?? "—"
                    let build = info?["CFBundleVersion"] as? String ?? "—"
                    LabeledContent("Guanlan", value: "\(version) (\(build))")
                    if !localOnly, monitor.session != nil {
                        Button { checking = true } label: {
                            HStack {
                                Text("Check Hub Version")
                                Spacer()
                                ProgressSlot(busy: checking)
                            }
                        }
                        .disabled(checking || monitor.accessDenied)
                        .task(id: checking && phase == .active) {
                            if checking && phase == .active { await readVersion() }
                        }
                        if let hubVersion { LabeledContent("Hub version", value: hubVersion) }
                        if let versionFailure { DesignStatusBanner(message: versionFailure.message, tone: .error) }
                    }
                    NavigationLink("Diagnostics") {
                        Form {
                            if !localOnly, monitor.session != nil {
                                Section("Monitoring") {
                                    Label("Read-only monitoring", systemImage: "eye")
                                    LabeledContent("Network policy") {
                                        Text(monitor.constrained ? "Reduced bandwidth" : "Standard")
                                    }
                                    Text("Checked \(monitor.coverage) of \(monitor.fleet.online) online devices")
                                    if let time = monitor.checkedAt {
                                        LabeledContent("Last confirmed", value: time.formatted())
                                    }
                                }
                            }
                            Section("Installation") {
                                #if APP_ONLY
                                LabeledContent("Build", value: "App-only")
                                #else
                                LabeledContent("Build", value: "Full (with widgets)")
                                #endif
                                Text("For personal-certificate installations, renew the signing profile before it expires and keep the same app and group identifiers when updating.")
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        .navigationTitle("Diagnostics")
                    }
                }
            }
            .readablePanel(DesignMetrics.formMaxWidth)
            .navigationTitle("Settings")
            .toolbar {
                if localOnly {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                }
            }
            .navigationDestination(for: SettingsPage.self) { page in
                Group {
                    switch page {
                    case .widgets: WidgetSettings()
                    case .pins: PinSettings()
                    case .thresholds: RuleSettings()
                    case .reminders: ReminderSettings()
                    }
                }
                .readablePanel(DesignMetrics.formMaxWidth)
            }
            .confirmationDialog("Sign out of this Hub?", isPresented: $confirming, titleVisibility: .visible) {
                Button("Sign Out", role: .destructive) { Task { await monitor.disconnect() } }
                    .accessibilityIdentifier("settings.confirmLogout")
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("This clears the local session, pins, settings, reminders and shared widget file on this device.")
            }
        }
    }

    private func setting<Value>(_ key: WritableKeyPath<Preferences, Value>) -> Binding<Value> {
        Binding(get: { monitor.preferences[keyPath: key] },
                set: { value in monitor.edit { $0[keyPath: key] = value } })
    }

    private func readVersion() async {
        defer { checking = false }
        guard let scope = monitor.session?.id, !Task.isCancelled else { return }
        do {
            let response = try await monitor.reads.read(scope: scope, key: .version) { [hub = monitor.hub] in
                try await hub.version(scope: scope)
            }
            guard monitor.session?.id == scope else { return }
            hubVersion = "\(response.version) · \(response.channel)"
            versionFailure = nil
        } catch let failure as HubError {
            versionFailure = failure
            await monitor.handle(failure, scope: scope)
        } catch {}
    }
}

private struct PinSettings: View {
    @Environment(Monitor.self) private var monitor

    var body: some View {
        List {
            Section("Pinned") {
                ForEach(monitor.preferences.pins) { pin in
                    if let device = monitor.fleet[pin.key] { control(device) }
                }
                .onMove { source, offset in
                    monitor.edit { $0.pins.move(fromOffsets: source, toOffset: offset) }
                }
            }
            Section("Other Devices") {
                ForEach(monitor.fleet.devices.filter { !monitor.preferences.isPinned($0.key) }, id: \.key) {
                    control($0)
                }
            }
        }
        .navigationTitle("Pinned Devices")
        .toolbar { EditButton() }
    }

    private func control(_ device: DeviceSummary) -> some View {
        Button { monitor.edit { $0.togglePin(device.key) } } label: {
            Label(monitor.fleet.name(of: device),
                  systemImage: monitor.preferences.isPinned(device.key) ? "pin.fill" : "pin")
        }
    }
}

private struct RuleSettings: View {
    @Environment(Monitor.self) private var monitor

    var body: some View {
        Form {
            ForEach(Resource.monitored, id: \.self) { metric in
                if let rule = monitor.preferences.thresholds[metric] {
                    Section(metric.title) {
                        Stepper("Warning at \((Double(rule.warning) / 100).formatted(.percent))",
                                value: limit(metric, rule, \.warning), in: 1...(rule.critical - 1))
                        Stepper("Critical at \((Double(rule.critical) / 100).formatted(.percent))",
                                value: limit(metric, rule, \.critical), in: (rule.warning + 1)...100)
                    }
                }
            }
            Button("Restore Defaults") { monitor.edit { $0.thresholds = Thresholds() } }
        }
        .navigationTitle("Attention Thresholds")
    }

    private func limit(_ metric: Resource, _ rule: Threshold, _ key: WritableKeyPath<Threshold, Int>) -> Binding<Int> {
        Binding(get: { rule[keyPath: key] }, set: { value in
            monitor.edit { settings in
                guard var next = settings.thresholds[metric] else { return }
                next[keyPath: key] = value
                if next.isValid { settings.thresholds[metric] = next }
            }
        })
    }
}

private struct ReminderSettings: View {
    @Environment(Monitor.self) private var monitor
    @State private var time = Date.now
    @State private var saving = false

    var body: some View {
        Form {
            Section {
                DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute)
                Button {
                    let clock = Calendar.current.dateComponents([.hour, .minute], from: time)
                    save((clock.hour ?? 0) * 60 + (clock.minute ?? 0))
                } label: {
                    HStack {
                        Text("Set Daily Reminder")
                        Spacer()
                        ProgressSlot(busy: saving)
                    }
                }
                if let minutes = monitor.preferences.reminderMinutes {
                    LabeledContent("Scheduled", value: date(minutes).formatted(date: .omitted, time: .shortened))
                    Button("Remove Reminder", role: .destructive) { save(nil) }
                }
            } footer: {
                Text("A daily prompt to check your devices. It does not monitor incidents or send a push alert.")
            }
            .disabled(saving)
            if monitor.reminderError {
                Text("Couldn’t set a reminder. Check notification permissions.")
                SystemSettingsLink()
            }
        }
        .navigationTitle("Daily Reminder")
        .onAppear {
            if let minutes = monitor.preferences.reminderMinutes { time = date(minutes) }
        }
    }

    private func date(_ minutes: Int) -> Date {
        Calendar.current.date(bySettingHour: minutes / 60, minute: minutes % 60, second: 0, of: .now) ?? .now
    }

    private func save(_ minutes: Int?) {
        saving = true
        Task {
            await monitor.setReminder(minutes)
            saving = false
        }
    }
}
