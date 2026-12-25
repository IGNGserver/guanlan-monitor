import SwiftUI

private extension LiveTopic {
    var title: String {
        switch self {
        case .metrics: tr("Metrics")
        case .processes: tr("Processes")
        case .docker: tr("Containers")
        }
    }
}

struct LiveView: View {
    let key: DeviceKey
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.visibleStack) private var visibleStack
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.displayConfirmed) private var verified
    @State private var buffer = LiveBuffer()
    @State private var connection: LiveConnection?
    @State private var error: HubError?
    @State private var retry = 0
    @State private var retryDeadline: Date?
    @State private var revision = UUID()

    private var settings: LivePreferences {
        get { router.investigation.live[key] ?? .init() }
        nonmutating set { router.investigation.live[key] = newValue }
    }

    private struct Subscription: Hashable {
        let scope: UUID?
        let key: DeviceKey
        let topic: LiveTopic
        let interval: Int
        let enabled: Bool
        let retry: Int
    }

    private var subscription: Subscription {
        let active = phase == .active && visibleStack && !settings.paused && router.currentDestination == .live(key)
            && !router.showingSettings && monitor.confirmed && monitor.fleet[key]?.state == .online
        return Subscription(scope: monitor.session?.id, key: key, topic: settings.topic, interval: settings.interval, enabled: active, retry: retry)
    }

    var body: some View {
        let input = subscription
        GeometryReader { proxy in
            List {
                controls
                status
                if let response = buffer.last, response.topic == settings.topic, DeviceKey(response.deviceId) == key {
                    switch response.data {
                    case .metrics(let metrics):
                        metricsSection(metrics, columns: WorkspaceLayout.summaryColumns(
                            width: proxy.size.width, accessibility: textSize.isAccessibilitySize
                        ))
                    case .processes(let processes):
                        ProcessList(table: Binding(
                            get: { router.investigation.processTables[key] ?? ProcessTableState() },
                            set: { router.investigation.processTables[key] = $0 }
                        ), processes: processes, wide: WorkspaceLayout.processTable(
                            width: proxy.size.width, accessibility: textSize.isAccessibilitySize
                        ))
                    case .docker(let docker): ContainerList(docker: docker, rates: buffer.rates)
                    }
                } else if settings.topic == .metrics && error == nil && connection?.state != "disconnected" {
                    metricsSection(nil, columns: WorkspaceLayout.summaryColumns(
                        width: proxy.size.width, accessibility: textSize.isAccessibilitySize
                    ))
                }
            }
        }
        .readablePanel(DesignMetrics.wideMaxWidth)
        .navigationTitle(tr("Live inspection"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            #if compiler(>=6.4)
            if #available(iOS 27.0, *) {
                ToolbarItem(placement: .primaryAction) { pauseButton }
                    .visibilityPriority(.high)
            } else {
                ToolbarItem(placement: .primaryAction) { pauseButton }
            }
            #else
            ToolbarItem(placement: .primaryAction) { pauseButton }
            #endif
        }
        .task(id: input) { await observe(input) }
        .task(id: input.enabled ? buffer.arrived : nil) {
            guard input.enabled, let arrival = buffer.arrived, !buffer.suspended else { return }
            let remaining = max(0, Double(max(6, input.interval * 2)) + arrival.timeIntervalSinceNow)
            do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
            if arrival == buffer.arrived, input == subscription, !Task.isCancelled { buffer.suspend() }
        }
    }

    private var controls: some View {
        Section {
            Picker(tr("Topic"), selection: Binding(get: { settings.topic }, set: { topic in
                buffer = LiveBuffer()
                retryDeadline = nil
                error = nil
                connection = nil
                settings = LivePreferences(topic: topic, interval: topic == .metrics ? 1 : 2, paused: settings.paused)
            })) {
                ForEach(LiveTopic.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .designChoicePicker(accessibilitySize: textSize.isAccessibilitySize)
            Picker(tr("Interval"), selection: Binding(get: { settings.interval }, set: { settings.interval = $0 })) {
                ForEach([1, 2, 5], id: \.self) { Text(Duration.seconds($0).formatted(.units())).tag($0) }
            }
            .pickerStyle(.menu)
        } header: { Text(monitor.fleet[key].map { monitor.fleet.name(of: $0) } ?? tr("Device")) }
          footer: { Text(tr("Live data is read only while this panel is open. A disconnected agent can still have history.")) }
    }

    private var pauseButton: some View {
        Button { settings.paused.toggle() } label: {
            Label(settings.paused ? tr("Resume") : tr("Pause"), systemImage: settings.paused ? "play" : "pause")
        }
        .keyboardShortcut("p", modifiers: [.command, .shift])
        .hoverEffect(.highlight)
        .accessibilityIdentifier("live.pause")
        .designHaptic(.lightImpact, trigger: settings.paused)
    }

    private var status: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                if settings.paused {
                    Label(tr("Paused"), systemImage: "pause.circle")
                } else if !verified {
                    Label(tr("Waiting for Hub validation"), systemImage: "clock")
                } else if monitor.fleet[key]?.state != .online {
                    Label(tr("Live inspection requires an online device."), systemImage: WidgetStatus.offline.symbol)
                } else if let error {
                    Label(error == .unavailable(status: 503) ? tr("Live connection unavailable") : error.message,
                          systemImage: "exclamationmark.triangle")
                } else if let connection, connection.state != "ready" {
                    let connecting = connection.state == "connecting"
                    Label(connecting ? tr("Connecting") : tr("Disconnected"),
                          systemImage: connecting ? "clock" : WidgetStatus.offline.symbol)
                } else if buffer.last != nil && !buffer.suspended {
                    Label(tr("Live"), systemImage: "waveform.path.ecg").foregroundStyle(BrandColors.online)
                } else if buffer.last != nil {
                    Label(tr("Last sample"), systemImage: "clock")
                } else {
                    Text(connection == nil ? tr("Connecting") : tr("Waiting for a sample"))
                    ProgressSlot(busy: subscription.enabled)
                }
                if !settings.paused, subscription.enabled, error != nil || connection?.state == "disconnected" {
                    Spacer()
                    Button(tr("Retry")) { retry += 1 }.buttonStyle(.borderless)
                        .retryCooldown(retryDeadline)
                }
            }
            .frame(minHeight: 32)
            if let conflict = connection?.identityConflictAt {
                ReadingRow(tr("Identity conflict"), conflict.formatted(date: .abbreviated, time: .standard))
            }
            if buffer.last != nil || (error == nil && connection?.state != "disconnected") {
                ReadingRow(tr("Observed"), buffer.last?.data.observedAt.formatted(date: .abbreviated, time: .standard) ?? "—")
                ReadingRow(tr("Received"), buffer.last?.receivedAt.formatted(date: .omitted, time: .standard) ?? "—")
            }
        }
        .font(.subheadline)
    }

    @ViewBuilder private func metricsSection(_ metrics: LiveMetrics?, columns: Int) -> some View {
        let value: (ReadingUnit, Double?) -> String = { unit, reading in
            metrics == nil ? "—" : unit.format(reading)
        }
        Section {
            let layout = columns == 2 ? AnyLayout(HStackLayout(alignment: .top, spacing: 24))
                                      : AnyLayout(VStackLayout(spacing: 12))
            layout {
                VStack(spacing: 12) {
                    ReadingRow("CPU", value(.percent, metrics?.cpuPercent))
                    ReadingRow(tr("Memory used"), value(.bytes, metrics?.memoryUsedBytes))
                    ReadingRow(tr("Capacity"), value(.bytes, metrics?.memoryTotalBytes))
                }
                VStack(spacing: 12) {
                    ReadingRow(tr("Disk read"), value(.rate, metrics?.diskReadBytesPerSec))
                    ReadingRow(tr("Disk write"), value(.rate, metrics?.diskWriteBytesPerSec))
                    ReadingRow(tr("Received"), value(.rate, metrics?.networkRxBytesPerSec))
                    ReadingRow(tr("Sent"), value(.rate, metrics?.networkTxBytesPerSec))
                }
            }
        }
        Section("CPU") {
            LiveMetricChart(device: key, traceID: buffer.traceID, history: buffer.history, thresholds: monitor.preferences.thresholds[.cpu],
                            cursor: Binding(get: { settings.cursor }, set: { settings.cursor = $0 }))
        }
    }

    private func observe(_ input: Subscription) async {
        guard input == subscription, !Task.isCancelled else { return }
        let token = UUID()
        revision = token
        if let previous = buffer.last,
           DeviceKey(previous.deviceId) != input.key || previous.topic != input.topic {
            buffer = LiveBuffer()
            connection = nil
            error = nil
        }
        buffer.suspend()
        guard input.enabled, let scope = input.scope else { return }
        error = nil
        let hub = monitor.hub
        var nextProbe = Date.distantPast
        var failures = 0
        while !Task.isCancelled && token == revision && monitor.session?.id == scope && input == subscription {
            let begin = Date()
            var delay = Double(input.interval)
            do {
                if begin >= nextProbe {
                    let state = try await monitor.reads.read(scope: scope, key: .connection(input.key)) {
                        try await hub.liveConnection(scope: scope, deviceId: input.key.rawValue)
                    }
                    guard !Task.isCancelled, token == revision, input == subscription else { return }
                    if state.sessionId != buffer.last?.sessionId || state.state != "ready" {
                        buffer = LiveBuffer()
                    }
                    connection = state
                    error = nil
                    nextProbe = begin.addingTimeInterval(state.state == "ready" ? 10 : 2)
                }
                if let state = connection, state.state == "ready" {
                    guard let session = state.sessionId, !session.isEmpty else { throw HubError.invalidResponse }
                    guard state.capabilities.contains(input.topic) else {
                        buffer = LiveBuffer()
                        error = .unavailable(status: 422)
                        return
                    }
                    let start = Date()
                    let snapshot = try await monitor.reads.read(scope: scope, key: .live(key, input.topic, session)) {
                        try await hub.live(scope: scope, deviceId: input.key.rawValue, topic: input.topic, sessionId: session)
                    }
                    guard !Task.isCancelled, token == revision, input == subscription else { return }
                    if Date().timeIntervalSince(start) > 6 { throw HubError.timeout }
                    let trace = buffer.traceID
                    if buffer.accept(snapshot, for: key, topic: input.topic, session: session,
                                     started: start, now: Date(), interval: input.interval) {
                        if trace != buffer.traceID { settings.cursor = nil }
                        retryDeadline = nil
                        error = nil
                        failures = 0
                    }
                    delay = max(0.2, delay - Date().timeIntervalSince(begin))
                } else {
                    delay = max(2, delay)
                }
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, token == revision, input == subscription else { return }
                let reason = error as? HubError ?? .offline
                self.error = reason
                buffer.suspend()
                failures += 1
                delay = min(60, Double(input.interval) * pow(2, Double(min(6, failures))))
                switch reason {
                case .expired, .forbidden:
                    buffer = LiveBuffer()
                    await monitor.handle(reason, scope: scope)
                    return
                case .unavailable(422), .unavailable(404):
                    buffer = LiveBuffer()
                    return
                case .rateLimited(let seconds):
                    retryDeadline = Date.now.addingTimeInterval(Double(max(1, seconds)))
                    delay = max(delay, Double(seconds))
                case .unavailable(502), .unavailable(504), .timeout: break
                default:
                    connection = nil
                    buffer = LiveBuffer()
                    nextProbe = .distantPast
                }
            }
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
        }
    }
}
