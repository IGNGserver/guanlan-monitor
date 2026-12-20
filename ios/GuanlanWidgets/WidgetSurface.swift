import SwiftUI
import WidgetKit

struct WidgetSurface: View {
    let frame: WidgetFrame
    @Environment(\.widgetFamily) private var family
    @Environment(\.redactionReasons) private var redaction
    @Environment(\.widgetRenderingMode) private var rendering
    @Environment(\.isLuminanceReduced) private var dimmed
    @Environment(\.dynamicTypeSize) private var typeSize

    private var compact: Bool { typeSize.isAccessibilitySize || dimmed }
    private var fresh: Bool { frame.freshness == .current }

    var body: some View {
        Group {
            if redaction.contains(.privacy) {
                Label("Guanlan", systemImage: "lock.fill")
            } else {
                content.privacySensitive()
            }
        }
        .monospacedDigit()
        .widgetURL(frame.route.url)
        .containerBackground(for: .widget) { Color(uiColor: .systemBackground) }
    }

    @ViewBuilder private var content: some View {
        switch frame.content {
        case let .fleet(fleet, pins):
            switch family {
            case .accessoryInline:
                if fresh { Text("Attention \(fleet.affected) · \(frame.checked)") }
                else { Text("Update · \(frame.checked)") }
            case .accessoryCircular:
                if fresh {
                    VStack(spacing: 0) {
                        Image(systemName: "exclamationmark.circle")
                        Text(fleet.affected, format: .number).font(.headline)
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("Attention \(fleet.affected) · \(frame.checked)")
                } else {
                    Image(systemName: "clock.badge.questionmark")
                        .accessibilityLabel("Update · \(frame.checked)")
                }
            case .accessoryRectangular:
                VStack(alignment: .leading, spacing: 1) {
                    if fresh { Text("Attention \(fleet.affected) · \(frame.checked)").font(.headline) }
                    else { frame.checkTime }
                    Text("Offline \(fleet.offline)").font(.caption)
                }
            case .systemSmall:
                count(fleet)
            case .systemMedium:
                HStack(spacing: 16) {
                    count(fleet)
                    if !compact { breakdown(fleet) }
                }
            case .systemExtraLarge:
                HStack(alignment: .top, spacing: 24) {
                    VStack(alignment: .leading, spacing: 16) {
                        count(fleet)
                        if !compact { breakdown(fleet) }
                    }
                    if !pins.isEmpty { pinList(pins, limit: compact ? 3 : 8) }
                }
            default:
                VStack(alignment: .leading, spacing: 10) {
                    count(fleet)
                    if pins.isEmpty { breakdown(fleet) }
                    else { pinList(pins, limit: compact ? 2 : 4) }
                }
            }
        case let .device(pin, panel):
            DeviceReading(frame: frame, pin: pin, panel: panel, compact: compact)
        case let .proof(revision, count):
            if family == .accessoryCircular {
                Image(systemName: "testtube.2")
            } else {
                Text("Sample \(count) · #\(revision)").font(.headline)
            }
        case let .prompt(prompt):
            if family == .accessoryCircular {
                Image(systemName: "clock.arrow.circlepath")
                    .accessibilityLabel(prompt.title)
            } else if family == .accessoryInline {
                Text(prompt.title)
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    if family != .accessoryRectangular { Image(systemName: "clock.arrow.circlepath") }
                    Text(prompt.title).font(.headline)
                    if frame.checkedAt != nil { frame.checkTime }
                }
            }
        }
    }

    private func count(_ fleet: WidgetFleet) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            if fresh || fleet.affected > 0 {
                Text(fleet.affected, format: .number)
                    .font(.largeTitle.bold()).minimumScaleFactor(0.7)
                    .foregroundStyle(rendering == .fullColor && !dimmed && fleet.affected > 0 && fresh
                                     ? Color.accentColor : Color.primary)
                    .widgetAccentable()
                Text("Need attention").font(.headline)
            } else {
                Label("Check again", systemImage: "clock")
            }
            if !compact && fresh {
                Text("Online \(fleet.online)/\(fleet.total)").font(.caption).foregroundStyle(.secondary)
            }
            frame.checkTime
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func breakdown(_ fleet: WidgetFleet) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Link(destination: WidgetRoute.attention.url) {
                Label("Offline \(fleet.offline)", systemImage: "wifi.slash")
            }
            Link(destination: WidgetRoute.attention.url) {
                Label("Resources \(fleet.affected - fleet.offline)", systemImage: "gauge.with.dots.needle.67percent")
            }
            if fleet.unknown > 0 {
                Link(destination: WidgetRoute.fleet.url) {
                    Label("Unknown \(fleet.unknown)", systemImage: "questionmark.circle")
                }
            }
        }
        .font(.subheadline)
    }

    private func pinList(_ pins: [WidgetPin], limit: Int) -> some View {
        VStack(spacing: 4) {
            ForEach(pins.prefix(limit), id: \.reference) { pin in
                let panel = pin.reason.flatMap { WidgetPanel(rawValue: $0.rawValue) } ?? .summary
                Link(destination: WidgetRoute.device(reference: pin.reference, panel: panel).url) {
                    HStack {
                        Label("Device \(pin.label)", systemImage: pin.symbol)
                        Spacer()
                        if let reading = pin.readings[panel] {
                            Text(panel.label)
                            percentage(reading)
                        } else {
                            Text(pin.stateLabel)
                        }
                    }
                    .frame(minHeight: 26)
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .font(.subheadline)
    }
}

private extension WidgetFrame {
    var checked: String { checkedAt?.formatted(date: .omitted, time: .shortened) ?? "—" }

    @MainActor var checkTime: some View {
        Group {
            switch freshness {
            case .current: Text("Checked \(checked)")
            case .lastKnown: Text("Last known \(checked)")
            case .stale: Text("Stale · \(checked)")
            }
        }
        .font(.caption)
    }
}

private struct DeviceReading: View {
    let frame: WidgetFrame
    let pin: WidgetPin
    let panel: WidgetPanel
    let compact: Bool
    @Environment(\.widgetFamily) private var family

    private var reported: String { pin.reportedAt?.formatted(date: .omitted, time: .shortened) ?? "—" }
    private var others: [WidgetPanel] {
        [.cpu, .memory, .disk, .gpu].filter { $0 != panel && pin.readings[$0] != nil }
    }

    var body: some View {
        if family == .accessoryRectangular {
            VStack(alignment: .leading, spacing: 1) {
                Label("Device \(pin.label)", systemImage: pin.symbol).font(.headline)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 4) { primary; frame.checkTime }
                    frame.checkTime
                }
            }
            .font(.caption)
        } else {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        Label("Device \(pin.label)", systemImage: pin.symbol)
                            .font(.headline).widgetAccentable()
                        primary.font(.title3.bold())
                        frame.checkTime
                        if !compact && family != .systemSmall && pin.status == .online {
                            Text("Reported \(reported)").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if !compact && family == .systemMedium && !others.isEmpty { readings(limit: 1) }
                }
                if family == .systemLarge && !others.isEmpty { readings(limit: 4) }
            }
        }
    }

    @ViewBuilder private var primary: some View {
        if let reading = pin.readings[panel] {
            HStack(spacing: 4) { Text(panel.label); percentage(reading) }
        } else if pin.status == .online && frame.freshness == .current && !pin.hasFreshReport(at: frame.date) {
            if pin.reportedAt == nil { Text("Unavailable") }
            else { Text("Old report") }
        } else if pin.status == .online && panel != .summary && frame.freshness == .current {
            Text("Unavailable")
        } else {
            Text(pin.stateLabel)
        }
    }

    private func readings(limit: Int) -> some View {
        VStack(spacing: 10) {
            ForEach(others.prefix(limit), id: \.self) { panel in
                if let reading = pin.readings[panel] {
                    Link(destination: WidgetRoute.device(reference: pin.reference, panel: panel).url) {
                        HStack {
                            Text(panel.label)
                            Spacer()
                            percentage(reading)
                        }
                        .frame(minHeight: 28)
                    }
                }
            }
        }
    }
}

@MainActor private func percentage(_ reading: WidgetReading) -> Text {
    Text(reading.value / 100, format: .percent.precision(.fractionLength(0)))
}

private extension WidgetPin {
    var symbol: String {
        switch status {
        case .offline: "wifi.slash"
        case .unknown: "questionmark.circle"
        case .online: reason == nil ? "checkmark.circle" : "exclamationmark.triangle"
        }
    }

    var stateLabel: LocalizedStringKey {
        switch status {
        case .offline: "Offline"
        case .unknown: "Unknown"
        case .online: "Online"
        }
    }
}

private extension WidgetPanel {
    var label: LocalizedStringKey {
        switch self {
        case .cpu: "CPU"
        case .disk: "Disk"
        case .memory: "Memory"
        case .gpu: "GPU"
        case .summary: "Summary"
        case .traffic: "Traffic"
        }
    }
}

private extension WidgetFrame.Prompt {
    var title: LocalizedStringKey {
        switch self {
        case .setup: "Enable sharing"
        case .unavailable: "Sharing unavailable"
        case .choose: "Share a pin"
        case .removed: "Choose again"
        case .expired: "Open Guanlan to update"
        case .clock: "Check the time"
        }
    }
}
