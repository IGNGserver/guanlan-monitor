import Foundation

enum WidgetPanel: String, Codable, CaseIterable, Sendable {
    case summary, cpu, memory, disk, gpu, traffic
}

/// The reference is an opaque lookup key, never a Hub ID. The app must still
/// resolve it against the current session and the set of explicitly shared pins.
enum WidgetRoute: Hashable, Sendable {
    case fleet
    case attention
    case settings
    case device(reference: String, panel: WidgetPanel)

    static func newReference() -> String {
        withUnsafeBytes(of: UUID().uuid) { bytes in
            Data(bytes).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
    }

    static func validReference(_ value: String) -> Bool {
        value.utf8.count == 22 && value.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }

    init?(url: URL) {
        // Validate the exact spelling. Decoded paths may normalize escapes,
        // separators or dot segments before validation.
        let raw = url.absoluteString
        guard raw.utf8.count <= 64 else { return nil }
        switch raw {
        case "guanlan://fleet": self = .fleet
        case "guanlan://attention": self = .attention
        case "guanlan://settings/widgets": self = .settings
        default:
            let prefix = "guanlan://device/"
            guard raw.hasPrefix(prefix) else { return nil }
            let parts = raw.dropFirst(prefix.count).split(separator: "/", omittingEmptySubsequences: false)
            guard parts.count == 2, Self.validReference(String(parts[0])),
                  let panel = WidgetPanel(rawValue: String(parts[1])) else { return nil }
            self = .device(reference: String(parts[0]), panel: panel)
        }
    }

    var url: URL {
        switch self {
        case .fleet: return URL(string: "guanlan://fleet")!
        case .attention: return URL(string: "guanlan://attention")!
        case .settings: return URL(string: "guanlan://settings/widgets")!
        case let .device(reference, panel):
            guard Self.validReference(reference) else { return WidgetRoute.settings.url }
            return URL(string: "guanlan://device/\(reference)/\(panel.rawValue)")!
        }
    }
}
