import SwiftUI

struct WidgetSettings: View {
    @Environment(Monitor.self) private var monitor

    var body: some View {
        Form {
            #if !APP_ONLY
            Section {
                Picker("Share", selection: Binding(get: { monitor.preferences.visibility },
                    set: { value in monitor.edit { $0.setVisibility(value) } })) {
                    Text("Off").tag(WidgetVisibility.off)
                    Text("Counts only").tag(WidgetVisibility.summary)
                    Text("Counts and selected pins").tag(WidgetVisibility.pins)
                }
                if monitor.preferences.visibility == .pins {
                    if monitor.preferences.pins.isEmpty {
                        NavigationLink("Choose Pins", value: SettingsPage.pins)
                    }
                    ForEach(monitor.preferences.pins) { pin in
                        if let device = monitor.fleet[pin.key] {
                            Toggle(isOn: Binding(
                                get: { pin.slot != nil },
                                set: { value in monitor.edit { $0.share(pin.key, enabled: value) } }
                            )) {
                                Text(monitor.fleet.name(of: device))
                                if let slot = pin.slot { Text("Device \(slot.number)") }
                            }
                            .disabled(pin.slot == nil && monitor.preferences.sharedCount >= 8)
                        }
                    }
                }
            } header: {
                Text("Outside Guanlan")
            } footer: {
                Text("Counts and up to eight numbered pins can appear on a locked screen, in StandBy or on paired displays. Readings can be read while locked after first unlock. Names and credentials stay in the app.")
            }
            #endif
            SharingDiagnostics()
        }
        .navigationTitle("Widget Sharing")
    }
}

struct SharingDiagnostics: View {
    @Environment(Monitor.self) private var monitor

    private var bundled: Bool {
        guard let directory = Bundle.main.builtInPlugInsURL,
              let files = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return false }
        return files.contains { $0.hasSuffix(".appex") }
    }

    var body: some View {
        Section("Installation") {
            LabeledContent("Widget extension", value: bundled ? String(localized: "Present") : String(localized: "Missing"))
            switch monitor.widgetStatus {
            case .appOnly:
                Text("This build has no widget. Install the full build with both profiles and the same App Group for widgets.")
            case .unavailable:
                Text("Shared storage is unavailable. Check that both signed profiles and both app bundles specify the same App Group.")
            case .ready:
                Text("The app can access shared storage. Check a sample on the widget to verify both sides.")
            case .invalid:
                Text("The widget file is invalid. Clear it before sharing again.")
            case .blocked:
                Text("Couldn’t update shared storage. Unlock this device and clear the file again.")
            case .published(let revision):
                Text("Published revision \(revision)")
            }
        }
        #if !APP_ONLY
        Section {
            if monitor.preferences.visibility == .off {
                Button("Publish Sample") { Task { await monitor.proveWidgets() } }
            }
            Button("Clear Shared Data", role: .destructive) {
                if monitor.preferences.visibility == .off {
                    Task { await monitor.clearWidgets() }
                } else {
                    monitor.edit { $0.setVisibility(.off) }
                }
            }
        } footer: {
            Text("With sharing off, add the Fleet widget and publish a sample twice. Check that the count changes, then clear shared data. iOS controls when displayed copies update.")
        }
        #endif
    }
}
