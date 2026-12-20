import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

enum HubError: Error, Equatable, Sendable {
    case invalidAddress, invalidCredentials, busy, expired, forbidden
    case rateLimited(seconds: Int)
    case unavailable(status: Int), offline, localNetworkDenied, timeout, tls, redirect
    case invalidResponse, tooLarge, protectedData, storage
}

/// Every endpoint is relative to the exact origin and proxy prefix confirmed
/// by the user. Never reinterpret a port as a different Guanlan service.
struct HubAddress: Hashable, Sendable {
    let url: URL
    var normalized: String { url.absoluteString }

    static var testOrigin: String? {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("-guanlan-ui-testing") {
            return ProcessInfo.processInfo.environment["GUANLAN_TEST_HUB"]
        }
        #endif
        return nil
    }

    init(_ input: String, testOrigin: String? = HubAddress.testOrigin) throws {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = text.contains("://") ? text : "https://\(text)"
        guard !text.isEmpty, text.utf8.count <= 2048,
              !text.contains("\\"),
              text.rangeOfCharacter(from: .controlCharacters) == nil,
              text.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              var parts = URLComponents(string: candidate),
              let scheme = parts.scheme?.lowercased(), let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              let authority = candidate.components(separatedBy: "://").last?.split(separator: "/").first,
              !authority.hasSuffix(":"), !authority.contains("%"),
              parts.port.map({ (1...65535).contains($0) }) ?? true else { throw HubError.invalidAddress }
        if scheme != "https" {
            #if DEBUG && (targetEnvironment(simulator) || os(Linux))
            guard scheme == "http", host == "127.0.0.1", let port = parts.port,
                  candidate == "http://127.0.0.1:\(port)", candidate == testOrigin else {
                throw HubError.invalidAddress
            }
            #else
            throw HubError.invalidAddress
            #endif
        }

        var prefix = parts.percentEncodedPath
        guard !prefix.contains("//") else { throw HubError.invalidAddress }
        if prefix.hasSuffix("/") { prefix.removeLast() }
        for segment in prefix.split(separator: "/") {
            guard let decoded = String(segment).removingPercentEncoding,
                  ![".", ".."].contains(decoded),
                  decoded.rangeOfCharacter(from: CharacterSet(charactersIn: "\\/%?#").union(.controlCharacters)) == nil
            else { throw HubError.invalidAddress }
        }
        parts.scheme = scheme
        parts.host = host.lowercased()
        parts.percentEncodedPath = prefix
        guard let url = parts.url else { throw HubError.invalidAddress }
        self.url = url
    }

    /// Encoding each segment independently preserves reserved characters inside
    /// a device ID. Assigning a percent-encoded path prevents double encoding.
    func endpoint(_ segments: [String], query: [URLQueryItem] = []) throws -> URL {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            throw HubError.invalidAddress
        }
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
        let path = try segments.map { part in
            guard !part.isEmpty, part != ".", part != "..",
                  let escaped = part.addingPercentEncoding(withAllowedCharacters: allowed) else {
                throw HubError.invalidResponse
            }
            return escaped
        }
        parts.percentEncodedPath += "/api/" + path.joined(separator: "/")
        if !query.isEmpty { parts.queryItems = query }
        guard let result = parts.url else { throw HubError.invalidAddress }
        return result
    }
}

/// Store only the opaque wire value. A cookie always belongs to one HubAddress
/// and cannot be used to construct a request outside its origin and prefix.
struct HubCookie: Codable, Equatable, Sendable {
    let value: String
    let expires: Date

    static func parse(_ header: String, for address: HubAddress, now: Date = .now) throws -> HubCookie {
        let fields = header.split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces) }
        guard let first = fields.first, first.hasPrefix("dsc_session=") else { throw HubError.invalidResponse }
        let value = String(first.dropFirst("dsc_session=".count))
        var attributes = [String: String]()
        for raw in fields.dropFirst() {
            let parts = raw.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let key = parts.first?.lowercased(), attributes[key] == nil else { throw HubError.invalidResponse }
            attributes[key] = parts.count == 2 ? String(parts[1]) : ""
        }
        guard attributes["domain"] == nil, attributes["path"] == "/",
              address.url.scheme == "https" || attributes["secure"] == nil else { throw HubError.invalidResponse }
        if value.isEmpty { throw HubError.expired }
        guard attributes["httponly"] != nil, value.utf8.count <= 4096,
              value.utf8.allSatisfy({ (33...126).contains($0) && ![34, 44, 59, 92].contains($0) })
        else { throw HubError.invalidResponse }

        let expires: Date
        if let age = attributes["max-age"] {
            guard let seconds = Int(age) else { throw HubError.invalidResponse }
            expires = now.addingTimeInterval(TimeInterval(seconds))
        } else if let text = attributes["expires"] {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = TimeZone(secondsFromGMT: 0)
            formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
            guard let date = formatter.date(from: text) else { throw HubError.invalidResponse }
            expires = date
        } else {
            throw HubError.invalidResponse
        }
        guard expires > now else { throw HubError.expired }
        return HubCookie(value: value, expires: expires)
    }
}
