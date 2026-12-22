import BackgroundTasks
import UIKit
@preconcurrency import UserNotifications

enum SignedOutTasks {
    // Capture only immutable identifiers. No UIApplication access off the main actor.
    static func cancel() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [Reminders.identifier])
        center.removeDeliveredNotifications(withIdentifiers: [Reminders.identifier])
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: BackgroundRefresh.identifier)
    }
}

@MainActor
enum BackgroundRefresh {
    nonisolated static let identifier = (Bundle.main.bundleIdentifier ?? "com.dsc.ios") + ".refresh"
    static var unlocked: Bool { UIApplication.shared.isProtectedDataAvailable }

    static func cancel() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
    }

    static func schedule(enabled: Bool) -> Bool {
        cancel()
        guard enabled else { return true }
        guard UIApplication.shared.backgroundRefreshStatus == .available else { return false }
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = Date.now.addingTimeInterval(30 * 60)
        do {
            try BGTaskScheduler.shared.submit(request)
            return true
        } catch { return false }
    }
}

/// A single local time-of-day reminder can only open Attention.
/// Neither the payload nor the request identifier contains a device or Hub ID.
@MainActor
enum Reminders {
    nonisolated static let identifier = "Guanlan.check"
    private static let delegate = Delegate()

    static func install(_ handler: @escaping @MainActor () -> Void) {
        delegate.handler = handler
        UNUserNotificationCenter.current().delegate = delegate
    }

    static func remove() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [identifier])
        center.removeDeliveredNotifications(withIdentifiers: [identifier])
    }

    static func schedule(minutes: Int) async -> Bool {
        guard (0..<1440).contains(minutes) else { return false }
        let center = UNUserNotificationCenter.current()
        do {
            let settings = await center.notificationSettings()
            switch settings.authorizationStatus {
            case .notDetermined:
                guard try await center.requestAuthorization(options: [.alert, .sound]) else { return false }
            case .denied: return false
            default: break
            }
            let content = UNMutableNotificationContent()
            content.title = String(localized: "Check your devices")
            content.body = String(localized: "Open Guanlan to see the latest reports.")
            content.sound = .default
            let time = DateComponents(hour: minutes / 60, minute: minutes % 60)
            let trigger = UNCalendarNotificationTrigger(dateMatching: time, repeats: true)
            try await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: trigger))
            return true
        } catch { return false }
    }

    @MainActor private final class Delegate: NSObject, UNUserNotificationCenterDelegate {
        @MainActor var handler: (@MainActor () -> Void)?

        nonisolated func userNotificationCenter(
            _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
            withCompletionHandler completionHandler: @escaping () -> Void
        ) {
            let id = response.notification.request.identifier
            if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
                Task { @MainActor [weak self] in
                    if id == Reminders.identifier { self?.handler?() }
                }
            }
            completionHandler()
        }
    }
}
