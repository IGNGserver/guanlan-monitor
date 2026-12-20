import AppIntents
import Foundation
import WidgetKit

struct SharedPinEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Shared pin"
    static let defaultQuery = PinQuery()
    let id: String
    let slot: Int?

    var displayRepresentation: DisplayRepresentation {
        if let slot { return DisplayRepresentation(title: "Device \(slot)") }
        return DisplayRepresentation(title: "Choose again")
    }
}

struct PinQuery: EntityQuery {
    private func available() -> [SharedPinEntity] {
        guard let snapshot = try? WidgetFile.resolve().read(),
              snapshot.publishedAt <= .now, snapshot.hideAt > .now else { return [] }
        return snapshot.pins.map { SharedPinEntity(id: $0.reference, slot: $0.label) }
    }

    func entities(for identifiers: [String]) async throws -> [SharedPinEntity] {
        let pins = available()
        // Retain a tombstone for an explicitly selected pin. Returning nil here
        // could make an old widget silently follow the current first device.
        return identifiers.filter(WidgetRoute.validReference).map { id in
            pins.first { $0.id == id } ?? SharedPinEntity(id: id, slot: nil)
        }
    }

    func suggestedEntities() async throws -> [SharedPinEntity] { available() }
}

enum DevicePanelChoice: String, AppEnum {
    case summary, cpu, memory, disk, gpu
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Panel"
    static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [
        .summary: "Summary", .cpu: "CPU", .memory: "Memory", .disk: "Disk", .gpu: "GPU"
    ]
}

struct DeviceSelectionIntent: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Device"
    @Parameter(title: "Shared pin") var device: SharedPinEntity?
    @Parameter(title: "Panel", default: .summary) var panel: DevicePanelChoice

    var selection: WidgetSelection {
        .device(reference: device?.id, panel: WidgetPanel(rawValue: panel.rawValue) ?? .summary)
    }
}
