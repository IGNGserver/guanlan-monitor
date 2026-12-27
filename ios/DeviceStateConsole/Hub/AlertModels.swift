import Foundation

struct HubAlertCapabilities: Decodable, Sendable {
    let enabled: Bool
    let csrfToken: String?
}

struct HubAlertPage<Item: Decodable & Sendable>: Decodable, Sendable {
    let items: [Item]
    let nextCursor: String?
}

struct HubAlert: Decodable, Identifiable, Sendable {
    let incidentId: String
    var id: String { incidentId }
    let service: String
    let environment: String
    let deviceId: String?
    let title: String
    let description: String?
    let severity: String
    let status: String
    let acknowledged: Bool
    let silenced: Bool
    let occurrenceCount: Int
    let lastSeenAt: Date
    let revision: Int
}

struct HubAlertEvent: Decodable, Identifiable, Sendable {
    let id: String
    let type: String
    let receivedAt: Date
}

enum HubAlertAction: Sendable {
    case acknowledge, unacknowledge, silence

    func payload(for incident: HubAlert) throws -> (path: [String], body: Data) {
        switch self {
        case .acknowledge, .unacknowledge:
            let path = ["incidents", incident.id, self == .acknowledge ? "ack" : "unack"]
            return (path, try JSONEncoder().encode(["expectedRevision": incident.revision]))
        case .silence:
            let values = [
                "incidentId": incident.id, "endsAt": HubJSON.timestamp(.now.addingTimeInterval(3600)),
                "reason": "Mobile • 1h"
            ]
            return (["silences"], try JSONEncoder().encode(values))
        }
    }
}

extension HubClient {
    static let alertRoot = ["admin", "alerts", "v1"]

    func alertCapabilities(scope: UUID) async throws -> HubAlertCapabilities {
        try await get(HubAlertCapabilities.self, scope: scope, path: Self.alertRoot + ["capabilities"])
    }

    func alerts(scope: UUID, activeOnly: Bool, cursor: String? = nil) async throws -> HubAlertPage<HubAlert> {
        var query = [URLQueryItem(name: "limit", value: "25")]
        if activeOnly { query.append(URLQueryItem(name: "status", value: "firing")) }
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        let page = try await get(HubAlertPage<HubAlert>.self, scope: scope,
                                 path: Self.alertRoot + ["incidents"], query: query)
        try validateUniqueIDs(page.items)
        return page
    }

    func alert(scope: UUID, id: String) async throws -> HubAlert {
        let detail = try await get(HubAlert.self, scope: scope, path: Self.alertRoot + ["incidents", id])
        guard detail.id == id else { throw HubError.invalidResponse }
        return detail
    }

    func alertEvents(scope: UUID, id: String, cursor: String? = nil) async throws -> HubAlertPage<HubAlertEvent> {
        let query = cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? []
        let page = try await get(HubAlertPage<HubAlertEvent>.self, scope: scope,
                                 path: Self.alertRoot + ["incidents", id, "events"], query: query)
        try validateUniqueIDs(page.items)
        return page
    }
}
