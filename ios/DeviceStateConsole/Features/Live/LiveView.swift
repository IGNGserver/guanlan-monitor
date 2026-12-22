import SwiftUI

private extension LiveTopic {
    var title: String {
        switch self {
        case .metrics: tr("Metrics")
        case .processes: tr("Processes")
        case .docker: "Docker"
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
    @State private var buffer = LiveBuffer()
    @State private var connection: LiveConnection?
    @State private var error: HubError?
    @State private var retry = 0
    @State private var revision = UUID()

    private var settings: LivePreferences {
        get { router.investigation.live[key] ?? .init() }
        nonmutating set { router.investigation.live[key] = newValue }
    }

    private struct Subscription: Hashable {
        let key: DeviceKey
        let topic: LiveTopic
        let interval: Int
        let enabled: Bool
        let retry: Int
    }

    private var subscription: Subscription {
        let active = phase == .active && visibleStack && !settings.paused && router.currentDestination == .live(key)
            && !router.showingSettings && monitor.confirmed
        return Subscription(key: key, topic: settings.topic, interval: settings.interval, enabled: active, retry: retry)
    }

    var body: some View {
        GeometryReader { proxy in
            List {
                controls
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    status(now: context.date)
                }
                if let response = buffer.last, response.topic == settings.topic {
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
        .task(id: subscription) { await observe(subscription) }
        .task(id: buffer.arrived) {
            guard let arrival = buffer.arrived, !settings.paused else { return }
            do { try await Task.sleep(for: .seconds(max(6, settings.interval * 2))) } catch { return }
            if arrival == buffer.arrived, !settings.paused { buffer = LiveBuffer() }
        }
    }

    private var controls: some View {
        Section {
            Picker(tr("Topic"), selection: Binding(get: { settings.topic }, set: { topic in
                buffer = LiveBuffer()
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
            .designChoicePicker(accessibilitySize: textSize.isAccessibilitySize)
        } header: { Text(monitor.fleet[key]?.displayName ?? tr("Device")) }
          footer: { Text(tr("Live data is read only while this panel is open. A disconnected agent can still have history.")) }
    }

    private var pauseButton: some View {
        Button { settings.paused.toggle() } label: {
            Label(settings.paused ? tr("Resume") : tr("Pause"), systemImage: settings.paused ? "play" : "pause")
        }
        .accessibilityIdentifier("live.pause")
        .designHaptic(.lightImpact, trigger: settings.paused)
    }

    private func status(now: Date) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if settings.paused {
                Label(tr("Paused"), systemImage: "pause.circle")
            } else if !monitor.confirmed {
                Label(tr("Waiting for Hub validation"), systemImage: "clock")
            } else if let error {
                Label(error == .unavailable(status: 503) ? tr("Live connection unavailable") : error.message,
                      systemImage: "exclamationmark.triangle")
            } else if let connection, connection.state != "ready" {
                Label(connection.state == "connecting" ? tr("Connecting") : tr("Disconnected"), systemImage: "bolt.slash")
            } else if buffer.expired(at: now, interval: settings.interval) {
                Label(tr("Waiting for a sample"), systemImage: "clock")
            } else {
                Label(tr("Live"), systemImage: "waveform.path.ecg")
            }
            if let conflict = connection?.identityConflictAt {
                ReadingRow(tr("Identity conflict"), conflict.formatted(date: .abbreviated, time: .standard))
            }
            if let response = buffer.last {
                ReadingRow(tr("Observed"), response.data.observedAt.formatted(date: .abbreviated, time: .standard))
                HStack {
                    Text(tr("Received"))
                    Text(response.receivedAt, style: .relative).monospacedDigit()
                }
            }
            if !settings.paused, error != nil || connection?.state == "disconnected" {
                Button(tr("Retry")) { retry += 1 }
            }
        }
        .font(.subheadline)
    }

    @ViewBuilder private func metricsSection(_ metrics: LiveMetrics, columns: Int) -> some View {
        Section {
            let layout = columns == 2 ? AnyLayout(HStackLayout(alignment: .top, spacing: 24))
                                      : AnyLayout(VStackLayout(spacing: 12))
            layout {
                VStack(spacing: 12) {
                    ReadingRow("CPU", ReadingUnit.percent.format(metrics.cpuPercent))
                    ReadingRow(tr("Memory used"), ReadingUnit.bytes.format(metrics.memoryUsedBytes))
                    ReadingRow(tr("Capacity"), ReadingUnit.bytes.format(metrics.memoryTotalBytes))
                }
                VStack(spacing: 12) {
                    ReadingRow(tr("Disk read"), ReadingUnit.rate.format(metrics.diskReadBytesPerSec))
                    ReadingRow(tr("Disk write"), ReadingUnit.rate.format(metrics.diskWriteBytesPerSec))
                    ReadingRow(tr("Received"), ReadingUnit.rate.format(metrics.networkRxBytesPerSec))
                    ReadingRow(tr("Sent"), ReadingUnit.rate.format(metrics.networkTxBytesPerSec))
                }
            }
        }
        Section("CPU") {
            let cpu = buffer.history.compactMap { sample in
                sample.cpuPercent.map { SamplePoint(timestamp: sample.observedAt, value: $0) }
            }
            TraceChart(traces: [Trace(id: "cpu", name: "CPU", points: cpu)], unit: .percent,
                       thresholds: monitor.preferences.thresholds[.cpu],
                       cursor: Binding(get: { settings.cursor }, set: { settings.cursor = $0 }))
        }
    }

    private func observe(_ input: Subscription) async {
        let token = UUID()
        revision = token
        guard input.enabled, let scope = monitor.session?.id else {
            if !settings.paused { buffer = LiveBuffer() }
            return
        }
        // Resuming starts a fresh delta baseline, including after a pause.
        buffer = LiveBuffer()
        connection = nil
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
                    if state.sessionId != connection?.sessionId || state.state != "ready" { buffer = LiveBuffer() }
                    connection = state
                    error = nil
                    nextProbe = begin.addingTimeInterval(state.state == "ready" ? 10 : 2)
                }
                if let state = connection, state.state == "ready", let session = state.sessionId {
                    guard state.capabilities.contains(input.topic) else {
                        error = .unavailable(status: 422)
                        return
                    }
                    let start = Date()
                    let snapshot = try await monitor.reads.read(scope: scope, key: .live(key, input.topic, session)) {
                        try await hub.live(scope: scope, deviceId: input.key.rawValue, topic: input.topic, sessionId: session)
                    }
                    guard !Task.isCancelled, token == revision, input == subscription else { return }
                    if Date().timeIntervalSince(start) > 6 { throw HubError.timeout }
                    if buffer.accept(snapshot, for: key, topic: input.topic, session: session, started: start, now: Date()) {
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
                case .rateLimited(let seconds): delay = max(delay, Double(seconds))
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
