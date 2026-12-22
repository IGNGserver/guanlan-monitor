import Foundation
#if canImport(Security)
import Security
#endif

/// Metadata that may leave the session actor. Authentication material never
/// enters SwiftUI, UserDefaults, shared dependencies or the inventory file.
struct HubSession: Equatable, Sendable {
    let id: UUID
    let base: String
    let issuedAt: Date
    let remembered: Bool
    let backgroundAccess: Bool
}

struct HubCredential: Codable, Equatable, Sendable {
    let id: UUID
    let base: String
    let issuedAt: Date
    var cookie: HubCookie
    var backgroundAccess: Bool
}

/// One admission per restore. The UI deadline and a late Keychain result
/// compete for the same decision, even if the actor is blocked in Security.
final class RestoreAttempt: @unchecked Sendable {
    private let lock = NSLock()
    private var decided = false
    let deadline: ContinuousClock.Instant

    init(timeout: Duration = .seconds(2)) {
        deadline = .now.advanced(by: timeout)
    }

    func admit() throws {
        try lock.withLock {
            guard !decided, !Task.isCancelled, ContinuousClock.now < deadline else {
                throw CancellationError()
            }
            decided = true
        }
    }

    func expire() -> Bool {
        lock.withLock {
            guard !decided else { return false }
            decided = true
            return true
        }
    }
}

protocol HubVault: Sendable {
    func read() throws -> HubCredential?
    func write(_ credential: HubCredential) throws
    func clear()
    func retireLegacy()
}

struct HubKeychain: HubVault {
    #if canImport(Security)
    // A locked Keychain may reject deletion. A local non-secret tombstone
    // prevents the old session from resurfacing after the next unlock.
    private let pendingClear = "guanlan.session.pendingClear"
    private var identity: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Bundle.main.bundleIdentifier ?? "com.dsc.ios",
            kSecAttrAccount as String: "guanlan-hub-session",
            kSecAttrSynchronizable as String: false
        ]
    }

    func write(_ credential: HubCredential) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: try JSONEncoder().encode(credential),
            kSecAttrAccessible as String: credential.backgroundAccess
                ? kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                : kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        if UserDefaults.standard.bool(forKey: pendingClear) { _ = try read() }
        var status = SecItemUpdate(identity as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            let item = identity.merging(attributes) { _, new in new }
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else {
            throw status == errSecInteractionNotAllowed ? HubError.protectedData : HubError.storage
        }
    }

    func read() throws -> HubCredential? {
        if UserDefaults.standard.bool(forKey: pendingClear) {
            clear()
            if UserDefaults.standard.bool(forKey: pendingClear) { throw HubError.protectedData }
            return nil
        }
        var query = identity
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        if status == errSecInteractionNotAllowed { throw HubError.protectedData }
        guard status == errSecSuccess, let bytes = item as? Data,
              let credential = try? JSONDecoder().decode(HubCredential.self, from: bytes)
        else { throw HubError.storage }
        return credential
    }

    func clear() {
        let result = SecItemDelete(identity as CFDictionary)
        let retry = result != errSecSuccess && result != errSecItemNotFound
        UserDefaults.standard.set(retry, forKey: pendingClear)
    }

    /// Only after a successful login and Keychain readback, without ever reading
    /// the legacy key into the new login form. Limit cleanup to the old Hub.
    func retireLegacy() {
        let defaults = UserDefaults.standard
        if let base = defaults.string(forKey: "dsc_server_base_url"),
           let address = URL(string: base), let host = address.host {
            let oldJar = HTTPCookieStorage.shared
            let cookies = oldJar.cookies(for: address) ?? []
            for cookie in cookies where cookie.name == "dsc_session" && cookie.domain == host {
                oldJar.deleteCookie(cookie)
            }
        }
        let legacy: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "",
            kSecAttrAccount as String: "dsc_server_access_key"
        ]
        SecItemDelete(legacy as CFDictionary)
        defaults.removeObject(forKey: "dsc_server_access_key")
        defaults.removeObject(forKey: "dsc_server_base_url")
    }
    #else
    // Non-Apple tests must explicitly supply a temporary vault. No fallback
    // ever persists a cookie in plaintext.
    func read() throws -> HubCredential? { nil }
    func write(_ credential: HubCredential) throws { throw HubError.storage }
    func clear() {}
    func retireLegacy() {}
    #endif
}

struct CachedInventory: Codable, Sendable {
    let scope: UUID
    let devices: [DeviceSummary]
    let checkedAt: Date
    let etag: String?

    func inventory(notModified: Bool = false) -> Inventory {
        Inventory(devices: devices, checkedAt: checkedAt, notModified: notModified)
    }

    func isCurrent(at date: Date) -> Bool {
        (0..<(24 * 60 * 60)).contains(date.timeIntervalSince(checkedAt))
    }
}

struct HubCache: Sendable {
    private let directory: URL
    private var file: URL { directory.appendingPathComponent("inventory.json") }

    init(directory: URL? = nil) {
        let root = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        self.directory = root.appendingPathComponent("GuanlanCache", isDirectory: true)
    }

    func read(scope: UUID) -> CachedInventory? {
        guard let bytes = try? Data(contentsOf: file),
              let stored = try? JSONDecoder().decode(CachedInventory.self, from: bytes),
              stored.scope == scope, stored.isCurrent(at: .now),
              (try? validateUniqueIDs(stored.devices)) != nil else { return nil }
        return stored
    }

    func write(_ value: CachedInventory, whenLocked: Bool) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        #if os(iOS)
        var folder = directory
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try folder.setResourceValues(flags)
        let protection: Data.WritingOptions = whenLocked
            ? .completeFileProtectionUntilFirstUserAuthentication : .completeFileProtection
        let options: Data.WritingOptions = [.atomic, protection]
        #else
        let options: Data.WritingOptions = [.atomic]
        #endif
        try JSONEncoder().encode(value).write(to: file, options: options)
    }

    func clear() {
        try? FileManager.default.removeItem(at: file)
    }
}
