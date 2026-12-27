import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import DeviceStateConsole

final class HubTestVault: HubVault, @unchecked Sendable {
    private let lock = NSLock()
    private var record: HubCredential?
    private var retired = false
    let denied: Bool

    init(denied: Bool = false) { self.denied = denied }

    func read() throws -> HubCredential? {
        if denied { throw HubError.protectedData }
        return lock.withLock { record }
    }

    func write(_ credential: HubCredential) throws {
        if denied { throw HubError.storage }
        lock.withLock { record = credential }
    }

    func clear() { lock.withLock { record = nil } }
    func retireLegacy() { lock.withLock { retired = true } }
    var didRetireLegacy: Bool { lock.withLock { retired } }
}

private extension HubResponse {
    static func reply(
        _ status: Int, _ text: String = "", cookie: String? = nil, etag: String? = nil,
        retryAfter: Int? = nil, mime: String = "application/json"
    ) -> Self {
        HubResponse(status: status, data: Data(text.utf8), cookie: cookie, etag: etag,
                    retryAfter: retryAfter, mimeType: mime)
    }

    static func login() -> [Self] {
        [
            .reply(200, #"{"ok":true}"#, cookie: "dsc_session=one%2B; HttpOnly; Secure; Max-Age=500; Path=/"),
            .reply(200, #"{"ok":true,"issuedAt":"2026-10-01T00:00:00.123Z"}"#)
        ]
    }

    static var inventory: Self {
        .reply(200, #"[{"deviceId":"A","hostname":"test","os":"linux","status":"online","future":true}]"#,
               etag: "W/\"A\"")
    }
}

private actor HubScript: HubTransport {
    private var replies: [HubResponse]
    private(set) var requests = [URLRequest]()
    private var holdIndex: Int?
    private var resume: CheckedContinuation<Void, Never>?
    private var onPause: CheckedContinuation<Void, Never>?

    init(_ replies: [HubResponse], pauseAt index: Int? = nil) {
        self.replies = replies
        holdIndex = index
    }

    func send(_ request: URLRequest) async throws -> HubResponse {
        guard !replies.isEmpty else { throw HubError.invalidResponse }
        requests.append(request)
        let response = replies.removeFirst()
        if requests.count == holdIndex {
            await withCheckedContinuation { continuation in
                resume = continuation
                onPause?.resume()
                onPause = nil
            }
        }
        return response
    }

    func waitForPause() async {
        if resume == nil { await withCheckedContinuation { onPause = $0 } }
    }

    func release() {
        resume?.resume()
        resume = nil
    }

    nonisolated func invalidate() {}
}

final class HubClientTests: XCTestCase {
    func testExpiredAttemptCannotAdmitEvenAnEmptyVault() async throws {
        let attempt = RestoreAttempt()
        XCTAssertTrue(attempt.expire())
        let client = HubClient(vault: HubTestVault())
        do {
            _ = try await client.restore(attempt: attempt)
            XCTFail("The deadline invalidated this generation")
        } catch is CancellationError {}
        let current = await client.currentSession()
        XCTAssertNil(current)
    }

    func testAddressesAndOpaquePathSegments() throws {
        let base = try HubAddress(" Hub.Example.org:4000/proxy/ ")
        XCTAssertEqual(base.normalized, "https://hub.example.org:4000/proxy")
        let device = try base.endpoint(["devices", "A/B?# %2F+中文", "metrics"])
        XCTAssertEqual(device.absoluteString,
                       "https://hub.example.org:4000/proxy/api/devices/A%2FB%3F%23%20%252F%2B%E4%B8%AD%E6%96%87/metrics")
        for bad in [
            "", "http://localhost", "127.0.0.1:65536", "https://user@host", "https://host:0",
            "https://host:123/path?token", "https://host#other", "host/../proxy", "host//proxy",
            "host/%2e%2e", "host/%252e%252e", "host/%2f", "host/%5c", "host\\path", "host:abc"
        ] {
            XCTAssertThrowsError(try HubAddress(bad), bad)
        }
        XCTAssertThrowsError(try base.endpoint(["devices", ".."]))
        XCTAssertThrowsError(try HubAddress("http://127.0.0.1:80", testOrigin: "http://127.0.0.1:81"))
    }

    func testCookieBoundariesAndClear() throws {
        let hub = try HubAddress("example.org")
        let good = "dsc_session=a%2Fb; Max-Age=120; Path=/; Secure; HttpOnly; SameSite=Lax"
        XCTAssertEqual(try HubCookie.parse(good, for: hub).value, "a%2Fb")
        for bad in [
            good.replacingOccurrences(of: "dsc_session", with: "another"),
            good.replacingOccurrences(of: "Path=/", with: "Path=/other"),
            good.replacingOccurrences(of: "HttpOnly", with: ""),
            good + "; Domain=example.org", good + "; Path=/other"
        ] {
            XCTAssertThrowsError(try HubCookie.parse(bad, for: hub))
        }
        XCTAssertThrowsError(try HubCookie.parse("dsc_session=; Path=/; Max-Age=0", for: hub)) {
            XCTAssertEqual($0 as? HubError, .expired)
        }
    }

    func testDisabledFanAndDistinctDeviceIDs() throws {
        let disabled = Data(#"{"id":"x","label":"a","interface":"test","rpm":0,"rpmStatus":"disabled"}"#.utf8)
        XCTAssertNil(try HubJSON.decode(FanSensorStats.self, from: disabled).rpm)
        let observed = Data(#"{"id":"x","label":"a","interface":"test","rpm":0,"rpmStatus":"observed"}"#.utf8)
        XCTAssertEqual(try HubJSON.decode(FanSensorStats.self, from: observed).rpm, 0)
        let devices = ["A", "a", "é", "e\u{301}"].map { DeviceSummary(deviceId: $0, hostname: "test", status: "online") }
        XCTAssertNoThrow(try validateUniqueIDs(devices))
        XCTAssertThrowsError(try validateUniqueIDs(devices + devices))
    }

    @MainActor
    func testLastWindowPausesForegroundWorkAndRetainsTheDisplayedFleet() async throws {
        let script = HubScript(HubResponse.login() + [.inventory, .reply(200, "[]"), .inventory], pauseAt: 4)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let client = HubClient(cacheDirectory: directory, vault: HubTestVault(), makeTransport: { script })
        let monitor = Monitor(hub: client, publisher: WidgetPublisher(resolve: { .appOnly }),
                              store: PreferenceStore(directory: directory))
        await monitor.bootstrapIfNeeded()
        await monitor.connect(address: "example.invalid", accessKey: UUID().uuidString, remember: false)
        _ = try XCTUnwrap(monitor.session)
        let left = UUID(), right = UUID()
        monitor.scene(left, active: true, needsList: true)
        monitor.scene(right, active: true, needsList: true)
        defer {
            monitor.scene(left, active: false, needsList: false)
            monitor.scene(right, active: false, needsList: false)
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while (!monitor.confirmed || monitor.refreshing) && ContinuousClock.now < deadline { await Task.yield() }
        guard monitor.confirmed, !monitor.refreshing else { return XCTFail("Initial inventory did not settle") }
        let firstCheck = try XCTUnwrap(monitor.checkedAt)
        let refresh = Task { await monitor.refresh() }
        await script.waitForPause()
        monitor.scene(left, active: false, needsList: false)
        XCTAssertTrue(monitor.refreshing)
        XCTAssertTrue(monitor.confirmed)
        monitor.scene(right, active: false, needsList: false)
        XCTAssertFalse(monitor.refreshing)
        XCTAssertFalse(monitor.confirmed)
        await script.release()
        await refresh.value
        await monitor.refresh()
        let pausedCount = await script.requests.count
        XCTAssertEqual(pausedCount, 4)
        XCTAssertEqual(monitor.fleet.devices.count, 1)
        XCTAssertEqual(monitor.checkedAt, firstCheck)
        monitor.scene(left, active: true, needsList: true)
        let resumed = ContinuousClock.now.advanced(by: .seconds(5))
        while !monitor.confirmed && ContinuousClock.now < resumed { await Task.yield() }
        XCTAssertTrue(monitor.confirmed)
        let resumedCount = await script.requests.count
        XCTAssertEqual(resumedCount, 5)
    }

    func testAlertContractAndPermissionFailuresStayInsideTheCurrentSession() async throws {
        let csrf = UUID().uuidString
        let capabilities = #"{"enabled":true,"csrfToken":"\#(csrf)"}"#
        let incident = #"""
        {"incidentId":"a","service":"service","environment":"test","title":"Unavailable",
         "severity":"future-level","status":"firing","lastSeenAt":"2026-10-01T00:00:00.123Z",
         "acknowledged":false,"silenced":false,"occurrenceCount":1,"revision":3,"future":1}
        """#
        let script = HubScript(HubResponse.login() + [
            .reply(404), .reply(200, #"{"items":[\#(incident)],"nextCursor":"next"}"#),
            .reply(200, incident),
            .reply(200, #"{"items":[{"id":"e","type":"future-event","receivedAt":"2026-10-01T00:00:00Z"}]}"#),
            .reply(200, capabilities), .reply(200, "{}"),
            .reply(200, capabilities), .reply(201, "{}"),
            .reply(200, capabilities), .reply(403), .inventory
        ])
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let client = HubClient(cacheDirectory: directory, vault: HubTestVault(), makeTransport: { script })
        let session = try await client.login(address: "example.org/prefix", accessKey: UUID().uuidString)
        do {
            _ = try await client.alertCapabilities(scope: session.id)
            XCTFail("An older Hub must leave alerts unavailable")
        } catch HubError.unavailable(status: 404) {}
        let page = try await client.alerts(scope: session.id, activeOnly: true)
        XCTAssertEqual(page.nextCursor, "next")
        XCTAssertEqual(page.items.first?.severity, "future-level")
        let detail = try await client.alert(scope: session.id, id: "a")
        let events = try await client.alertEvents(scope: session.id, id: detail.id)
        XCTAssertEqual(events.items.first?.type, "future-event")
        try await client.applyAlertAction(.acknowledge, incident: detail, scope: session.id)
        try await client.applyAlertAction(.silence, incident: detail, scope: session.id)
        do {
            try await client.applyAlertAction(.unacknowledge, incident: detail, scope: session.id)
            XCTFail("Rejected alert writes must not be replayed")
        } catch HubError.unavailable(status: 403) {}
        _ = try await client.inventory(scope: session.id)
        let requests = await script.requests
        let writes = requests.filter { $0.httpMethod == "POST" && $0.url?.path.contains("/admin/alerts/") == true }
        XCTAssertEqual(writes.map { $0.url?.path }, [
            "/prefix/api/admin/alerts/v1/incidents/a/ack",
            "/prefix/api/admin/alerts/v1/silences",
            "/prefix/api/admin/alerts/v1/incidents/a/unack"
        ])
        XCTAssertTrue(writes.allSatisfy { $0.value(forHTTPHeaderField: "X-CSRF-Token") == csrf })
        let body = try XCTUnwrap(writes.first?.httpBody)
        XCTAssertEqual(try JSONDecoder().decode([String: Int].self, from: body), ["expectedRevision": 3])
    }

    func testConditionalInventoryRenewalRestoreAndExpiry() async throws {
        let script = HubScript(HubResponse.login() + [
            .inventory,
            .reply(304, cookie: "dsc_session=two; Path=/; Secure; HttpOnly; Max-Age=900"),
            .reply(304),
            .reply(401)
        ])
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let vault = HubTestVault()
        let client = HubClient(cacheDirectory: directory, vault: vault, makeTransport: { script })
        let scope = try await client.login(address: "example.org/prefix", accessKey: UUID().uuidString)
        XCTAssertTrue(scope.remembered)
        XCTAssertTrue(vault.didRetireLegacy)
        let inventory = try await client.inventory(scope: scope.id)
        let repeated = try await client.inventory(scope: scope.id)
        XCTAssertEqual(inventory.devices, repeated.devices)
        XCTAssertTrue(repeated.notModified)
        let restored = HubClient(cacheDirectory: directory, vault: vault, makeTransport: { script })
        let session = try await restored.restore()
        XCTAssertEqual(session, scope)
        let cached = await restored.cachedInventory(scope: scope.id)
        XCTAssertEqual(cached?.devices, inventory.devices)
        let revalidated = try await restored.inventory(scope: scope.id)
        XCTAssertTrue(revalidated.notModified)
        let requests = await script.requests
        XCTAssertEqual(requests.map { $0.url?.path }, [
            "/prefix/api/auth/login", "/prefix/api/auth/session",
            "/prefix/api/instances", "/prefix/api/instances", "/prefix/api/instances"
        ])
        XCTAssertNil(requests[0].value(forHTTPHeaderField: "Cookie"))
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "Cookie"), "dsc_session=one%2B")
        XCTAssertEqual(requests.last?.value(forHTTPHeaderField: "If-None-Match"), "W/\"A\"")
        XCTAssertEqual(requests.last?.value(forHTTPHeaderField: "Cookie"), "dsc_session=two")
        do {
            _ = try await restored.inventory(scope: scope.id)
            XCTFail("A 401 must expire the current scope")
        } catch {
            XCTAssertEqual(error as? HubError, .expired)
        }
        let ended = await restored.currentSession()
        XCTAssertNil(ended)
        XCTAssertNil(try vault.read())
        XCTAssertNil(HubCache(directory: directory).read(scope: scope.id))
    }

    func testMissingBodyAndUnwritableVault() async throws {
        let script = HubScript(HubResponse.login() + [.reply(304), .inventory, .reply(403)])
        let vault = HubTestVault(denied: true)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let client = HubClient(cacheDirectory: directory, vault: vault, makeTransport: { script })
        let session = try await client.login(address: "example.org", accessKey: UUID().uuidString)
        XCTAssertFalse(session.remembered)
        XCTAssertFalse(vault.didRetireLegacy)
        let first = try await client.inventory(scope: session.id)
        XCTAssertFalse(first.notModified)
        for _ in 0..<2 {
            do {
                _ = try await client.inventory(scope: session.id)
                XCTFail("A 403 must suspend subsequent reads")
            } catch {
                XCTAssertEqual(error as? HubError, .forbidden)
            }
        }
        let requests = await script.requests
        XCTAssertEqual(requests.count, 5)
        XCTAssertNil(requests[3].value(forHTTPHeaderField: "If-None-Match"))
    }

    func testBadLoginResponseNeverPersistsTheKey() async throws {
        let script = HubScript([
            .reply(401), .reply(307),
            .reply(200, #"{"ok":true}"#, cookie: "other=external; Path=/; HttpOnly; Max-Age=120")
        ])
        let vault = HubTestVault()
        let client = HubClient(vault: vault, makeTransport: { script })
        for expected in [HubError.invalidCredentials, .redirect, .invalidResponse] {
            do {
                _ = try await client.login(address: "hub.example.org", accessKey: UUID().uuidString)
                XCTFail("Login should be rejected before persistence")
            } catch {
                XCTAssertEqual(error as? HubError, expected)
            }
            XCTAssertNil(try vault.read())
            XCTAssertFalse(vault.didRetireLegacy)
            let session = await client.currentSession()
            XCTAssertNil(session)
        }
    }

    func testInvalidBodiesCannotAdvanceValidationTime() async throws {
        let mismatch = #"{"deviceId":"a","hostname":"a","os":"linux","status":"online"}"#
        let script = HubScript(HubResponse.login() + [
            .inventory,
            .reply(200, "[\(mismatch),\(mismatch)]"),
            .reply(200, "[]", mime: "text/html"),
            .reply(200, mismatch),
            .reply(200, "[]", cookie: "dsc_session=; Path=/; Max-Age=0")
        ])
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let client = HubClient(cacheDirectory: directory, vault: HubTestVault(), makeTransport: { script })
        let account = try await client.login(address: "example.org", accessKey: UUID().uuidString)
        let first = try await client.inventory(scope: account.id)
        for attempt in 1...3 {
            do {
                if attempt == 3 {
                    _ = try await client.detail(scope: account.id, deviceId: "A")
                } else {
                    _ = try await client.inventory(scope: account.id)
                }
                XCTFail("Bad payload should be rejected")
            } catch {
                XCTAssertEqual(error as? HubError, .invalidResponse)
            }
            let cached = await client.cachedInventory(scope: account.id)
            XCTAssertEqual(cached, first)
        }
        do {
            _ = try await client.inventory(scope: account.id)
            XCTFail("A clearing cookie must end the session")
        } catch {
            XCTAssertEqual(error as? HubError, .expired)
        }
        let current = await client.currentSession()
        XCTAssertNil(current)
    }

    func testLateCookieCannotRevertRenewal() async throws {
        let script = HubScript(HubResponse.login() + [
            .reply(200, "[]", cookie: "dsc_session=old; HttpOnly; Max-Age=600; Path=/"),
            .reply(200, "[]", cookie: "dsc_session=fresh; HttpOnly; Max-Age=900; Path=/")
        ], pauseAt: 3)
        let vault = HubTestVault()
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let client = HubClient(cacheDirectory: directory, vault: vault, makeTransport: { script })
        let user = try await client.login(address: "example.org", accessKey: UUID().uuidString)
        let old = Task { try await client.inventory(scope: user.id) }
        await script.waitForPause()
        _ = try await client.inventory(scope: user.id)
        await script.release()
        do {
            _ = try await old.value
            XCTFail("A stale request must not publish results")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
        XCTAssertEqual(try vault.read()?.cookie.value, "fresh")
        XCTAssertEqual(try vault.read()?.issuedAt, user.issuedAt)
    }

    func testCooldownSkipsSecondLogin() async throws {
        let script = HubScript([.reply(429, retryAfter: 120)])
        let client = HubClient(vault: HubTestVault(), makeTransport: { script })
        for _ in 0..<2 {
            do {
                _ = try await client.login(address: "example.org", accessKey: UUID().uuidString)
                XCTFail("Login should be throttled")
            } catch {
                guard case .rateLimited(let seconds) = error as? HubError else {
                    XCTFail("Missing Retry-After")
                    return
                }
                XCTAssertGreaterThan(seconds, 60)
            }
        }
        let requests = await script.requests
        XCTAssertEqual(requests.count, 1)
    }

    func testLateResponseAfterAccountChange() async throws {
        for late in [HubResponse.inventory, .reply(401)] {
            let script = HubScript(HubResponse.login() + [late, .reply(200)] + HubResponse.login(), pauseAt: 3)
            let vault = HubTestVault()
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: directory) }
            let client = HubClient(cacheDirectory: directory, vault: vault, makeTransport: { script })
            let old = try await client.login(address: "example.org", accessKey: UUID().uuidString)
            let request = Task { try await client.inventory(scope: old.id) }
            await script.waitForPause()
            await client.logout()
            let new = try await client.login(address: "new.example.org", accessKey: UUID().uuidString)
            await script.release()
            do {
                _ = try await request.value
                XCTFail("A response may not cross sessions")
            } catch {
                XCTAssertTrue(error is CancellationError)
            }
            let current = await client.currentSession()
            let cached = await client.cachedInventory(scope: new.id)
            XCTAssertEqual(new, current)
            XCTAssertNil(cached)
            XCTAssertEqual(try vault.read()?.id, new.id)
        }
    }
}
