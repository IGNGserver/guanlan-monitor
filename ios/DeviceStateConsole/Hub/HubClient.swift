import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The sole owner of a viewer session. Scope guards cross login boundaries;
/// revision guards stop late requests from rolling a renewed cookie backwards.
actor HubClient {
    private let makeTransport: @Sendable () -> any HubTransport
    private let vault: any HubVault
    private let cache: HubCache
    private let testOrigin: String?

    private var transport: (any HubTransport)?
    private var credential: HubCredential?
    private var remembered = false
    private var blocked = false
    private var revision = 0
    private var cookieRevision = 0
    private var inventoryRevision = 0
    private var lastInventory: CachedInventory?
    private var loginID: UUID?
    private var retryLoginAfter = Date.distantPast

    init(
        testOrigin: String? = HubAddress.testOrigin,
        cacheDirectory: URL? = nil,
        vault: any HubVault = HubKeychain(),
        makeTransport: @escaping @Sendable () -> any HubTransport = { HubNetwork() }
    ) {
        self.testOrigin = testOrigin
        self.vault = vault
        self.cache = HubCache(directory: cacheDirectory)
        self.makeTransport = makeTransport
    }

    static func legacyAddress() -> String? {
        guard let hint = UserDefaults.standard.string(forKey: "dsc_server_base_url"),
              let parts = URLComponents(string: hint), parts.host != nil,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil
        else { return nil }
        return hint
    }

    func currentSession() -> HubSession? {
        guard let credential else { return nil }
        return session(for: credential)
    }

    private func session(for record: HubCredential) -> HubSession {
        HubSession(id: record.id, base: record.base, issuedAt: record.issuedAt,
                   remembered: remembered, backgroundAccess: record.backgroundAccess)
    }

    func restore(attempt: RestoreAttempt = RestoreAttempt()) throws -> HubSession? {
        if let current = currentSession() {
            try attempt.admit()
            return current
        }
        guard loginID == nil else { throw HubError.busy }
        guard let saved = try vault.read() else {
            try attempt.admit()
            return nil
        }
        guard saved.cookie.expires > .now,
              (try? HubAddress(saved.base, testOrigin: testOrigin))?.normalized == saved.base else {
            try attempt.admit()
            clearSession()
            throw HubError.expired
        }
        let restoredTransport = makeTransport()
        try attempt.admit()
        transport = restoredTransport
        remembered = true
        credential = saved
        return session(for: saved)
    }

    func clearUnusedCache() {
        if credential == nil && loginID == nil { cache.clear() }
    }

    func login(address: String, accessKey: String, remember: Bool = true) async throws -> HubSession {
        guard loginID == nil, credential == nil else { throw HubError.busy }
        guard retryLoginAfter <= .now else {
            throw HubError.rateLimited(seconds: Int(ceil(retryLoginAfter.timeIntervalSinceNow)))
        }
        let hub = try HubAddress(address, testOrigin: testOrigin)
        guard !accessKey.isEmpty else { throw HubError.invalidCredentials }
        try Task.checkCancellation()
        let id = UUID()
        loginID = id
        let network = makeTransport()
        transport = network
        defer {
            if loginID == id {
                loginID = nil
                if credential == nil {
                    network.invalidate()
                    transport = nil
                }
            }
        }

        var login = URLRequest(url: try hub.endpoint(["auth", "login"]))
        login.httpMethod = "POST"
        login.httpBody = try JSONEncoder().encode(["accessKey": accessKey])
        login.setValue("application/json", forHTTPHeaderField: "Content-Type")
        login.setValue("application/json", forHTTPHeaderField: "Accept")
        let response = try await network.send(login)
        login.httpBody = nil
        try Task.checkCancellation()
        guard loginID == id else { throw CancellationError() }
        if response.status == 401 { throw HubError.invalidCredentials }
        if response.status == 429, case .rateLimited(let seconds) = response.error {
            retryLoginAfter = Date().addingTimeInterval(TimeInterval(seconds))
        }
        guard response.status == 200 else { throw response.error }
        try response.validateJSON()
        struct Login: Decodable { let ok: Bool }
        guard try HubJSON.decode(Login.self, from: response.data).ok, let raw = response.cookie else {
            throw HubError.invalidResponse
        }
        var cookie = try HubCookie.parse(raw, for: hub)
        let verify = try request(hub, path: ["auth", "session"], cookie: cookie)
        let confirmed = try await network.send(verify)
        try Task.checkCancellation()
        guard loginID == id else { throw CancellationError() }
        guard confirmed.status == 200 else { throw confirmed.error }
        try confirmed.validateJSON()
        struct Verification: Decodable {
            let ok: Bool
            let issuedAt: Date
        }
        let result = try HubJSON.decode(Verification.self, from: confirmed.data)
        guard result.ok else { throw HubError.invalidCredentials }
        if let replacement = confirmed.cookie {
            cookie = try HubCookie.parse(replacement, for: hub)
        }

        var record = HubCredential(id: id, base: hub.normalized, issuedAt: result.issuedAt,
                                   cookie: cookie, backgroundAccess: false)
        cache.clear()
        remembered = remember
        if remember {
            persist(&record)
            if remembered { vault.retireLegacy() }
        } else {
            vault.clear()
        }
        credential = record
        return session(for: record)
    }

    private func persist(_ record: inout HubCredential) {
        do {
            try vault.write(record)
            guard try vault.read() == record else { throw HubError.storage }
        } catch {
            // Preserve the verified in-memory login, but never report success
            // for persistence, or leave a previous session on disk.
            vault.clear()
            cache.clear()
            remembered = false
            record.backgroundAccess = false
        }
    }

    func setBackgroundAccess(_ enabled: Bool, scope: UUID) throws -> HubSession {
        var record = try checked(scope)
        guard remembered else { throw HubError.storage }
        record.backgroundAccess = enabled
        persist(&record)
        credential = record
        if remembered, let lastInventory {
            cache.clear()
            try? cache.write(lastInventory, whenLocked: enabled)
        }
        return session(for: record)
    }

    private func clearSession() {
        loginID = nil
        credential = nil
        remembered = false
        blocked = false
        lastInventory = nil
        transport?.invalidate()
        transport = nil
        cache.clear()
        vault.clear()
    }

    func logout() async {
        let old = credential
        clearSession()
        guard let old, let hub = try? HubAddress(old.base, testOrigin: testOrigin),
              var logout = try? request(hub, path: ["auth", "logout"], cookie: old.cookie) else { return }
        logout.httpMethod = "POST"
        logout.timeoutInterval = 5
        let isolated = makeTransport()
        defer { isolated.invalidate() }
        _ = try? await isolated.send(logout)
    }

    func cachedInventory(scope: UUID) -> Inventory? {
        guard credential?.id == scope, !blocked else { return nil }
        if lastInventory == nil && remembered { lastInventory = cache.read(scope: scope) }
        guard let lastInventory, lastInventory.isCurrent(at: .now)
        else { return nil }
        return lastInventory.inventory()
    }

    func inventory(scope: UUID) async throws -> Inventory {
        let prior = lastInventory
        inventoryRevision += 1
        let read = inventoryRevision
        var result = try await fetch(scope: scope, path: ["instances"], validator: prior?.etag)
        guard read == inventoryRevision else { throw CancellationError() }
        if result.status == 304 && (prior?.etag == nil || (result.etag != nil && result.etag != prior?.etag)) {
            // A proxy returning 304 without the corresponding body cannot
            // refresh the timestamp. Try one complete read, then fail closed.
            result = try await fetch(scope: scope, path: ["instances"])
            guard read == inventoryRevision else { throw CancellationError() }
            guard result.status == 200 else { throw HubError.invalidResponse }
        }
        let devices: [DeviceSummary]
        if result.status == 304, let prior {
            devices = prior.devices
        } else {
            try result.validateJSON()
            devices = try HubJSON.decode([DeviceSummary].self, from: result.data)
            try validateUniqueIDs(devices)
        }
        let value = CachedInventory(scope: scope, devices: devices, checkedAt: .now,
                                    etag: result.status == 304 ? prior?.etag : result.etag)
        lastInventory = value
        if remembered { try? cache.write(value, whenLocked: credential?.backgroundAccess == true) }
        return value.inventory(notModified: result.status == 304)
    }

    private func checked(_ scope: UUID) throws -> HubCredential {
        guard let credential, credential.id == scope else { throw CancellationError() }
        guard !blocked else { throw HubError.forbidden }
        guard credential.cookie.expires > .now else {
            clearSession()
            throw HubError.expired
        }
        return credential
    }

    private func request(
        _ hub: HubAddress, path: [String], query: [URLQueryItem] = [], cookie: HubCookie
    ) throws -> URLRequest {
        var request = URLRequest(url: try hub.endpoint(path, query: query))
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("dsc_session=\(cookie.value)", forHTTPHeaderField: "Cookie")
        return request
    }

    private func fetch(
        scope: UUID, path: [String], query: [URLQueryItem] = [], validator: String? = nil,
        mutation: (csrf: String, body: Data)? = nil
    ) async throws -> HubResponse {
        try Task.checkCancellation()
        let initial = try checked(scope)
        guard let network = transport else { throw CancellationError() }
        let hub = try HubAddress(initial.base, testOrigin: testOrigin)
        var request = try request(hub, path: path, query: query, cookie: initial.cookie)
        if let mutation {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(mutation.csrf, forHTTPHeaderField: "X-CSRF-Token")
            request.httpBody = mutation.body
        }
        if let validator { request.setValue(validator, forHTTPHeaderField: "If-None-Match") }
        let live = path.count >= 3 && path[2] == "live"
        if live { request.timeoutInterval = 6 }
        revision += 1
        let attempt = revision
        let start = ContinuousClock.now
        let result: HubResponse
        do {
            result = try await network.send(request)
        } catch {
            guard credential?.id == scope else { throw CancellationError() }
            throw error
        }
        try Task.checkCancellation()
        guard var current = credential, current.id == scope else { throw CancellationError() }
        guard !blocked else { throw HubError.forbidden }
        if result.status == 401 {
            guard initial.cookie == current.cookie else { throw CancellationError() }
            clearSession()
            throw HubError.expired
        }
        if result.status == 403 {
            // A rejected CSRF token or missing alert permission is scoped to this feature.
            if path.starts(with: ["admin", "alerts"]) { throw HubError.unavailable(status: 403) }
            blocked = true
            throw HubError.forbidden
        }
        if let header = result.cookie, attempt > cookieRevision {
            do {
                current.cookie = try HubCookie.parse(header, for: hub)
                cookieRevision = attempt
                if remembered { persist(&current) }
                credential = current
            } catch HubError.expired {
                clearSession()
                throw HubError.expired
            }
        }
        if mutation != nil, (200..<300).contains(result.status) { return result }
        guard result.status == 200 || result.status == 304 else { throw result.error }
        if live && start.duration(to: .now) > .seconds(6) { throw HubError.timeout }
        return result
    }

    func applyAlertAction(_ action: HubAlertAction, incident: HubAlert, scope: UUID) async throws {
        // Obtain the current session's token just in time. Never persist or replay a write.
        let capabilities = try await alertCapabilities(scope: scope)
        guard capabilities.enabled, let csrf = capabilities.csrfToken, !csrf.isEmpty,
              csrf.count <= 512, csrf.rangeOfCharacter(from: .controlCharacters) == nil
        else { throw HubError.invalidResponse }
        let payload = try action.payload(for: incident)
        let response = try await fetch(scope: scope, path: Self.alertRoot + payload.path,
                                       mutation: (csrf, payload.body))
        guard (200..<300).contains(response.status) else { throw HubError.invalidResponse }
    }

    func get<T: Decodable & Sendable>(
        _ type: T.Type, scope: UUID, path: [String], query: [URLQueryItem] = []
    ) async throws -> T {
        let response = try await fetch(scope: scope, path: path, query: query)
        try response.validateJSON()
        return try HubJSON.decode(type, from: response.data)
    }
}
