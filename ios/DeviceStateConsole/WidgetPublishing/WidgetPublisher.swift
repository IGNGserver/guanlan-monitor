import Foundation
#if canImport(WidgetKit) && !APP_ONLY
import WidgetKit
#endif

/// The sole writer. The host advances generation *before* sign-out, switching
/// accounts or changing which pins may leave the app. No suspension points
/// between checking a generation and replacing/removing its file.
actor WidgetPublisher {
    private struct Update {
        let projection: WidgetProjection
        let visibility: WidgetVisibility
        let generation: UInt64
        let sample: Bool
    }

    private let resolve: @Sendable () -> WidgetFile
    private let clock: @Sendable () -> Date
    private let reload: @Sendable (WidgetKind) -> Void
    private var generation: UInt64 = 0
    private var revision = 0
    private var last: WidgetSnapshot?
    private var pending: Update?
    private var blocked = false

    init(
        resolve: @Sendable @escaping () -> WidgetFile = { .resolve() },
        clock: @Sendable @escaping () -> Date = { .now },
        reload: @Sendable @escaping (WidgetKind) -> Void = { kind in
            #if canImport(WidgetKit) && !APP_ONLY
            WidgetCenter.shared.reloadTimelines(ofKind: kind.rawValue)
            #endif
        }
    ) {
        self.resolve = resolve
        self.clock = clock
        self.reload = reload
    }

    func status() -> WidgetAvailability {
        switch resolve() {
        case .appOnly: return .appOnly
        case .unavailable: return .unavailable
        case .group(let url):
            if blocked { return .blocked }
            do {
                let current = try WidgetFile.group(url).read()
                revision = max(revision, current?.revision ?? 0)
                return current.map { .published($0.revision) } ?? .ready
            } catch {
                return .invalid
            }
        }
    }

    func clear(generation: UInt64) -> WidgetAvailability {
        guard generation >= self.generation else { return .blocked }
        self.generation = generation
        pending = nil
        last = nil
        let file = resolve()
        // Serialize deletion with commits, but never notify WidgetKit for an absent group.
        defer {
            if case .group = file { WidgetKind.allCases.forEach(reload) }
        }
        switch file {
        case .appOnly: return .appOnly
        case .unavailable:
            blocked = true
            return .unavailable
        case .group(let url):
            do {
                try FileManager.default.removeItem(at: url)
            } catch let error as CocoaError where error.code == .fileNoSuchFile {
                // An absent snapshot is already clear.
            } catch {
                blocked = true
                return .blocked
            }
            blocked = false
            return .ready
        }
    }

    func proveSharing(generation: UInt64) -> WidgetAvailability {
        guard generation >= self.generation else { return .blocked }
        self.generation = generation
        guard case .group = resolve() else { return status() }
        // Two distinguishable revisions allow a human to verify the extension,
        // rather than treating group access by the host as proof of sharing.
        _ = status()
        let count = revision.isMultiple(of: 2) ? 1 : 2
        let now = clock()
        let projection = WidgetProjection(
            checkedAt: now, lastAttemptAt: now, refreshState: .ok,
            fleet: .init(total: 3, online: 3, offline: 0, unknown: 0,
                         affected: count, critical: 0, warning: count), pins: []
        )
        return commit(Update(projection: projection, visibility: .summary, generation: generation, sample: true))
    }

    func publish(_ projection: WidgetProjection, visibility: WidgetVisibility,
                 generation: UInt64, force: Bool = false) -> WidgetAvailability {
        guard generation >= self.generation else { return .blocked }
        if visibility == .off { return clear(generation: generation) }
        let changedScope = generation > self.generation
        self.generation = generation
        guard !blocked else { return .blocked }
        guard case .group = resolve() else { return status() }
        let update = Update(projection: projection, visibility: visibility, generation: generation, sample: false)
        if !changedScope, let last, last.sample != true {
            guard projection.checkedAt >= (pending?.projection.checkedAt ?? last.checkedAt) else {
                return .published(last.revision)
            }
            let samePins = visibility != .pins || last.pins.elementsEqual(projection.pins) { old, new in
                old.reference == new.reference && old.label == new.label && old.status == new.status
                    && old.reason == new.reason && old.severity == new.severity
            }
            if !force, last.visibility == visibility, samePins,
               last.refreshState == projection.refreshState, last.fleet == projection.fleet,
               (0..<60).contains(clock().timeIntervalSince(last.publishedAt)) {
                pending = update
                return .published(last.revision)
            }
        }
        return commit(update)
    }

    func flush() -> WidgetAvailability {
        guard let pending else { return status() }
        return commit(pending)
    }

    private func commit(_ update: Update) -> WidgetAvailability {
        guard update.generation == generation, !blocked else { return .blocked }
        pending = nil
        guard case .group(var url) = resolve() else { return status() }
        let projection = update.projection
        let now = clock()
        if revision == 0 { _ = status() }
        let next = revision < Int.max - 1 ? revision + 1 : 1
        let pins = update.visibility == .pins ? projection.pins.map { $0.display(at: now, showValues: true) } : []
        let snapshot = WidgetSnapshot(
            version: 1, revision: next, visibility: update.visibility,
            checkedAt: projection.checkedAt, publishedAt: now,
            staleAt: projection.checkedAt.addingTimeInterval(WidgetSnapshot.staleDelay),
            hideAt: projection.checkedAt.addingTimeInterval(WidgetSnapshot.hideDelay),
            lastAttemptAt: projection.lastAttemptAt, refreshState: projection.refreshState,
            fleet: projection.fleet, pins: pins, sample: update.sample ? true : nil
        )
        guard let data = try? snapshot.data() else {
            return clear(generation: generation) == .ready ? .invalid : .blocked
        }
        do {
            #if os(iOS)
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var flags = URLResourceValues()
            flags.isExcludedFromBackup = true
            try url.setResourceValues(flags)
            #else
            try data.write(to: url, options: .atomic)
            #endif
            guard try WidgetFile.group(url).read()?.revision == next else {
                throw CocoaError(.fileWriteUnknown)
            }
            let kinds = snapshot.changedKinds(since: last)
            last = snapshot
            revision = next
            kinds.forEach(reload)
            return .published(next)
        } catch {
            _ = clear(generation: generation)
            blocked = true
            return .blocked
        }
    }
}

extension WidgetSnapshot {
    /// Device widgets without a shared pin display the same setup prompt even
    /// when the host updates its summary. Their timelines need no new budget.
    func changedKinds(since previous: Self?) -> [WidgetKind] {
        guard let previous else { return WidgetKind.allCases }
        let checkChanged = floor(checkedAt.timeIntervalSince1970 / 60)
            != floor(previous.checkedAt.timeIntervalSince1970 / 60) || refreshState != previous.refreshState
        var kinds: [WidgetKind] = []
        if checkChanged || fleet != previous.fleet || pins != previous.pins || sample != nil || previous.sample != nil {
            kinds.append(.fleet)
        }
        if pins.first != previous.pins.first || (checkChanged && !pins.isEmpty) {
            kinds.append(.firstPin)
        }
        if pins != previous.pins || (checkChanged && !pins.isEmpty) {
            kinds.append(.device)
        }
        return kinds
    }
}
