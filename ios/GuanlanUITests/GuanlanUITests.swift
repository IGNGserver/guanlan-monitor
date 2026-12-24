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
        address.tap()
        address.typeText("http://example.invalid:0")
        let key = app.secureTextFields["login.key"]
        XCTAssertTrue(key.waitForExistence(timeout: 5))
        key.tap()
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
        address.tap()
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

        let address = app.textFields["login.address"]
        XCTAssertTrue(address.waitForExistence(timeout: 25))
        address.tap()
        address.typeText(fixture.baseURL)
        settleSessionCheck(app)
        let key = app.secureTextFields["login.key"]
        XCTAssertTrue(key.waitForExistence(timeout: 10))
        key.tap()
        key.typeText(fixture.accessKey + "\n")

        let summary = find("fleet.attention", timeout: 30)
        _ = find("overview.range")
        capture("overview")
        summary.tap()
        let cpu = find("issue.\(fixture.deviceID).cpu")
        capture("attention")
        cpu.tap()
        _ = find("history.range")
        _ = find("history.metric")
        let device = XCUIDevice.shared
        let previous = device.orientation
        defer { if previous.isLandscape { device.orientation = previous } }
        let wide = app.windows.firstMatch.frame.width >= 740 && app.windows.firstMatch.frame.height >= 480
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
        find("device.\(fixture.deviceID)").tap()
        let traffic = find("device.traffic")
        capture("device")
        traffic.tap()
        _ = find("traffic.mode")
        _ = find("traffic.received")
        capture("traffic")

        // A KPI scrolls the traffic entry out of the lazy list. Test the calendar first
        // and reopen the device through the same deep link that a widget would use.
        if wide {
            app.open(try XCTUnwrap(URL(string: "guanlan://attention")))
            find("device.\(fixture.deviceID)").tap()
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
