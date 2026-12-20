import Foundation

enum WidgetAvailability: Equatable, Sendable {
    case appOnly, unavailable, ready, blocked, invalid
    case published(Int)
}

struct WidgetProjection: Sendable {
    let checkedAt: Date
    let lastAttemptAt: Date?
    let refreshState: WidgetRefreshState
    let fleet: WidgetFleet
    let pins: [WidgetPin]
}
