import Foundation

enum LiveTopic: String, Codable, CaseIterable, Sendable {
    case metrics, processes, docker
}

struct LiveConnection: Decodable, Sendable {
    let state: String
    let sessionId: String?
    let connectedAt: Date?
    let identityConflictAt: Date?
    private let supportedTopics: [String]
    var capabilities: [LiveTopic] { supportedTopics.compactMap(LiveTopic.init(rawValue:)) }

    private enum CodingKeys: String, CodingKey {
        case state, sessionId, connectedAt, identityConflictAt, supportedTopics = "capabilities"
    }
}

struct LiveMetrics: Decodable, Sendable {
    let observedAt: Date
    let cpuPercent: Double?
    let memoryUsedBytes: Double?
    let memoryTotalBytes: Double?
    let diskReadBytesPerSec: Double?
    let diskWriteBytesPerSec: Double?
    let networkRxBytesPerSec: Double?
    let networkTxBytesPerSec: Double?
}

struct LiveProcesses: Decodable, Sendable {
    let observedAt: Date
    let cpuScale: String
    let memoryKind: String
    let totalCount: Int
    let truncated: Bool
    let items: [LiveProcess]
}

struct LiveProcess: Decodable, Identifiable, Hashable, Sendable {
    let id: String
    let pid: Int
    let parentPid: Int?
    let name: String
    let startedAt: Date?
    let cpuPercent: Double?
    let gpuPercent: Double?
    let memoryBytes: Double?
    let threads: Int?
    let status: String?
    let diskReadBytesPerSec: Double?
    let diskWriteBytesPerSec: Double?
}

struct LiveDocker: Decodable, Sendable {
    let observedAt: Date
    let engineId: String
    let totalCount: Int
    let truncated: Bool
    let items: [LiveContainer]
    let statsCandidates: Int?
    let statsRead: Int?
}

struct LiveContainer: Decodable, Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    let image: String
    let state: String
    let status: String
    let project: String?
    let cpuPercent: Double?
    let memoryBytes: Double?
    let memoryLimitBytes: Double?
    let networkRxBytes: Double?
    let networkTxBytes: Double?
    let blockReadBytes: Double?
    let blockWriteBytes: Double?
}

enum LiveData: Sendable {
    case metrics(LiveMetrics)
    case processes(LiveProcesses)
    case docker(LiveDocker)

    var observedAt: Date {
        switch self {
        case .metrics(let value): value.observedAt
        case .processes(let value): value.observedAt
        case .docker(let value): value.observedAt
        }
    }
}

struct LiveSnapshot: Decodable, Sendable {
    let deviceId: String
    let sessionId: String
    let requestId: String
    let topic: LiveTopic
    let receivedAt: Date
    let data: LiveData

    private enum CodingKeys: String, CodingKey {
        case deviceId, sessionId, requestId, topic, receivedAt, data
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        deviceId = try fields.decode(String.self, forKey: .deviceId)
        sessionId = try fields.decode(String.self, forKey: .sessionId)
        requestId = try fields.decode(String.self, forKey: .requestId)
        topic = try fields.decode(LiveTopic.self, forKey: .topic)
        receivedAt = try fields.decode(Date.self, forKey: .receivedAt)
        switch topic {
        case .metrics:
            data = .metrics(try fields.decode(LiveMetrics.self, forKey: .data))
        case .processes:
            let value = try fields.decode(LiveProcesses.self, forKey: .data)
            guard value.cpuScale == "host", value.memoryKind == "rss", value.totalCount >= value.items.count else {
                throw HubError.invalidResponse
            }
            try validateUniqueIDs(value.items)
            data = .processes(value)
        case .docker:
            let value = try fields.decode(LiveDocker.self, forKey: .data)
            guard !value.engineId.isEmpty, value.totalCount >= value.items.count else {
                throw HubError.invalidResponse
            }
            try validateUniqueIDs(value.items)
            data = .docker(value)
        }
    }
}
