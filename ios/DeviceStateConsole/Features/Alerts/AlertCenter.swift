import SwiftUI

struct AlertCenterSection: View {
    let scope: UUID
    let active: Bool
    @Environment(Monitor.self) private var monitor
    @State private var available: Bool?
    @State private var failed = false
    @State private var presented = false

    var body: some View {
        Section {
            if available == true {
                Button { presented = true } label: {
                    Label("Hub alerts", systemImage: "bell.badge")
                }
                .accessibilityIdentifier("attention.alerts")
            } else if failed {
                Button("Retry Hub alerts") { Task { await check() } }
            } else if active && available == nil {
                ProgressView("Hub alerts")
            }
        }
        .task(id: active) { if active { await check() } }
        .sheet(isPresented: $presented) {
            NavigationStack {
                AlertCenter(scope: scope)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { presented = false }
                        }
                    }
            }
        }
    }

    private func check() async {
        do {
            available = try await monitor.hub.alertCapabilities(scope: scope).enabled
            failed = false
        } catch is CancellationError {
        } catch HubError.unavailable(status: 404) {
            // Previous Hubs have no alert routes. Device attention works independently.
            available = false
            failed = false
        } catch {
            failed = true
            await monitor.handle(error as? HubError ?? .offline, scope: scope)
        }
    }
}

private struct AlertCenter: View {
    let scope: UUID
    @Environment(Monitor.self) private var monitor
    @State private var activeOnly = true
    @State private var rows = [HubAlert]()
    @State private var next: String?
    @State private var failed = false
    @State private var busy = false

    var body: some View {
        List {
            Picker("Status", selection: $activeOnly) {
                Text("Firing").tag(true)
                Text("All").tag(false)
            }
            .pickerStyle(.segmented)
            .disabled(busy)
            .onChange(of: activeOnly) {
                rows.removeAll()
                next = nil
            }

            if failed {
                Button("Retry Hub alerts") { Task { await load() } }
                    .disabled(busy)
            } else if rows.isEmpty && !busy {
                ContentUnavailableView("No matching alerts", systemImage: "bell")
            }
            ForEach(rows) { incident in
                NavigationLink {
                    AlertDetail(scope: scope, summary: incident)
                } label: {
                    AlertSummary(incident: incident)
                }
            }
            if busy {
                ProgressView()
            } else if let next {
                Button("Load more") { Task { await load(cursor: next) } }
            }
        }
        .navigationTitle("Hub alerts")
        .task(id: activeOnly) { await load() }
        .refreshable { await load() }
    }

    private func load(cursor: String? = nil) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let page = try await monitor.hub.alerts(scope: scope, activeOnly: activeOnly, cursor: cursor)
            let seen = Set(rows.map(\.id))
            rows = cursor == nil ? page.items : rows + page.items.filter { !seen.contains($0.id) }
            next = page.nextCursor
            failed = false
        } catch is CancellationError {
        } catch {
            failed = true
            await monitor.handle(error as? HubError ?? .offline, scope: scope)
        }
    }
}

private struct AlertSummary: View {
    let incident: HubAlert

    private var severity: LocalizedStringKey {
        switch incident.severity {
        case "info": "Information"
        case "warning": "Warning"
        case "error": "Error"
        case "critical": "Critical"
        case "emergency": "Emergency"
        default: "Unknown"
        }
    }

    private var status: LocalizedStringKey {
        switch incident.status {
        case "firing": "Firing"
        case "resolved": "Resolved"
        case "expired": "Expired"
        default: "Unknown"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            ViewThatFits(in: .horizontal) {
                HStack { indicators }
                VStack(alignment: .leading) { indicators }
            }
            .font(.caption.weight(.semibold))
            Text(incident.title).font(.headline)
            Text(verbatim: incident.service + " · " + incident.environment)
                .font(.subheadline).foregroundStyle(.secondary)
            Text(incident.lastSeenAt, style: .relative)
                .font(.caption).foregroundStyle(.secondary)
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder private var indicators: some View {
        Text(severity)
            .foregroundStyle(["emergency", "critical", "error"].contains(incident.severity)
                             ? BrandColors.critical : Color.primary)
        Text(status)
        if incident.acknowledged { Text("Acknowledged") }
        if incident.silenced { Text("Silenced") }
    }
}

private struct AlertDetail: View {
    let scope: UUID
    let summary: HubAlert
    @Environment(Monitor.self) private var monitor
    @State private var detail: HubAlert?
    @State private var events = [HubAlertEvent]()
    @State private var next: String?
    @State private var busy = false
    @State private var failed = false
    @State private var confirmSilence = false

    var body: some View {
        List {
            let incident = detail ?? summary
            Section {
                AlertSummary(incident: incident)
                if let text = incident.description, !text.isEmpty { Text(text).textSelection(.enabled) }
                if let id = incident.deviceId { LabeledContent("Device", value: id) }
                LabeledContent("Occurrences", value: incident.occurrenceCount.formatted())
            }

            if busy { ProgressView() }
            if failed {
                Section {
                    Text("The alert may have changed. Refresh before trying again.")
                    Button("Refresh") { Task { await load() } }.disabled(busy)
                }
            }
            if let detail, detail.status == "firing" {
                Section {
                    if detail.acknowledged {
                        Button("Undo acknowledgment") { Task { await load(action: .unacknowledge) } }
                    } else {
                        Button("Acknowledge") { Task { await load(action: .acknowledge) } }
                    }
                    if !detail.silenced {
                        Button("Silence for 1 hour") { confirmSilence = true }
                            .confirmationDialog("Silence for 1 hour", isPresented: $confirmSilence) {
                                Button("Silence for 1 hour") { Task { await load(action: .silence) } }
                            }
                    }
                }
                .disabled(busy || failed)
            }

            Section("Timeline") {
                ForEach(events) { event in
                    VStack(alignment: .leading) {
                        Text(event.label)
                        Text(event.receivedAt.formatted()).font(.caption).foregroundStyle(.secondary)
                    }
                }
                if let next {
                    Button("Load more") { Task { await load(cursor: next) } }.disabled(busy)
                }
            }
        }
        .navigationTitle("Alert details")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
    }

    private func load(action: HubAlertAction? = nil, cursor: String? = nil) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            if let action, let detail {
                try await monitor.hub.applyAlertAction(action, incident: detail, scope: scope)
            }
            if cursor == nil {
                let latest = try await monitor.hub.alert(scope: scope, id: summary.id)
                guard latest.revision >= (detail ?? summary).revision else { throw HubError.invalidResponse }
                detail = latest
            }
            let page = try await monitor.hub.alertEvents(scope: scope, id: summary.id, cursor: cursor)
            let seen = Set(events.map(\.id))
            events = cursor == nil ? page.items : events + page.items.filter { !seen.contains($0.id) }
            next = page.nextCursor
            failed = false
        } catch is CancellationError {
        } catch {
            failed = true
            await monitor.handle(error as? HubError ?? .offline, scope: scope)
        }
    }
}

private extension HubAlertEvent {
    var label: LocalizedStringKey {
        switch type {
        case "fired": "Firing"
        case "repeated": "Repeated"
        case "acknowledged": "Acknowledged"
        case "unacknowledged": "Acknowledgment removed"
        case "resolved": "Resolved"
        case "expired": "Expired"
        case "silenced": "Silenced"
        case "heartbeat": "Heartbeat"
        case "updated": "Updated"
        case "severity_changed": "Severity changed"
        default: "Other event"
        }
    }
}
