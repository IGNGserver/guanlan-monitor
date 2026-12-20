import Foundation

func validateUniqueIDs<T: Identifiable>(_ items: [T]) throws where T.ID == String {
    var seen = Set<Data>()
    for item in items {
        guard !item.id.isEmpty, seen.insert(Data(item.id.utf8)).inserted else {
            throw HubError.invalidResponse
        }
    }
}

extension HubClient {
    private func metricsQuery(window: String, pointBudget: Int) -> [URLQueryItem] {
        [
            URLQueryItem(name: "window", value: window),
            URLQueryItem(name: "pointBudget", value: String(min(max(pointBudget, 16), 2000)))
        ]
    }

    func version(scope: UUID) async throws -> SystemVersionInfo {
        try await get(SystemVersionInfo.self, scope: scope, path: ["system", "version"])
    }

    func overview(scope: UUID, window: String, pointBudget: Int = 120) async throws -> OverviewMetricsResponse {
        let result = try await get(OverviewMetricsResponse.self, scope: scope, path: ["overview", "metrics"],
                                   query: metricsQuery(window: window, pointBudget: pointBudget))
        guard result.window == window else { throw HubError.invalidResponse }
        try validateUniqueIDs(result.instances)
        return result
    }

    func detail(scope: UUID, deviceId: String) async throws -> DeviceSummary {
        let result = try await get(DeviceSummary.self, scope: scope, path: ["devices", deviceId])
        guard result.deviceId.utf8.elementsEqual(deviceId.utf8) else { throw HubError.invalidResponse }
        return result
    }

    func metrics(
        scope: UUID, deviceId: String, window: String, pointBudget: Int = 240
    ) async throws -> MetricsResponse {
        let result = try await get(MetricsResponse.self, scope: scope, path: ["devices", deviceId, "metrics"],
                                   query: metricsQuery(window: window, pointBudget: pointBudget))
        guard result.device.deviceId.utf8.elementsEqual(deviceId.utf8),
              result.window == window, result.rangeStart < result.rangeEnd,
              result.incremental != true else { throw HubError.invalidResponse }
        let latest = result.latest
        try validateUniqueIDs(latest.cpuPackages)
        try validateUniqueIDs(latest.disks)
        try validateUniqueIDs(latest.storagePools)
        try validateUniqueIDs(latest.networkInterfaces)
        try validateUniqueIDs(latest.gpus)
        try validateUniqueIDs(latest.temperatureSensors)
        try validateUniqueIDs(latest.fans)
        let series = result.series
        try validateUniqueIDs(series.cpus)
        try validateUniqueIDs(series.disks)
        try validateUniqueIDs(series.storagePools)
        try validateUniqueIDs(series.networks)
        try validateUniqueIDs(series.gpus)
        try validateUniqueIDs(series.temperatureSensors)
        try validateUniqueIDs(series.fans)
        return result
    }

    func metricConfig(scope: UUID, deviceId: String) async throws -> DeviceMetricConfigResponse {
        let result = try await get(DeviceMetricConfigResponse.self, scope: scope,
                                   path: ["devices", deviceId, "metric-config"])
        guard result.deviceId.utf8.elementsEqual(deviceId.utf8) else { throw HubError.invalidResponse }
        return result
    }

    func traffic(
        scope: UUID, deviceId: String, mode: TrafficCalendarMode, anchor: Date, selectedStart: Date? = nil
    ) async throws -> TrafficCalendarResponse {
        var query = [
            URLQueryItem(name: "mode", value: mode.rawValue),
            URLQueryItem(name: "anchor", value: HubJSON.timestamp(anchor))
        ]
        if let selectedStart {
            query.append(URLQueryItem(name: "selectedStart", value: HubJSON.timestamp(selectedStart)))
        }
        let result = try await get(TrafficCalendarResponse.self, scope: scope,
                                   path: ["devices", deviceId, "traffic-calendar"], query: query)
        guard result.mode == mode, result.rangeStart < result.rangeEnd,
              result.totalRxBytes >= 0, result.totalTxBytes >= 0 else { throw HubError.invalidResponse }
        try validateUniqueIDs(result.cells)
        return result
    }

    func liveConnection(scope: UUID, deviceId: String) async throws -> LiveConnection {
        try await get(LiveConnection.self, scope: scope, path: ["devices", deviceId, "live"])
    }

    func live(scope: UUID, deviceId: String, topic: LiveTopic, sessionId: String) async throws -> LiveSnapshot {
        let result = try await get(LiveSnapshot.self, scope: scope,
                                   path: ["devices", deviceId, "live", topic.rawValue])
        guard result.deviceId.utf8.elementsEqual(deviceId.utf8), result.topic == topic,
              result.sessionId == sessionId, !sessionId.isEmpty, !result.requestId.isEmpty
        else { throw HubError.invalidResponse }
        return result
    }
}
