import SwiftUI

func tr(_ key: String) -> String {
    NSLocalizedString(key, tableName: "History", comment: "")
}

enum DevicePanel: Hashable { case overview, hardware }

@MainActor @Observable
final class HistorySelection {
    var window: HistoryWindow
    var metric: String?
    var sources: [String]
    var cursor: Date?

    init(window: HistoryWindow = .hour, metric: String? = nil, sources: [String] = [], cursor: Date? = nil) {
        self.window = window
        self.metric = metric
        self.sources = sources
        self.cursor = cursor
    }
}

struct LivePreferences {
    var topic: LiveTopic = .metrics
    var interval = 1
    var paused = false
    var cursor: Date?
}

@MainActor @Observable
final class DashboardState {
    var window: HistoryWindow = .fiveMinutes {
        didSet {
            if oldValue != window {
                cursor = nil
                cancelRefresh()
            }
        }
    }
    var cursor: Date?
    var focusedMetric: Resource?
    var expandedMetric: Resource?
    var sources: [Resource: String] = [:]
    var retry = 0
    @ObservationIgnored fileprivate(set) var page = ReadPage<MetricsResponse>()
    private var pull: UUID?
    var pulling: Bool { pull != nil }

    func refresh(_ device: DeviceKey, monitor: Monitor) async {
        guard !pulling, let scope = monitor.session?.id else { return }
        let selected = window
        let start = ContinuousClock.now
        let id = UUID()
        pull = id
        defer { if pull == id { pull = nil } }
        await monitor.refresh()
        guard pull == id, !Task.isCancelled, monitor.session?.id == scope, monitor.confirmed,
              monitor.fleet[device] != nil, !monitor.accessDenied, window == selected else { return }
        await page.refreshAfterInventory(monitor.metricsKey(device, selected), scope: scope, since: start)
    }

    func cancelRefresh() {
        pull = nil
        page.cancelHandoff()
    }
}

/// Belongs to one window, above the split/stack layout transition.
@MainActor @Observable
final class Investigation {
    var panels: [DeviceKey: DevicePanel] = [:]
    @ObservationIgnored var history: [Destination: HistorySelection] = [:]
    let historyPage = ReadPage<MetricsResponse>()
    var traffic: [DeviceKey: TrafficQuery] = [:]
    let trafficPage = ReadPage<TrafficCalendarResponse>()
    var trafficRetry = 0
    var live: [DeviceKey: LivePreferences] = [:]
    var processTables: [DeviceKey: ProcessTableState] = [:]
    let overview = ReadPage<OverviewMetricsResponse>()
    @ObservationIgnored private var dashboards: [DeviceKey: DashboardState] = [:]
    @ObservationIgnored private var recentDashboards: [DeviceKey] = []

    func selection(for route: Destination) -> HistorySelection {
        if let saved = history[route] { return saved }
        let selection = HistorySelection()
        history[route] = selection
        return selection
    }

    func retainDevices(_ keys: Set<DeviceKey>) {
        dashboards = dashboards.filter { keys.contains($0.key) }
        recentDashboards.removeAll { !keys.contains($0) }
        history = history.filter { keys.contains($0.key.deviceKey) }
        panels = panels.filter { keys.contains($0.key) }
        live = live.filter { keys.contains($0.key) }
        traffic = traffic.filter { keys.contains($0.key) }
        processTables = processTables.filter { keys.contains($0.key) }
        comparison.removeAll { !keys.contains($0) }
        if case .metrics(let key, _, _) = historyPage.query, !keys.contains(key) {
            historyPage.clear()
        }
        if case .traffic(let key, _) = trafficPage.query, !keys.contains(key) {
            trafficPage.clear()
        }
    }

    func dashboard(for key: DeviceKey) -> DashboardState {
        let state = dashboards[key] ?? DashboardState()
        dashboards[key] = state
        if recentDashboards.last != key {
            recentDashboards.removeAll { $0 == key }
            recentDashboards.append(key)
            // Keep lightweight interaction state when returning to another
            // device, without retaining an entire fleet of metrics responses.
            if recentDashboards.count > 3 {
                dashboards[recentDashboards.removeFirst()]?.page = ReadPage()
            }
        }
        return state
    }

    var overviewWindow = HistoryWindow.hour {
        didSet { if overviewWindow != oldValue { fleetCursor = nil } }
    }
    static let overviewBudget = 120
    var overviewKey: ReadKey { .overview(overviewWindow, Self.overviewBudget) }
    var overviewRetry = 0
    var comparison: [DeviceKey] = []
    var fleetMetric: FleetMetric = .cpu
    var fleetCursor: Date?
    var requestedLargeOverview = false
}

extension ReadingUnit {
    func format(_ value: Double?) -> String {
        guard let value, value.isFinite else { return tr("Unavailable") }
        let number = value.formatted(.number.precision(.fractionLength(0...2)))
        switch self {
        case .percent: return (value / 100).formatted(.percent.precision(.fractionLength(0...2)))
        case .bytes, .rate:
            let units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"]
            var exponent = 0
            var scaled = value
            while abs(scaled) >= 1024 && exponent < units.count - 1 {
                exponent += 1
                scaled /= 1024
            }
            return scaled.formatted(.number.precision(.fractionLength(0...2))) + " " +
                units[exponent] + (self == .rate ? "/s" : "")
        case .celsius: return number + " °C"
        case .megahertz: return number + " MHz"
        case .rpm: return number + " rpm"
        case .count: return number
        }
    }
}

extension MetricCondition {
    var title: String {
        switch self {
        case .direct: tr("Reported")
        case .derived: tr("Derived")
        case .stale: tr("Last reading")
        case .disabled: tr("Collection disabled")
        case .unavailable: tr("Unavailable")
        case .notApplicable: tr("Not applicable")
        }
    }
}

struct ReadingRow: View {
    let label: String
    let value: String

    init(_ title: String, _ value: String) {
        self.label = title
        self.value = value
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline) {
                Text(label).fixedSize()
                Spacer(minLength: 12)
                Text(value).fixedSize()
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(label).font(.subheadline).foregroundStyle(.secondary)
                Text(value)
            }
        }
        .monospacedDigit()
        .accessibilityElement(children: .combine)
    }
}

/// The view's task owns the loop. A pull joins its current attempt or wakes
/// the idle loop. A completed attempt never waits for the next poll.
@MainActor
final class ReadCycle {
    private let events = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
    private var alarm: Task<Void, Never>?
    private var waiters = [UUID: CheckedContinuation<Void, Never>]()
    private var scheduled = false
    private var reading = false
    private var ended = false
    var waitingRefreshes: Int { waiters.count }

    func refresh() async {
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                guard !ended, !Task.isCancelled else { return continuation.resume() }
                waiters[id] = continuation
                if !reading { wake() }
            }
        } onCancel: {
            Task { @MainActor in self.waiters.removeValue(forKey: id)?.resume() }
        }
    }

    func run(first: ContinuousClock.Instant?,
             attempt: () async -> ContinuousClock.Instant?) async {
        defer { finish() }
        schedule(first)
        for await _ in events.stream {
            guard !ended, !Task.isCancelled else { return }
            scheduled = false
            reading = true
            let next = await attempt()
            reading = false
            complete()
            guard !ended, !Task.isCancelled else { return }
            schedule(next)
        }
    }

    // A yielded event may already have been handed to the iterator while
    // its MainActor continuation is still queued. Don't enqueue a second read.
    private func wake() {
        guard !scheduled, !ended else { return }
        alarm?.cancel()
        scheduled = true
        events.continuation.yield()
    }

    private func schedule(_ deadline: ContinuousClock.Instant?) {
        guard !scheduled, let deadline else { return }
        if deadline <= .now {
            wake()
        } else {
            alarm = Task { [weak self] in
                do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                if !Task.isCancelled { self?.wake() }
            }
        }
    }

    private func complete() {
        for waiter in waiters.values { waiter.resume() }
        waiters.removeAll()
    }

    func finish() {
        ended = true
        alarm?.cancel()
        events.continuation.finish()
        complete()
    }
}

@MainActor @Observable
final class ReadPage<Value: Sendable> {
    private(set) var value: Value?
    private(set) var failure: HubError?
    private(set) var retryDeadline: Date?
    private(set) var query: ReadKey?
    private(set) var revisionNumber = UUID()
    private(set) var loading = false
    private(set) var started: ContinuousClock.Instant?
    private var sessionID: UUID?
    private var nextRefresh: ContinuousClock.Instant?
    private var lastRetry: Int?
    private var cycle: ReadCycle?
    private var handoff: ReadCycle?

    func matches(_ key: ReadKey, scope: UUID?) -> Bool {
        scope != nil && sessionID == scope && query == key
    }

    func clear() {
        cancelHandoff()
        cycle?.finish()
        cycle = nil
        loading = false
        started = nil
        revisionNumber = UUID()
        sessionID = nil
        query = nil
        value = nil
        failure = nil
        retryDeadline = nil
        lastRetry = nil
        nextRefresh = nil
    }

    func refresh(_ key: ReadKey, scope: UUID?) async {
        guard matches(key, scope: scope), (retryDeadline ?? .distantPast) <= .now else { return }
        await cycle?.refresh()
    }

    private func select(_ key: ReadKey, scope: UUID) {
        if !matches(key, scope: scope) {
            clear()
            sessionID = scope
            query = key
        }
    }

    func cancelHandoff() {
        handoff?.finish()
        handoff = nil
    }

    func refreshAfterInventory(_ key: ReadKey, scope: UUID, since start: ContinuousClock.Instant) async {
        select(key, scope: scope)
        // The new budget's first attempt might already have finished while
        // inventory was publishing. Otherwise join it or reserve its cycle.
        if !loading, let started, started >= start { return }
        if cycle != nil { return await refresh(key, scope: scope) }
        guard (retryDeadline ?? .distantPast) <= .now else { return }
        let owner = handoff ?? ReadCycle()
        handoff = owner
        await owner.refresh()
        if handoff === owner { cancelHandoff() }
    }

    func load(_ key: ReadKey, monitor: Monitor, repeatEvery interval: Int?, retry: Int,
              fetch: @escaping @Sendable (HubClient, UUID) async throws -> Value) async {
        guard let scope = monitor.session?.id, !monitor.accessDenied, !Task.isCancelled else { return }
        select(key, scope: scope)
        cycle?.finish()
        let owner = handoff ?? ReadCycle()
        handoff = nil
        cycle = owner
        loading = false
        defer {
            if cycle === owner { cycle = nil; loading = false }
        }

        // Passive reattachment preserves both polls and the 30s traffic throttle.
        let first: ContinuousClock.Instant?
        if retry == lastRetry, let nextRefresh, nextRefresh > .now {
            first = interval == nil ? nil : nextRefresh
        } else { first = .now }
        lastRetry = retry
        var failures = 0
        await owner.run(first: first) {
            guard cycle === owner, monitor.session?.id == scope, !monitor.accessDenied else { return nil }
            started = .now
            retryDeadline = nil
            loading = true
            defer { if cycle === owner { loading = false } }
            var retryAfter = 0
            do {
                let result = try await monitor.reads.read(scope: scope, key: key) { [hub = monitor.hub] in
                    try await fetch(hub, scope)
                }
                guard !Task.isCancelled, cycle === owner, monitor.session?.id == scope,
                      !monitor.accessDenied else { return nil }
                value = result
                revisionNumber = UUID()
                failure = nil
                failures = 0
            } catch is CancellationError {
                return nil
            } catch {
                guard !Task.isCancelled, cycle === owner, monitor.session?.id == scope else { return nil }
                let reason = error as? HubError ?? .offline
                failure = reason
                failures += 1
                await monitor.handle(reason, scope: scope)
                guard !Task.isCancelled, cycle === owner, monitor.session?.id == scope else { return nil }
                if case .rateLimited(let seconds) = reason {
                    retryAfter = max(1, seconds)
                    retryDeadline = Date.now.addingTimeInterval(TimeInterval(retryAfter))
                }
                switch reason {
                case .unavailable(404), .unavailable(422), .expired, .forbidden: return nil
                default: break
                }
            }
            guard let interval else {
                nextRefresh = .now.advanced(by: .seconds(max(30, retryAfter)))
                return nil
            }
            let base = PollPolicy.delay(base: interval, failures: failures, constrained: monitor.constrained)
            let delay = failures > 0 ? min(120, Double(base) * .random(in: 1...1.1)) : Double(base)
            nextRefresh = .now.advanced(by: .seconds(max(delay, Double(retryAfter))))
            return nextRefresh
        }
    }
}

struct ReadStatus: View {
    let failure: HubError
    let retained: Bool
    let loading: Bool
    let deadline: Date?
    let retry: () -> Void

    init<Value>(page: ReadPage<Value>, failure: HubError, retained: Bool, retry: @escaping () -> Void) {
        self.failure = failure
        self.retained = retained
        loading = page.loading
        deadline = page.retryDeadline
        self.retry = retry
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if retained { Text("Last known readings").font(.caption).foregroundStyle(.secondary) }
            Label(failure == .unavailable(status: 404)
                  ? tr("Only the Hub record is available. Refresh the directory to check for changes.")
                  : failure.message, systemImage: "exclamationmark.triangle")
            Button(tr("Retry"), action: retry)
                .buttonStyle(.borderless)
                .disabled(loading)
                .retryCooldown(deadline)
        }
    }
}

extension Monitor {
    func metricsKey(_ device: DeviceKey, _ window: HistoryWindow) -> ReadKey {
        .metrics(device, window.rawValue, constrained ? 120 : 240)
    }
}

extension ReadPage where Value == MetricsResponse {
    func metrics(for device: DeviceKey, window: HistoryWindow, monitor: Monitor) -> MetricsResponse? {
        guard matches(monitor.metricsKey(device, window), scope: monitor.session?.id),
              let value, value.device.key == device, HistoryWindow(wire: value.window) == window else { return nil }
        return value
    }
}

struct QueryTask: Hashable {
    let key: ReadKey
    let active: Bool
    let retry: Int
    var scope: UUID?
}

extension View {
    @MainActor func readMetrics(_ page: ReadPage<MetricsResponse>, monitor: Monitor, device: DeviceKey,
                     window: HistoryWindow, active: Bool, retry: Int) -> some View {
        let budget = monitor.constrained ? 120 : 240
        let key = ReadKey.metrics(device, window.rawValue, budget)
        return self.task(id: QueryTask(key: key, active: active, retry: retry, scope: monitor.session?.id)) {
            guard active else { return }
            await page.load(key, monitor: monitor, repeatEvery: window.pollSeconds, retry: retry) { hub, scope in
                try await hub.metrics(scope: scope, deviceId: device.rawValue,
                                      window: window.rawValue, pointBudget: budget)
            }
        }
    }
}
