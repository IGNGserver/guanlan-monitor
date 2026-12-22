import SwiftUI

func tr(_ key: String) -> String {
    NSLocalizedString(key, tableName: "History", comment: "")
}

enum DevicePanel: Hashable { case overview, hardware, live }

struct HistorySelection {
    var window: HistoryWindow = .hour
    var metric: String?
    var sources: [String] = []
    var cursor: Date?
}

struct LivePreferences {
    var topic: LiveTopic = .metrics
    var interval = 1
    var paused = false
    var cursor: Date?
}

/// Belongs to one window, above the split/stack layout transition.
@MainActor @Observable
final class Investigation {
    var panels: [DeviceKey: DevicePanel] = [:]
    var history: [Destination: HistorySelection] = [:]
    var traffic: [DeviceKey: TrafficQuery] = [:]
    var live: [DeviceKey: LivePreferences] = [:]
    var processTables: [DeviceKey: ProcessTableState] = [:]
    let overview = ReadPage<OverviewMetricsResponse>()
    var overviewWindow = HistoryWindow.fiveMinutes {
        didSet { if overviewWindow != oldValue { fleetCursor = nil } }
    }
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

/// A refresh is always scoped to one visible query. The coordinator also
/// coalesces that query with any other scenes reading the same resource.
@MainActor @Observable
final class ReadPage<Value: Sendable> {
    private(set) var value: Value?
    private(set) var failure: HubError?
    private(set) var query: ReadKey?
    private var revision = UUID()
    private(set) var revisionNumber = UUID()

    func load(_ key: ReadKey, monitor: Monitor, repeatEvery interval: Int?,
              fetch: @escaping @Sendable (HubClient, UUID) async throws -> Value) async {
        guard let scope = monitor.session?.id, !monitor.accessDenied else { return }
        let request = UUID()
        revision = request
        if query != key {
            query = key
            value = nil
            failure = nil
        }
        var failures = 0
        while !Task.isCancelled, revision == request, monitor.session?.id == scope {
            var retryAfter = 0
            do {
                let result = try await monitor.reads.read(scope: scope, key: key) { [hub = monitor.hub] in
                    try await fetch(hub, scope)
                }
                guard !Task.isCancelled, revision == request, monitor.session?.id == scope else { return }
                value = result
                revisionNumber = UUID()
                failure = nil
                failures = 0
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, revision == request, monitor.session?.id == scope else { return }
                let reason = error as? HubError ?? .offline
                failure = reason
                failures += 1
                await monitor.handle(reason, scope: scope)
                if case .rateLimited(let seconds) = reason { retryAfter = seconds }
                if reason == .unavailable(status: 404) || reason == .expired || reason == .forbidden { return }
            }
            guard let interval else { return }
            let base = PollPolicy.delay(base: interval, failures: failures, constrained: monitor.constrained)
            let delay = failures > 0 ? min(120, Double(base) * .random(in: 1...1.1)) : Double(base)
            do { try await Task.sleep(for: .seconds(max(delay, Double(retryAfter)))) } catch { return }
        }
    }
}

struct ReadStatus: View {
    let failure: HubError?
    let waiting: Bool
    let retry: () -> Void

    var body: some View {
        if let failure {
            Group {
                Label(failure == .unavailable(status: 404)
                      ? tr("Only the Hub record is available. Refresh the directory to check for changes.")
                      : failure.message, systemImage: "exclamationmark.triangle")
                Button(tr("Retry"), action: retry)
            }
        } else if waiting {
            ProgressView(tr("Loading readings"))
        }
    }
}

struct QueryTask: Hashable {
    let key: ReadKey
    let active: Bool
    let retry: Int
}

extension View {
    @MainActor func readMetrics(_ page: ReadPage<MetricsResponse>, monitor: Monitor, device: DeviceKey,
                     window: HistoryWindow, active: Bool, retry: Int) -> some View {
        let budget = monitor.constrained ? 120 : 240
        let key = ReadKey.metrics(device, window.rawValue, budget)
        return self.task(id: QueryTask(key: key, active: active, retry: retry)) {
            guard active else { return }
            await page.load(key, monitor: monitor, repeatEvery: window.pollSeconds) { hub, scope in
                try await hub.metrics(scope: scope, deviceId: device.rawValue,
                                      window: window.rawValue, pointBudget: budget)
            }
        }
    }
}
