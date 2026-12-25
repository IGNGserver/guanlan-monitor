import Foundation

struct ContainerRates: Sendable {
    let rx: Double?
    let tx: Double?
    let read: Double?
    let write: Double?

    static func between(_ previous: LiveDocker, _ current: LiveDocker) -> [String: Self] {
        let elapsed = current.observedAt.timeIntervalSince(previous.observedAt)
        guard elapsed > 0, previous.engineId == current.engineId else { return [:] }
        let prior = Dictionary(previous.items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        func rate(_ before: Double?, _ after: Double?) -> Double? {
            guard let before, let after, before >= 0, after >= before else { return nil }
            return (after - before) / elapsed
        }
        var rates: [String: Self] = [:]
        for item in current.items {
            guard let old = prior[item.id] else { continue }
            rates[item.id] = Self(rx: rate(old.networkRxBytes, item.networkRxBytes),
                                  tx: rate(old.networkTxBytes, item.networkTxBytes),
                                  read: rate(old.blockReadBytes, item.blockReadBytes),
                                  write: rate(old.blockWriteBytes, item.blockWriteBytes))
        }
        return rates
    }
}

/// In-memory only. A gap, pause or new engine must not become a rate.
struct LiveBuffer: Sendable {
    private(set) var last: LiveSnapshot?
    private(set) var arrived: Date?
    private(set) var rates: [String: ContainerRates] = [:]
    private(set) var history = [LiveMetrics]()
    private(set) var traceID = UUID()
    private var requestIDs = [String]()
    private(set) var suspended = false

    /// Retain the last display in memory while the scene is inactive. It
    /// cannot supply a delta or extend a trace across a gap on resumption.
    mutating func suspend() {
        suspended = true
    }

    mutating func accept(_ response: LiveSnapshot, for device: DeviceKey, topic: LiveTopic,
                         session: String, started: Date, now: Date, interval: Int) -> Bool {
        guard DeviceKey(response.deviceId) == device, response.topic == topic,
              response.sessionId == session, !response.requestId.isEmpty,
              (0...6).contains(now.timeIntervalSince(started)) else { return false }
        if last?.sessionId != session || last?.topic != topic || last?.deviceId != response.deviceId {
            self = Self()
        }
        guard !requestIDs.contains(response.requestId),
              last.map({ $0.receivedAt <= response.receivedAt }) ?? true else { return false }
        requestIDs.append(response.requestId)
        if requestIDs.count > 120 { requestIDs.removeFirst() }
        // A slow reply can resume before the expiry task runs.
        let continuous = !expired(at: now, interval: interval)
        if !continuous {
            history.removeAll()
            traceID = UUID()
        }
        suspended = false
        rates = [:]
        switch response.data {
        case .metrics(let metrics):
            let date = metrics.observedAt
            if let previous = history.last, date <= previous.observedAt {
                history.removeAll()
                traceID = UUID()
            }
            history.append(metrics)
            history.removeAll { date.timeIntervalSince($0.observedAt) > 120 }
            if history.count > 120 { history.removeFirst() }
        case .docker(let docker):
            if continuous, case .docker(let prior) = last?.data { rates = ContainerRates.between(prior, docker) }
        case .processes: break
        }
        last = response
        arrived = now
        return true
    }

    func expired(at date: Date, interval: Int) -> Bool {
        guard !suspended, let arrived else { return true }
        return !(0..<Double(max(6, interval * 2))).contains(date.timeIntervalSince(arrived))
    }
}
