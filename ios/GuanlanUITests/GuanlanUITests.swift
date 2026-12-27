import XCTest

final class GuanlanUITests: XCTestCase {
    private struct Fixture: Decodable {
        let baseURL: String
        let deviceID: String
        let accessKey: String
    }

    // A cold simulator can reach the same local storage deadline as a locked device.
    // Exercise the real recovery action and require the original form to survive.
    @MainActor
    private func settleSessionCheck(_ app: XCUIApplication) {
        let retry = app.buttons["login.retry"]
        if retry.exists { retry.tap() }
        XCTAssertTrue(app.buttons["login.connect"].waitForExistence(timeout: 5))
    }

    // A field's accessibility frame can include its caption. Aim at the
    // editable line, including on a cold simulator during keyboard startup.
    @MainActor private func focus(_ field: XCUIElement) {
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.36, dy: 0.63)).tap()
    }

    // Only call on empty forms or synthetic loopback views. Never attach credentials.
    @MainActor private func capture(_ name: String) {
        let photo = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        photo.name = "Guanlan-" + name
        photo.lifetime = .keepAlways
        add(photo)
    }

    @MainActor
    func testEmptyKeyVisibilityAndAddressValidation() {
        let app = XCUIApplication()
        app.launchArguments += ["-guanlan-ui-testing", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let address = app.textFields["login.address"]
        XCTAssertTrue(address.waitForExistence(timeout: 10))
        settleSessionCheck(app)
        capture("login")
        focus(address)
        address.typeText("http://example.invalid:0")
        let key = app.secureTextFields["login.key"]
        XCTAssertTrue(key.waitForExistence(timeout: 5))
        focus(key)
        let error = app.descendants(matching: .any).matching(identifier: "login.address.error").firstMatch
        XCTAssertTrue(error.waitForExistence(timeout: 5))
        let visibility = app.buttons["login.key.visibility"]
        XCTAssertTrue(visibility.isHittable)
        visibility.tap()
        XCTAssertTrue(app.textFields["login.key"].waitForExistence(timeout: 5))
        visibility.tap()
        XCTAssertTrue(key.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["login.connect"].isEnabled)
        capture("login-error")
    }

    @MainActor
    func testFreshInstallShowsHubForm() {
        // Deliberately use the production launch path with no fixture or testing flag.
        let app = XCUIApplication()
        app.launch()
        let address = app.textFields["login.address"]
        XCTAssertTrue(address.waitForExistence(timeout: 2))
        XCTAssertTrue(address.isHittable && address.isEnabled)
        focus(address)
        address.typeText("example.invalid")
        settleSessionCheck(app)
        XCTAssertTrue((address.value as? String)?.contains("example.invalid") == true)
        XCTAssertFalse(app.buttons["login.connect"].isEnabled)
    }

    @MainActor
    func testLocalSettingsBeforeLogin() {
        let app = XCUIApplication()
        app.launchArguments += ["-guanlan-ui-testing", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        let settings = app.buttons["Settings"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 10))
        settings.tap()
        XCTAssertTrue(app.staticTexts["Appearance"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["settings.logout"].exists)
        XCTAssertFalse(app.buttons["Check Hub Version"].exists)
        capture("settings")
        app.buttons["Done"].firstMatch.tap()
        XCTAssertTrue(app.textFields["login.address"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testReadOnlyJourney() throws {
        guard let file = Bundle(for: Self.self).url(forResource: "Loopback", withExtension: "json") else {
            throw XCTSkip("Start the isolated Hub with ios/scripts/test.sh")
        }
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: file))
        let app = XCUIApplication()
        app.launchArguments += ["-guanlan-ui-testing", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["GUANLAN_TEST_HUB"] = fixture.baseURL
        app.launch()
        continueAfterFailure = false

        @MainActor func find(_ id: String, timeout: TimeInterval = 15) -> XCUIElement {
            let element = app.descendants(matching: .any).matching(identifier: id).firstMatch
            XCTAssertTrue(element.waitForExistence(timeout: timeout), "Missing \(id)")
            return element
        }

        @MainActor func reveal(_ id: String, in list: String, towardTop: Bool = false) -> XCUIElement {
            let element = app.descendants(matching: .any).matching(identifier: id).firstMatch
            let pane = find(list)
            for _ in 0..<18 {
                if element.exists, !element.frame.isEmpty, element.frame.intersects(pane.frame),
                   element.isHittable { return element }
                if list != "device.detail" {
                    if towardTop { pane.swipeDown(velocity: .slow) }
                    else { pane.swipeUp(velocity: .slow) }
                    continue
                }
                // Stay outside the interactive chart scrubbing area.
                let lower = pane.coordinate(withNormalizedOffset: CGVector(dx: 0.07, dy: 0.83))
                let upper = pane.coordinate(withNormalizedOffset: CGVector(dx: 0.07, dy: 0.24))
                (towardTop ? upper : lower).press(forDuration: 0.05, thenDragTo: towardTop ? lower : upper,
                                                 withVelocity: .fast, thenHoldForDuration: 0.08)
            }
            XCTFail("Could not reveal \(id) in \(list)")
            return element
        }

        let address = app.textFields["login.address"]
        XCTAssertTrue(address.waitForExistence(timeout: 25))
        focus(address)
        address.typeText(fixture.baseURL)
        settleSessionCheck(app)
        let key = app.secureTextFields["login.key"]
        XCTAssertTrue(key.waitForExistence(timeout: 10))
        focus(key)
        key.typeText(fixture.accessKey)
        let connect = app.buttons["login.connect"]
        XCTAssertTrue(connect.isEnabled)
        // The iPad keyboard can cover the bottom safe-area button during a
        // focus change. Exercise the field's Go action there and the button
        // on phones. Only tap again if the form stayed completely idle.
        if app.windows.firstMatch.frame.width >= 740 {
            key.typeText("\n")
        } else {
            connect.tap()
        }
        let loginError = app.descendants(matching: .any).matching(identifier: "login.connection.error").firstMatch
        if !connect.waitForNonExistence(timeout: 10), connect.exists, connect.isEnabled, !loginError.exists {
            connect.tap()
        }
        XCTAssertTrue(connect.waitForNonExistence(timeout: 60), "The loopback sign-in form did not close")

        // Cold simulators can take over 50s between session validation and
        // the first inventory response. Keep the normal navigation deadlines.
        _ = find("fleet.attention", timeout: 120)
        let wide = app.windows.firstMatch.frame.width >= 740 && app.windows.firstMatch.frame.height >= 480
        capture("overview")
        let trends = wide ? "fleet.trends" : "collection.fleet"
        let overviewRange = reveal("overview.range", in: trends)
        XCTAssertTrue(overviewRange.isHittable)
        if wide {
            reveal("issue.sleep-0.offline", in: "collection.fleet", towardTop: true).tap()
            _ = find("device.summary")
            find("overview.returnToTrends").tap()
            _ = reveal("overview.range", in: trends)
        }
        reveal("fleet.attention", in: "collection.fleet", towardTop: true).tap()
        let counts = find("attention.counts")
        if !wide { XCTAssertLessThan(counts.frame.height, 120, "The KPI strip should fit on one row") }
        XCTAssertTrue(counts.label.contains("Critical") && counts.label.contains("Warning"))
        XCTAssertTrue(counts.label.contains("3 devices"))
        capture("attention")
        let attention = "collection.attention"
        _ = reveal("issue.\(fixture.deviceID).cpu", in: attention)
        _ = reveal("issue.\(fixture.deviceID).memory", in: attention)
        for index in 0...2 {
            let deviceID = "sleep-\(index)"
            let row = reveal("device." + deviceID, in: attention)
            XCTAssertEqual(app.buttons.matching(identifier: "device." + deviceID).count, 1)
            XCTAssertTrue(row.label.contains("Station \(index)"))
            XCTAssertTrue(row.label.contains("Linux"))
            XCTAssertFalse(app.buttons["issue.\(deviceID).offline"].exists)
        }
        capture("offline-rows")
        app.buttons["device.sleep-2"].tap()
        let header = find("device.summary")
        let spoken = header.label + " " + (header.value as? String ?? "")
        XCTAssertEqual(spoken.components(separatedBy: "Offline").count, 2)
        XCTAssertEqual(spoken.components(separatedBy: "No record time").count, 2)
        if !wide { XCTAssertFalse(app.tabBars.buttons["Settings"].isHittable) }
        capture("offline-detail")
        XCUIDevice.shared.press(.home)
        app.activate()
        _ = find("device.summary")
        app.open(try XCTUnwrap(URL(string: "guanlan://attention")))
        if !wide { XCTAssertTrue(app.tabBars.buttons["Settings"].waitForExistence(timeout: 10)) }
        let cpu = reveal("issue.\(fixture.deviceID).cpu", in: attention, towardTop: true)
        cpu.tap()
        _ = find("history.range")
        if !wide { XCTAssertFalse(app.tabBars.buttons["Settings"].isHittable) }
        _ = find("history.metric")
        let device = XCUIDevice.shared
        let previous = device.orientation
        defer { if previous.isLandscape { device.orientation = previous } }
        if wide {
            find("history.chooseRange").tap()
            find("history.choose.5m").tap()
        }
        let range = wide ? "5m" : "1h"
        XCTAssertEqual(find("history.range").value as? String, range)
        let plot = find("chart.plot")
        plot.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.5)).tap()
        capture("history")
        device.orientation = .landscapeLeft
        XCTAssertEqual(find("history.range").value as? String, range)
        capture("history-landscape")
        device.orientation = .portrait
        _ = find("history.metric")
        XCTAssertEqual(find("history.range").value as? String, range)

        app.open(try XCTUnwrap(URL(string: "guanlan://attention")))
        reveal("device.\(fixture.deviceID)", in: attention, towardTop: true).tap()
        _ = find("dashboard.kpi.cpu", timeout: 25)
        let live = find("dashboard.live")
        capture("device")
        live.tap()
        _ = find("device.live.metrics")
        _ = find("device.live.docker")
        find("device.live.processes").tap()
        let pause = find("live.pause")
        _ = find("live.process.empty")
        pause.tap()
        XCTAssertEqual(pause.label, "Resume")
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertEqual(find("live.pause").label, "Resume")
        _ = find("live.process.empty")
        if !wide { XCTAssertFalse(app.tabBars.buttons["Settings"].isHittable) }
        capture("live")
        pause.tap()
        XCTAssertEqual(pause.label, "Pause")
        app.open(try XCTUnwrap(URL(string: "guanlan://attention")))
        reveal("device.\(fixture.deviceID)", in: attention, towardTop: true).tap()
        _ = find("dashboard.kpi.cpu")
        reveal("device.traffic", in: "device.detail").tap()
        _ = find("traffic.mode")
        _ = find("traffic.received")
        if !wide { XCTAssertFalse(app.tabBars.buttons["Settings"].isHittable) }
        capture("traffic")

        // A KPI scrolls the traffic entry out of the lazy list. Test the calendar first
        // and reopen the device through the same deep link that a widget would use.
        if wide {
            app.open(try XCTUnwrap(URL(string: "guanlan://attention")))
            reveal("device.\(fixture.deviceID)", in: attention, towardTop: true).tap()
            let kpi = find("dashboard.kpi.cpu", timeout: 25)
            capture("dashboard")
            kpi.tap()
            _ = find("dashboard.metric.cpu")
            let primary = find("chart.plot")
            primary.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.5)).tap()
            let followers = app.buttons.matching(identifier: "chart.latest").allElementsBoundByIndex
            XCTAssertFalse(followers.isEmpty)
            XCTAssertTrue(followers.allSatisfy(\.isEnabled))
            capture("charts")
        }

        app.open(try XCTUnwrap(URL(string: "guanlan://fleet")))
        _ = find("fleet.attention")
        let settings = app.buttons["Settings"].firstMatch
        if wide && !(settings.exists && settings.isHittable) {
            let toggle = app.buttons.matching(NSPredicate(
                format: "label CONTAINS[c] 'sidebar' OR identifier CONTAINS[c] 'sidebar'"
            )).firstMatch
            XCTAssertTrue(toggle.waitForExistence(timeout: 10))
            toggle.tap()
        }
        XCTAssertTrue(settings.waitForExistence(timeout: 10))
        if wide { capture("sidebar") }
        settings.tap()
        find("settings.logout").tap()
        // SwiftUI's confirmation dialog can expose the same action through
        // multiple accessibility nodes while its presentation is settling.
        let actions = app.buttons.matching(NSPredicate(
            format: "identifier == 'settings.confirmLogout' OR (label == 'Sign Out' AND identifier != 'settings.logout')"
        ))
        XCTAssertTrue(actions.firstMatch.waitForExistence(timeout: 10))
        let confirm = try XCTUnwrap(actions.allElementsBoundByIndex.first { $0.isHittable })
        confirm.tap()
        XCTAssertTrue(address.waitForExistence(timeout: 15))
    }
}
