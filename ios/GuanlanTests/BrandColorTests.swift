import UIKit
import XCTest
@testable import DeviceStateConsole

final class BrandColorTests: XCTestCase {
    @MainActor func testHostVariants() throws {
        for (name, light, dark) in [
            ("AccentColor", 0x1B76FD, 0x4D9BF7), ("BrandAccent", 0x1B76FD, 0x4D9BF7),
            ("ActionFill", 0x1560D4, 0x4D9BF7), ("ActionLabel", 0xFFFFFF, 0x191B1F),
            ("Series1", 0x7B4DDB, 0xA98BF5), ("Critical", 0xD93B3B, 0xF56B66)
        ] {
            let color = try XCTUnwrap(UIColor(named: name))
            for (style, rgb) in [(UIUserInterfaceStyle.light, light), (.dark, dark)] {
                let resolved = color.resolvedColor(with: UITraitCollection(userInterfaceStyle: style))
                var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
                XCTAssertTrue(resolved.getRed(&r, green: &g, blue: &b, alpha: &a))
                XCTAssertEqual(a, 1)
                for (value, shift) in [(r, 16), (g, 8), (b, 0)] {
                    XCTAssertEqual(value * 255, CGFloat((rgb >> shift) & 255), accuracy: 1)
                }
            }
        }
    }

    func testPersistedOverridesAndLegacyDefault() {
        for accent in DesignAccent.allCases {
            XCTAssertEqual(DesignAccent.resolve(accent.rawValue), accent)
        }
        XCTAssertEqual(DesignAccent.resolve("unrecognized"), .system)
    }
}
