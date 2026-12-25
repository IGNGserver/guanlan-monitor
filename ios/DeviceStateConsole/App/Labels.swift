import Foundation
import UIKit

extension Resource {
    var title: String {
        switch self {
        case .cpu: String(localized: "CPU")
        case .memory: String(localized: "Memory")
        case .disk: String(localized: "Disk")
        case .storage: String(localized: "Storage pools")
        case .network: String(localized: "Network")
        case .gpu: String(localized: "GPU")
        case .temperature: String(localized: "Temperature")
        case .fan: String(localized: "Fans")
        case .system: String(localized: "System")
        }
    }

    var symbol: String {
        switch self {
        case .cpu: "cpu"
        case .memory: "memorychip"
        case .disk: "internaldrive"
        case .storage: "externaldrive.connected.to.line.below"
        case .network: "network"
        case .gpu: "display"
        case .temperature: "thermometer.medium"
        case .fan: "fan"
        case .system: "desktopcomputer"
        }
    }
}

extension HubError {
    var message: String {
        switch self {
        case .invalidAddress: String(localized: "Enter an HTTPS address without URL credentials, a query or a fragment.")
        case .invalidCredentials: String(localized: "The Hub rejected the access key. Check it and try again.")
        case .expired: String(localized: "Your session expired. Sign in again.")
        case .forbidden: String(localized: "Access denied. Check your permissions with the Hub administrator and reconnect.")
        case .busy: String(localized: "A connection is already in progress.")
        case .rateLimited: String(localized: "The Hub is limiting requests. Wait before trying again.")
        case .unavailable(404): String(localized: "No record here. Check the Hub path or refresh the device list.")
        case .unavailable(422): String(localized: "The agent does not support this request.")
        case .unavailable(503): String(localized: "The service is unavailable. Try again later.")
        case .unavailable(let code): String(localized: "The Hub returned HTTP \(code).")
        case .offline: String(localized: "The Hub is unreachable. Check the connection and try again.")
        case .timeout: String(localized: "The request timed out. Check your network and local access.")
        case .localNetworkDenied: String(localized: "Allow access to your local network in Settings.")
        case .tls: String(localized: "The secure connection failed. Check the certificate and Hub address.")
        case .redirect: String(localized: "The Hub redirected this request. Enter its final HTTPS address.")
        case .invalidResponse: String(localized: "Unexpected response. Check the Hub version and proxy path.")
        case .tooLarge: String(localized: "The response is too large. Try a shorter time range.")
        case .protectedData: String(localized: "Unlock this device to read the saved session.")
        case .storage: String(localized: "Couldn’t access protected storage on this device.")
        }
    }
}

extension WidgetStatus {
    static let offlineSymbol = UIImage(systemName: "network.slash") == nil ? "minus.circle" : "network.slash"

    var label: String {
        switch self {
        case .online: String(localized: "Online")
        case .offline: String(localized: "Offline")
        case .unknown: String(localized: "Unknown")
        }
    }

    var symbol: String {
        switch self {
        case .online: "checkmark.circle"
        case .offline: Self.offlineSymbol
        case .unknown: "questionmark.circle"
        }
    }
}

extension WidgetSeverity {
    var label: String {
        self == .critical ? String(localized: "Critical") : String(localized: "Warning")
    }
}

extension HealthIssue {
    var label: String {
        if let detailLabel { return detailLabel }
        guard let resource, let value, let threshold else { return WidgetStatus.offline.label }
        let percentage = (value / 100).formatted(.percent.precision(.fractionLength(0...2)))
        let limit = (Double(threshold) / 100).formatted(.percent)
        return String(localized: "\(resource.title) \(percentage) · \(severity.label) at \(limit)")
    }

    var symbol: String {
        if detailID == "stale" { return "clock.badge.exclamationmark" }
        return resource == nil ? WidgetStatus.offline.symbol :
            (severity == .critical ? "exclamationmark.octagon" : "exclamationmark.triangle")
    }
}

enum RecordTime: Equatable {
    case missing, future, recent, past(Date)

    init(_ date: Date?, now: Date) {
        guard let date else { self = .missing; return }
        let age = now.timeIntervalSince(date)
        if age < -30 { self = .future }
        else if age < 5 { self = .recent }
        else { self = .past(date) }
    }

    func short(now: Date) -> String {
        switch self {
        case .missing: return String(localized: "No record time")
        case .future: return String(localized: "Time anomaly")
        case .recent: return String(localized: "Just now")
        case .past(let date):
            let formatter = RelativeDateTimeFormatter()
            formatter.unitsStyle = .short
            return formatter.localizedString(for: date, relativeTo: now)
        }
    }

    static func absolute(_ date: Date?, now: Date) -> String {
        let time = Self(date, now: now)
        guard let date, time != .future else { return time.short(now: now) }
        return date.formatted(date: .abbreviated, time: .standard)
    }
}

extension DeviceSummary {
    var systemName: String? {
        let names = [platform, os].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard let name = names.first(where: { !$0.isEmpty && $0.lowercased() != "unknown" }) else { return nil }
        switch name.lowercased() {
        case "linux": return "Linux"
        case "win32", "windows": return "Windows"
        case "darwin", "macos": return "macOS"
        case "android": return "Android"
        case "ios": return "iOS"
        default: return name
        }
    }

    func recordLabel(now: Date, absolute: Bool = false) -> String {
        let time = RecordTime(lastSeenAt, now: now)
        guard time != .future, time != .missing else { return time.short(now: now) }
        let label = absolute ? RecordTime.absolute(lastSeenAt, now: now) : time.short(now: now)
        if state != .online { return String(localized: "Record \(label)") }
        return hasRecentReport(at: now) || time == .recent ? label : String(localized: "Last reading \(label)")
    }
}
