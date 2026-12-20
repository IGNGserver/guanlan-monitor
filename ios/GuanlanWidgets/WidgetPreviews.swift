import SwiftUI
import WidgetKit

extension WidgetFrame {
    // Gallery and Xcode previews must never open the shared file.
    static func example(_ selection: WidgetSelection, now: Date = .now) -> Self {
        let pin = WidgetPin(
            reference: "7QF4mL8Zq2pT6sN9vK1zXw", label: 1, status: .online, reportedAt: now,
            reason: .disk, severity: .critical,
            readings: .init(cpu: .init(value: 36, observedAt: now), memory: .init(value: 62, observedAt: now),
                            disk: .init(value: 96, observedAt: now), gpu: .init(value: 12, observedAt: now))
        )
        let content: Content
        switch selection {
        case .fleet:
            content = .fleet(.init(total: 12, online: 11, offline: 1, unknown: 0,
                                   affected: 2, critical: 2, warning: 0), [pin])
        case .device(_, let panel):
            content = .device(pin, panel)
        }
        return Self(date: now, checkedAt: now, freshness: .current, content: content, route: .settings)
    }
}

#if DEBUG
#Preview("Fleet", as: .systemSmall) {
    FleetWidget()
} timeline: {
    WidgetFrame.example(.fleet)
    WidgetSchedule.prompt(.expired, now: .now).frames[0]
    WidgetSchedule.prompt(.setup, now: .now).frames[0]
}

#Preview("Device", as: .systemMedium) {
    FirstPinWidget()
} timeline: {
    WidgetFrame.example(.device(reference: nil, panel: .disk))
    WidgetSchedule.prompt(.removed, now: .now).frames[0]
}

#Preview("Fleet", as: .systemLarge) {
    FleetWidget()
} timeline: {
    WidgetFrame.example(.fleet)
    WidgetFrame(date: .now, checkedAt: .now, freshness: .current, content: .fleet(
        .init(total: 0, online: 0, offline: 0, unknown: 0, affected: 0, critical: 0, warning: 0), []
    ), route: .fleet)
}

#Preview("Fleet", as: .systemExtraLarge) {
    FleetWidget()
} timeline: {
    WidgetFrame.example(.fleet)
}

#Preview("Inline", as: .accessoryInline) {
    FleetWidget()
} timeline: {
    WidgetFrame.example(.fleet)
}

#Preview("Circular", as: .accessoryCircular) {
    FleetWidget()
} timeline: {
    WidgetFrame.example(.fleet)
}

#Preview("Rectangular", as: .accessoryRectangular) {
    FirstPinWidget()
} timeline: {
    WidgetFrame.example(.device(reference: nil, panel: .summary))
}
#endif
