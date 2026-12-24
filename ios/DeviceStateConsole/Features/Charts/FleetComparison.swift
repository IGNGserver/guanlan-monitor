import Foundation

/// One overview response feeds all groups. Selection and ranking use device
/// keys, never the display name or the order in which responses arrived.
struct FleetComparison: Sendable {
    static let limit = 6
    let chart: ChartPresentation
    let selected: [DeviceKey]
    let total: Int
    let missingCapacity: Int
    let partial: Bool

    private struct Peer {
        let key: DeviceKey
        let name: String
        let online: Bool
        let pinned: Bool
        let readings: FleetMetric.Readings
        let peak: Double
    }

    init(rows: [OverviewInstanceSeries], fleet: FleetHealth, group: [DeviceKey]?,
         metric: FleetMetric, window: HistoryWindow, sampling: SeriesSampling?,
         manual: [DeviceKey], preferred: [DeviceKey]) {
        let allowed = group.map { Set($0) }
        let pins = Set(preferred)
        var peers: [DeviceKey: Peer] = [:]
        for row in rows {
            let key = DeviceKey(row.deviceId)
            guard allowed?.contains(key) != false, let device = fleet[key] else { continue }
            let readings = metric.readings(row, summary: device)
            let online = device.state == .online
            let label = fleet.name(of: device) + (online ? "" : " · " + device.state.label)
            peers[key] = Peer(key: key, name: label, online: online, pinned: pins.contains(key),
                              readings: readings, peak: readings.points.lazy.map(\.value).max() ?? -1)
        }
        total = allowed?.count ?? fleet.devices.count
        missingCapacity = peers.values.filter(\.readings.missingCapacity).count
        var seen = Set<DeviceKey>()
        let requested = manual.filter { seen.insert($0).inserted }.compactMap { peers[$0] }
        let candidates = requested.isEmpty ? peers.values.filter { !$0.readings.points.isEmpty }.sorted { lhs, rhs in
            if lhs.online != rhs.online { return lhs.online }
            if lhs.pinned != rhs.pinned { return lhs.pinned }
            if lhs.peak != rhs.peak { return lhs.peak > rhs.peak }
            return lhs.key.rawValue.utf8.lexicographicallyPrecedes(rhs.key.rawValue.utf8)
        } : requested
        let devices = candidates.prefix(Self.limit)
        selected = devices.map(\.key)
        partial = devices.contains(where: \.readings.partial)

        // Resolve palette collisions in a stable key order, independently of
        // which device currently has the highest peak.
        var colors: [DeviceKey: Int] = [:]
        for key in selected.sorted(by: { $0.rawValue.utf8.lexicographicallyPrecedes($1.rawValue.utf8) }) {
            var index = key.rawValue.utf8.reduce(0) { ($0 * 31 + Int($1)) % Self.limit }
            while colors.values.contains(index) { index = (index + 1) % Self.limit }
            colors[key] = index
        }
        let traces = devices.map { peer in
            Trace(id: Data(peer.key.rawValue.utf8).base64EncodedString(), name: peer.name,
                  points: peer.readings.points, budget: 120, bucket: window.bucketSeconds,
                  sampling: metric.resource == .network ? nil : sampling, colorIndex: colors[peer.key])
        }
        chart = ChartPresentation(traces: traces, unit: metric.unit)
    }
}
