import Foundation

enum WidgetFile: Equatable, Sendable {
    case appOnly
    case unavailable
    case group(URL)

    static func resolve() -> Self {
        #if os(iOS) && !APP_ONLY
        guard let group = Bundle.main.object(forInfoDictionaryKey: "GuanlanAppGroup") as? String,
              group.hasPrefix("group."), !group.contains("$("),
              let directory = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
        else { return .unavailable }
        return .group(directory.appendingPathComponent("widget-v1.json"))
        #else
        return .appOnly
        #endif
    }

    /// Missing file means sharing is off. Missing group or unreadable data needs a separate repair state.
    func read() throws -> WidgetSnapshot? {
        guard case .group(let url) = self else { throw CocoaError(.fileReadNoPermission) }
        do {
            let attributes = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            guard attributes.isRegularFile == true, attributes.isSymbolicLink != true else {
                throw CocoaError(.fileReadCorruptFile)
            }
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            guard let bytes = try handle.read(upToCount: WidgetSnapshot.byteLimit + 1) else {
                throw CocoaError(.fileReadCorruptFile)
            }
            return try WidgetSnapshot.decode(bytes)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return nil
        }
    }
}

extension WidgetSnapshot {
    func data() throws -> Data {
        guard isValid else { throw CocoaError(.fileWriteInapplicableStringEncoding) }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let bytes = try encoder.encode(self)
        guard bytes.count <= Self.byteLimit else { throw CocoaError(.fileWriteOutOfSpace) }
        return bytes
    }

    static func decode(_ bytes: Data) throws -> Self {
        guard bytes.count <= byteLimit else { throw CocoaError(.fileReadTooLarge) }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let snapshot = try decoder.decode(Self.self, from: bytes)
        // Codable normally ignores extra keys. Reject any field outside the display contract,
        // including nested additions, non-UTC dates, missing nullable readings and future schemas.
        guard snapshot.isValid,
              let original = try JSONSerialization.jsonObject(with: bytes) as? NSDictionary,
              let known = try JSONSerialization.jsonObject(with: snapshot.data()) as? NSDictionary,
              original == known else { throw CocoaError(.fileReadCorruptFile) }
        return snapshot
    }
}
