import Foundation

/// Prepared from a single device response. No card owns a network request.
struct DashboardSnapshot: Sendable {
    struct Card: Identifiable, Sendable {
        let id: Resource
        let data: ChartPresentation
        let conditions: [MetricCondition]
        let details: [String]
        let choices: [MetricChoice]
        let summary: Double?

        /// A secondary series (for example swap) must never be labelled as the
        /// primary metric. Throughput only combines both directions from the
        /// same observation. Single-sided readings carry an explicit qualifier.
        func reading(at cursor: Date?) -> (value: Double?, partial: Bool) {
            guard let date = cursor ?? data.timeline.last else { return (cursor == nil ? summary : nil, false) }
            let primary = data.traces.first?.nearest(to: date)
            if data.unit != .rate { return (primary?.value ?? (cursor == nil ? summary : nil), false) }
            let secondary = data.traces.dropFirst().first?.nearest(to: date)
            if let primary, let secondary, primary.timestamp == secondary.timestamp {
                return (primary.value + secondary.value, false)
            }
            return ((primary?.timestamp == date ? primary?.value : nil) ??
                    (secondary?.timestamp == date ? secondary?.value : nil) ?? primary?.value ?? secondary?.value, true)
        }
    }

    let cards: [Card]
    let response: MetricsResponse

    init(response: MetricsResponse, budget: Int) {
        self.response = response
        let range = response.rangeStart...response.rangeEnd
        let bucket = HistoryWindow(wire: response.window)?.bucketSeconds
        let latest = response.latest
        var result: [Card] = []

        func add(_ resource: Resource, keys: [String], unit: ReadingUnit,
                 details: [String?] = [], optional: Bool = false) {
            var choices = response.choices(for: resource)
            let useTemperatures = resource == .temperature &&
                !choices.contains { choice in choice.sources.contains { !$0.samples.isEmpty } }
            if useTemperatures {
                choices = [Resource.cpu, .gpu].compactMap { block in
                    response.choices(for: block).first { $0.unit == .celsius }
                }
            }
            var traces: [Trace] = []
            var conditions: [MetricCondition] = []
            for key in useTemperatures ? ["cpuTemperature", "gpuTemperature"] : keys {
                guard let choice = choices.first(where: { $0.key == key && $0.unit == unit }) else { continue }
                let sources = choice.sources
                let selected = sources.first?.instance == nil ? sources.prefix(1) : sources.prefix(3)
                for source in selected {
                    let samples = unit == .percent ? source.samples.filter { (0...100).contains($0.value) } : source.samples
                    let style = source.instance == nil ? choice.colorIndex : traces.count
                    let name: String
                    if useTemperatures { name = tr(key == "cpuTemperature" ? "CPU temperature" : "GPU temperature") }
                    else { name = source.instance == nil ? tr(choice.name) : source.name }
                    let trace = Trace(id: key + ":" + source.id, name: name, points: samples,
                                      budget: budget, bucket: bucket,
                                      sampling: resource == .network ? nil : response.sampling,
                                      range: range, colorIndex: style)
                    if !trace.samples.isEmpty || traces.isEmpty || unit == .rate || source.condition == .disabled {
                        traces.append(trace)
                        conditions.append(source.condition)
                    }
                }
            }
            let information = details.compactMap { $0 }
            if optional, traces.allSatisfy({ $0.samples.isEmpty }), information.isEmpty, choices.isEmpty { return }
            let hasSummary = unit == .percent && (conditions.first == .direct || conditions.first == .derived)
            result.append(Card(id: resource, data: ChartPresentation(traces: traces, unit: unit, range: range),
                               conditions: conditions, details: information, choices: choices,
                               summary: hasSummary ? response.device.percentage(resource) : nil))
        }

        func reading(_ label: String, _ value: Double?, _ unit: ReadingUnit, metric: String) -> String? {
            let source = response.condition(metric)
            guard source == .direct || source == .derived || source == .stale, let value, value.isFinite else { return nil }
            let suffix = source == .direct ? "" : " · " + source.title
            return tr(label) + " " + unit.format(value) + suffix
        }
        func capacity(_ used: Double?, _ total: Double?, metric: String) -> String? {
            guard let used, used >= 0, let total, total > 0,
                  let label = reading("Used", used, .bytes, metric: metric) else { return nil }
            return label + " / " + ReadingUnit.bytes.format(total)
        }

        add(.cpu, keys: ["cpuUsage"], unit: .percent, details: [
            reading("Frequency", latest.cpuFrequencyMHz, .megahertz, metric: "cpuFrequency"),
            reading("Temperature", latest.cpuTemperatureC, .celsius, metric: "cpuTemperature"),
            reading("Processes", latest.system?.processCount.map(Double.init), .count, metric: "systemOverview")
        ])
        add(.memory, keys: ["memoryUsage", "swapUsage"], unit: .percent, details: [
            capacity(latest.memoryUsedBytes, latest.memoryTotalBytes, metric: "memoryUsage"),
            reading("Swap used", latest.swapUsedBytes, .bytes, metric: "swapUsage")
        ])
        add(.disk, keys: ["diskRead", "diskWrite"], unit: .rate, details: [
            capacity(latest.diskUsedBytes, latest.diskTotalBytes, metric: "diskUsage"),
            latest.disks.compactMap { disk in disk.healthStatus.map { disk.name + " · " + $0 } }.first
        ])
        add(.network, keys: ["networkRxRate", "networkTxRate"], unit: .rate, details: [
            latest.networkInterfaces.first?.name
        ])
        add(.gpu, keys: ["gpuUsage", "gpuMemory"], unit: .percent, details: [
            latest.gpus.first?.name,
            reading("Video memory used", latest.gpus.first?.memoryUsedBytes, .bytes, metric: "gpuMemory"),
            reading("Temperature", latest.gpus.first?.temperatureC, .celsius, metric: "gpuTemperature")
        ])
        let sensor = latest.temperatureSensors.first { $0.status == "valid" }
        add(.temperature, keys: ["temperatureSources"], unit: .celsius, details: [
            sensor.map { ($0.displayName ?? $0.rawName) + " · " + $0.source }
        ])
        add(.storage, keys: ["storagePools"], unit: .percent, details: [
            latest.storagePools.first?.name,
            reading("Available", latest.storagePools.first?.availableBytes, .bytes, metric: "storagePools"),
            latest.storagePools.first?.health
        ], optional: true)
        add(.fan, keys: ["fanRpm"], unit: .rpm, details: [
            latest.fans.first?.label,
            reading("Speed", latest.fans.first?.rpm, .rpm, metric: "fanRpm")
        ], optional: true)
        cards = result
    }
}
