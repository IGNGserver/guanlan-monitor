import SwiftUI
import XCTest
@testable import DeviceStateConsole

// This specimen has only constant, empty bindings. Render its hosting view
// alone so an attachment cannot contain a session, keyboard or another window.
private struct ConnectionSpecimen: View {
    private var field: some View {
        TextField("Hub address", text: .constant(""))
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
    }

    @ViewBuilder private var original: some View {
        #if compiler(>=6.4)
        if #available(iOS 27, *) {
            field.textFieldStyle(.bordered)
        } else {
            field.textFieldStyle(.roundedBorder)
        }
        #else
        field.textFieldStyle(.roundedBorder)
        #endif
    }

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Section {
                    HStack { Text("A"); original }
                    HStack { Text("B"); field.textFieldStyle(.plain) }
                    HStack { Text("C"); field }
                }
            }
            .scrollDisabled(true)
            .scrollContentBackground(.hidden)
            MonitorSurface(inset: 0) {
                HStack {
                    Text("D")
                    ConnectionField(title: "Hub address", symbol: "network", focused: false) {
                        field
                    }
                }
                .padding(.horizontal, 16)
            }
            .padding(.horizontal, 20)
        }
        .background(BrandColors.canvas)
        .dynamicTypeSize(.large)
    }
}

final class ConnectionSurfaceTests: XCTestCase {
    @MainActor
    func testEmptyConnectionSurfaces() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let container = UIViewController()
        window.rootViewController = container
        window.isHidden = false
        defer { window.isHidden = true }

        for dark in [false, true] {
            for high in [false, true] {
                let host = UIHostingController(rootView: ConnectionSpecimen())
                host.overrideUserInterfaceStyle = dark ? .dark : .light
                container.addChild(host)
                // Use the UIKit trait collection for this child only, including
                // device SDKs without the matching Swift trait override overlay.
                container.setOverrideTraitCollection(
                    UITraitCollection(accessibilityContrast: high ? .high : .normal), forChild: host
                )
                host.view.frame = CGRect(x: 0, y: 0, width: 360, height: 360)
                container.view.addSubview(host.view)
                host.didMove(toParent: container)
                defer {
                    host.willMove(toParent: nil)
                    host.view.removeFromSuperview()
                    host.removeFromParent()
                }

                host.view.layoutIfNeeded()
                await Task.yield()
                let rect = host.view.bounds
                let renderer = UIGraphicsImageRenderer(bounds: rect)
                let image = renderer.image { _ in
                    XCTAssertTrue(host.view.drawHierarchy(in: rect, afterScreenUpdates: true))
                }
                let data = try XCTUnwrap(image.pngData())
                let attachment = XCTAttachment(data: data, uniformTypeIdentifier: "public.png")
                attachment.name = "Guanlan-surfaces-" + (dark ? "dark" : "light") + (high ? "-contrast" : "")
                attachment.lifetime = .keepAlways
                add(attachment)
            }
        }
    }
}
