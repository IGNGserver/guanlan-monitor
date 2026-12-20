import AppIntents
import SwiftUI
import WidgetKit

@main
struct GuanlanWidgets: WidgetBundle {
    var body: some Widget {
        FleetWidget()
        FirstPinWidget()
        DeviceWidget()
    }
}

struct FleetWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WidgetKind.fleet.rawValue, provider: SnapshotProvider(selection: .fleet)) {
            WidgetSurface(frame: $0)
        }
        .configurationDisplayName("Fleet")
        .description("Devices needing attention at the last Hub check.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .systemExtraLarge,
                            .accessoryInline, .accessoryCircular, .accessoryRectangular])
    }
}

struct FirstPinWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WidgetKind.firstPin.rawValue,
                            provider: SnapshotProvider(selection: .device(reference: nil, panel: .summary))) {
            WidgetSurface(frame: $0)
        }
        .configurationDisplayName("First shared pin")
        .description("Follows the first pin you share in Guanlan. No configuration required.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular])
    }
}

struct DeviceWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: WidgetKind.device.rawValue, intent: DeviceSelectionIntent.self,
                               provider: ConfiguredProvider()) {
            WidgetSurface(frame: $0)
        }
        .configurationDisplayName("Device")
        .description("Choose a shared pin and a reading. Leave the pin empty to follow the first one.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular])
    }
}

extension WidgetFrame: TimelineEntry {}

private extension WidgetSchedule {
    var timeline: Timeline<WidgetFrame> {
        let policy: TimelineReloadPolicy = switch reload {
        case .never: .never
        case .atEnd: .atEnd
        case .later: .after(Date.now.addingTimeInterval(30 * 60))
        }
        return Timeline(entries: frames, policy: policy)
    }
}

private struct SnapshotProvider: TimelineProvider {
    let selection: WidgetSelection

    func placeholder(in context: Context) -> WidgetFrame {
        WidgetFrame.example(selection)
    }

    func getSnapshot(in context: Context, completion: @escaping (WidgetFrame) -> Void) {
        completion(context.isPreview ? .example(selection) : WidgetSchedule.read(selection).frames[0])
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<WidgetFrame>) -> Void) {
        completion(WidgetSchedule.read(selection).timeline)
    }
}

private struct ConfiguredProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> WidgetFrame {
        WidgetFrame.example(.device(reference: nil, panel: .summary))
    }

    func snapshot(for configuration: DeviceSelectionIntent, in context: Context) async -> WidgetFrame {
        let selection = configuration.selection
        return context.isPreview ? .example(selection) : WidgetSchedule.read(selection).frames[0]
    }

    func timeline(for configuration: DeviceSelectionIntent, in context: Context) async -> Timeline<WidgetFrame> {
        WidgetSchedule.read(configuration.selection).timeline
    }
}
