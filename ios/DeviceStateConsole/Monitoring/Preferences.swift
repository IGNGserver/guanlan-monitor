import Foundation

struct Pin: Identifiable, Equatable, Codable, Sendable {
    struct Slot: Equatable, Codable, Sendable {
        let number: Int
        let reference: String
    }
    let key: DeviceKey
    var slot: Slot?
    var id: DeviceKey { key }
}

enum Appearance: String, CaseIterable, Codable, Sendable {
    case system, light, dark
}

/// Only this private file relates a neutral widget slot to a real Hub ID.
/// The scope is a new random UUID for each sign-in, including to the same Hub.
struct Preferences: Codable, Equatable, Sendable {
    let scope: UUID
    var thresholds = Thresholds()
    var appearance = Appearance.system
    var pins: [Pin] = []
    private(set) var visibility: WidgetVisibility = .off
    var reminderMinutes: Int?
    var backgroundRefresh = false

    init(scope: UUID) { self.scope = scope }

    var sharedCount: Int { pins.filter { $0.slot != nil }.count }

    mutating func setVisibility(_ mode: WidgetVisibility) {
        visibility = mode
        if mode != .pins {
            for index in pins.indices { pins[index].slot = nil }
        }
    }

    func isPinned(_ key: DeviceKey) -> Bool { pins.contains { $0.key == key } }

    mutating func togglePin(_ key: DeviceKey) {
        if isPinned(key) {
            pins.removeAll { $0.key == key }
        } else {
            pins.append(Pin(key: key))
        }
    }

    mutating func share(_ key: DeviceKey, enabled: Bool) {
        guard visibility == .pins, let index = pins.firstIndex(where: { $0.key == key }) else { return }
        if !enabled {
            pins[index].slot = nil
        } else if pins[index].slot == nil {
            let used = pins.compactMap { $0.slot?.number }
            guard let next = (1...8).first(where: { !used.contains($0) }) else { return }
            pins[index].slot = .init(number: next, reference: WidgetRoute.newReference())
        }
    }

    func resolve(_ reference: String) -> DeviceKey? {
        guard visibility == .pins else { return nil }
        return pins.first(where: { $0.slot?.reference == reference })?.key
    }
}

struct PreferenceStore {
    private let directory: URL

    init(directory: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]) {
        self.directory = directory.appending(path: "GuanlanPreferences", directoryHint: .isDirectory)
    }

    private var file: URL { directory.appending(path: "preferences.json") }

    func load(for scope: UUID) -> Preferences {
        guard let data = try? Data(contentsOf: file),
              let settings = try? JSONDecoder().decode(Preferences.self, from: data),
              settings.scope == scope, Set(settings.pins.map(\.key)).count == settings.pins.count
        else { return Preferences(scope: scope) }
        return settings
    }

    func save(_ settings: Preferences, whenLocked: Bool) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var folder = directory
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try folder.setResourceValues(flags)
        let protection: Data.WritingOptions = whenLocked
            ? .completeFileProtectionUntilFirstUserAuthentication : .completeFileProtection
        try JSONEncoder().encode(settings).write(to: file, options: [.atomic, protection])
    }

    func clear() {
        try? FileManager.default.removeItem(at: file)
    }
}
