import Foundation

enum WidgetSelection: Equatable, Sendable {
    case fleet
    case device(reference: String?, panel: WidgetPanel)

    func pins(in snapshot: WidgetSnapshot) -> [WidgetPin] {
        switch self {
        case .fleet: return snapshot.pins
        case .device(nil, _): return Array(snapshot.pins.prefix(1))
        case let .device(reference?, _): return snapshot.pins.filter { $0.reference == reference }
        }
    }
}

/// Renderers receive the minimum for one selection at one instant, never the entire file.
struct WidgetFrame: Equatable, Sendable {
    enum Content: Equatable, Sendable {
        case fleet(WidgetFleet, [WidgetPin])
        case device(WidgetPin, WidgetPanel)
        case proof(revision: Int, count: Int)
        case prompt(Prompt)
    }

    enum Prompt: Sendable { case setup, unavailable, choose, removed, expired, clock }
    enum Freshness: Sendable { case current, lastKnown, stale }

    let date: Date
    let checkedAt: Date?
    let freshness: Freshness
    let content: Content
    let route: WidgetRoute
}

struct WidgetSchedule: Sendable {
    enum Reload: Sendable { case never, atEnd, later }
    let frames: [WidgetFrame]
    let reload: Reload

    static func read(_ selection: WidgetSelection, file: WidgetFile = .resolve(), now: Date = .now) -> Self {
        do {
            guard let snapshot = try file.read() else { return prompt(.setup, now: now) }
            return make(snapshot, selection: selection, now: now)
        } catch {
            return prompt(.unavailable, now: now, reload: .later)
        }
    }

    static func prompt(_ prompt: WidgetFrame.Prompt, now: Date, reload: Reload = .never) -> Self {
        let frame = WidgetFrame(date: now, checkedAt: nil, freshness: .stale, content: .prompt(prompt), route: .settings)
        return Self(frames: [frame], reload: reload)
    }

    static func make(_ snapshot: WidgetSnapshot, selection: WidgetSelection, now: Date) -> Self {
        guard snapshot.isValid, snapshot.publishedAt <= now else {
            return prompt(.clock, now: now, reload: .later)
        }
        let pins = selection.pins(in: snapshot)
        let destination: WidgetRoute
        switch selection {
        case .fleet:
            destination = snapshot.sample == true ? .settings : .attention
        case let .device(reference, panel):
            guard let pin = pins.first else {
                return prompt(reference == nil ? .choose : .removed, now: now)
            }
            destination = .device(reference: pin.reference, panel: panel)
        }

        // Retire values together at the first relevant observation cutoff. Grouping avoids
        // a burst of nearly simultaneous timeline entries for many independently timed pins.
        let observations = pins.flatMap { pin in
            [pin.reportedAt] + WidgetPanel.allCases.map { pin.readings[$0]?.observedAt }
        }.compactMap { $0 }
        let expiry = observations.map { $0.addingTimeInterval(WidgetSnapshot.readingLifetime) }
            .filter { $0 > now }.min()
        var boundaries = [snapshot.staleAt, snapshot.hideAt]
        if let expiry, expiry < snapshot.staleAt { boundaries.append(expiry) }

        // Near a cutoff, prefer the more conservative state early to showing data too long.
        var slots: [(date: Date, asOf: Date)] = [(now, now)]
        for cutoff in boundaries.sorted() where cutoff > now {
            let last = slots.count - 1
            if cutoff.timeIntervalSince(slots[last].date) < 4 * 60 {
                slots[last].asOf = cutoff
            } else {
                slots.append((cutoff, cutoff))
            }
        }

        let frames = slots.map { date, asOf in
            let freshness: WidgetFrame.Freshness = asOf >= snapshot.staleAt
                ? .stale : (snapshot.refreshState == .ok ? .current : .lastKnown)
            let showValues = freshness == .current && (expiry.map { asOf < $0 } ?? false)
            let content: WidgetFrame.Content
            if asOf >= snapshot.hideAt {
                content = .prompt(.expired)
            } else if snapshot.sample == true {
                content = .proof(revision: snapshot.revision, count: snapshot.fleet.affected)
            } else if case let .device(_, panel) = selection, let pin = pins.first {
                content = .device(pin.display(at: asOf, showValues: showValues), panel)
            } else {
                content = .fleet(snapshot.fleet, pins.map { $0.display(at: asOf, showValues: showValues) })
            }
            return WidgetFrame(date: date, checkedAt: snapshot.checkedAt, freshness: freshness,
                               content: content, route: destination)
        }
        return Self(frames: frames, reload: frames.count > 1 ? .atEnd : .later)
    }
}
