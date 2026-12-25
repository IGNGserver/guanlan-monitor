import Foundation
import Network
import Observation

enum BootstrapPhase: Equatable {
    case pending, checking, delayed, retry, ready

    var canSubmit: Bool { self == .ready }
}

/// One authenticated scope for all windows. Only the host manages credentials,
/// schedules reads and maps real identifiers to anonymous widget references.
@MainActor @Observable
final class Monitor {
    let hub: HubClient
    let updater = Updater()
    private let restoreTimeout: Duration
    let reads = ReadCoordinator()

    private(set) var session: HubSession?
    private(set) var preferences = Preferences(scope: UUID())
    private(set) var fleet = FleetHealth() {
        didSet {
            detailReadings = detailReadings.filter { fleet[$0.key]?.state == .online }
            failedChecks = failedChecks.filter { fleet[$0]?.state == .online }
            rebuildAttention()
        }
    }
    private(set) var attention = AppAttention()
    private(set) var detailReadings = [DeviceKey: AttentionReading]()
    private(set) var failedChecks = Set<DeviceKey>()
    private(set) var detailRetry: Date?
    var coverage: Int {
        let now = Date.now
        return detailReadings.filter { !failedChecks.contains($0.key) && $0.value.isFresh(at: now) }.count
    }

    private func rebuildAttention() {
        attention = AppAttention(fleet, details: detailReadings)
    }

    func checkDetails(all: Bool) async {
        guard let scope = session?.id, confirmed, !accessDenied else { return }
        guard (detailRetry ?? .distantPast) <= .now else { return }
        detailRetry = nil
        let budget = constrained ? 120 : 240
        let ordered = fleet.devices.filter { $0.state == .online }.sorted {
            let rank: (DeviceSummary) -> Int = { device in
                if self.preferences.isPinned(device.key) { return 0 }
                return self.attention.affected.contains(device.key) ? 1 : 2
            }
            return rank($0) < rank($1)
        }
        let limit = all ? ordered.count : (constrained ? 4 : 12)
        let devices = ordered.prefix(limit).filter { device in
            all || failedChecks.contains(device.key) || detailReadings[device.key].map {
                Date.now.timeIntervalSince($0.date) >= 60
            } != false
        }
        let width = constrained ? 1 : 2
        let window = HistoryWindow.fiveMinutes.rawValue
        for start in stride(from: 0, to: devices.count, by: width) {
            guard !Task.isCancelled, session?.id == scope, confirmed, !accessDenied else { return }
            let keys = devices.dropFirst(start).prefix(width).map(\.key).filter { fleet[$0]?.state == .online }
            let outcomes = await withTaskGroup(of: (DeviceKey, Result<AttentionReading, HubError>?).self) { group in
                for key in keys {
                    group.addTask { [hub, reads] in
                        do {
                            let report = try await reads.read(scope: scope, key: .metrics(key, window, budget)) {
                                try await hub.metrics(scope: scope, deviceId: key.rawValue, window: window, pointBudget: budget)
                            }
                            guard report.status == "online" else { return (key, .failure(.invalidResponse)) }
                            return (key, .success(AttentionReading.evaluate(report, at: .now)))
                        } catch is CancellationError { return (key, nil) }
                        catch { return (key, .failure(error as? HubError ?? .offline)) }
                    }
                }
                var results = [(DeviceKey, Result<AttentionReading, HubError>?)]()
                for await outcome in group { results.append(outcome) }
                return results
            }
            guard !Task.isCancelled, session?.id == scope, confirmed, !accessDenied else { return }
            for (key, result) in outcomes where fleet[key]?.state == .online {
                switch result {
                case .success(let reading):
                    detailReadings[key] = reading
                    failedChecks.remove(key)
                case .failure(let error):
                    failedChecks.insert(key)
                    if error == .expired || error == .forbidden {
                        await handle(error, scope: scope)
                        return
                    }
                    if case .rateLimited(let seconds) = error {
                        let deadline = Date.now.addingTimeInterval(TimeInterval(max(1, seconds)))
                        detailRetry = max(detailRetry ?? .distantPast, deadline)
                    }
                case nil: return
                }
            }
            rebuildAttention()
            if detailRetry != nil { return }
        }
    }

    private(set) var checkedAt: Date?
    private(set) var attemptedAt: Date?
    private(set) var confirmed = false
    private(set) var bootstrap = BootstrapPhase.pending
    private(set) var retryQueued = false
    private(set) var connecting = false
    private(set) var refreshing = false
    private(set) var constrained = false
    private(set) var problem: HubError?
    private(set) var loginRetry: Date?
    private(set) var widgetStatus: WidgetAvailability = .unavailable
    private(set) var preferenceError = false
    private(set) var backgroundError = false
    private(set) var reminderError = false
    private(set) var reminderRequest: UUID?

    @ObservationIgnored private let publisher: WidgetPublisher
    @ObservationIgnored private let store: PreferenceStore
    @ObservationIgnored private let network = NWPathMonitor()
    @ObservationIgnored private var restoreTask: Task<Void, Never>?
    @ObservationIgnored private var poll: Task<Void, Never>?
    @ObservationIgnored private var scenes = [UUID: Bool]()
    @ObservationIgnored private var pathConstrained = false
    @ObservationIgnored private var lastReadSlow = false
    @ObservationIgnored private var failures = 0
    private(set) var cooldown: Date?
    @ObservationIgnored private var widgetGeneration: UInt64 = 1
    @ObservationIgnored private var needsClear = false
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private var requestID = UUID()
    @ObservationIgnored private var reminderRevision = UUID()

    var badge: Int { confirmed ? attention.count : 0 }
    var accessDenied: Bool { problem == .forbidden }

    @ObservationIgnored private var attempt: RestoreAttempt?
    @ObservationIgnored private var localCleanup: Task<Void, Never>?

    init(hub: HubClient = HubClient(), publisher: WidgetPublisher = WidgetPublisher(),
         store: PreferenceStore = PreferenceStore(), restoreTimeout: Duration = .seconds(2)) {
        self.hub = hub
        self.publisher = publisher
        self.store = store
        self.restoreTimeout = restoreTimeout
        network.pathUpdateHandler = { [weak self] path in
            let limited = path.isConstrained
            Task { @MainActor in
                self?.pathConstrained = limited
                self?.updateBudget()
            }
        }
        network.start(queue: DispatchQueue(label: "Guanlan.network"))
        Reminders.install { [weak self] in self?.reminderRequest = UUID() }
    }

    private func updateBudget() {
        let current = pathConstrained || lastReadSlow || ProcessInfo.processInfo.isLowPowerModeEnabled
        if constrained != current {
            constrained = current
            Task { await reads.setConstrained(current) }
        }
    }

    func bootstrapIfNeeded(retry: Bool = false) async {
        if let restoreTask {
            // A synchronous Keychain call cannot be preempted. Queue just one
            // retry behind it rather than running competing reads.
            if retry && bootstrap == .delayed { retryQueued = true }
            return await restoreTask.value
        }
        guard session == nil, bootstrap == .pending || (retry && bootstrap == .retry) else { return }
        let ticket = RestoreAttempt(timeout: restoreTimeout)
        attempt = ticket
        bootstrap = .checking
        problem = nil
        let deadline = Task { @MainActor in
            do { try await Task.sleep(until: ticket.deadline, clock: .continuous) }
            catch { return }
            if attempt === ticket, ticket.expire() { bootstrap = .delayed }
        }
        // Owned by the app. A disappearing window cannot cancel another window's lookup.
        let task = Task { @MainActor in
            defer {
                deadline.cancel()
                if attempt === ticket {
                    attempt = nil
                    restoreTask = nil
                    if retryQueued {
                        retryQueued = false
                        Task { await bootstrapIfNeeded(retry: true) }
                    }
                }
            }
            do {
                let restored = try await hub.restore(attempt: ticket)
                guard attempt === ticket, bootstrap == .checking else { return }
                bootstrap = .ready
                if let restored {
                    establish(restored, cached: nil)
                    if let cached = await hub.cachedInventory(scope: restored.id),
                       session?.id == restored.id, checkedAt == nil, !accessDenied {
                        fleet = FleetHealth(cached.devices, thresholds: preferences.thresholds)
                        checkedAt = cached.checkedAt
                    }
                } else {
                    scheduleSignedOutCleanup()
                }
            } catch {
                guard attempt === ticket else { return }
                problem = error as? HubError ?? .storage
                if problem == .expired {
                    bootstrap = .ready
                    scheduleSignedOutCleanup()
                } else {
                    bootstrap = .retry
                }
            }
        }
        restoreTask = task
        await task.value
    }

    private func scheduleSignedOutCleanup() {
        needsClear = true
        widgetGeneration &+= 1
        let generation = widgetGeneration
        localCleanup = Task.detached(priority: .utility) { [store] in
            store.clear()
            SignedOutTasks.cancel()
        }
        Task { await hub.clearUnusedCache() }
        Task { await clearWidgets(ifCurrent: generation) }
    }

    func connect(address: String, accessKey: String, remember: Bool) async {
        guard session == nil, !connecting, bootstrap.canSubmit, problem != .protectedData,
              (loginRetry ?? .distantPast) <= .now else { return }
        connecting = true
        problem = nil
        loginRetry = nil
        defer { connecting = false }
        do {
            let result = try await hub.login(address: address, accessKey: accessKey, remember: remember)
            // Old settings and system requests must be gone before scheduling new ones.
            await localCleanup?.value
            localCleanup = nil
            establish(result, cached: nil)
        } catch {
            guard !Task.isCancelled, !(error is CancellationError) else { return }
            if case .rateLimited(let seconds) = error as? HubError {
                loginRetry = Date.now.addingTimeInterval(TimeInterval(seconds))
            }
            problem = error as? HubError ?? .offline
        }
    }

    private func establish(_ account: HubSession, cached: Inventory?) {
        session = account
        let settings = account.remembered ? store.load(for: account.id) : Preferences(scope: account.id)
        preferences = settings
        fleet = FleetHealth(cached?.devices ?? [], thresholds: settings.thresholds)
        checkedAt = cached?.checkedAt
        attemptedAt = nil
        problem = nil
        loginRetry = nil
        cooldown = nil
        failures = 0
        confirmed = false
        preferenceError = false
        widgetGeneration &+= 1
        let generation = widgetGeneration
        Task {
            if settings.visibility == .off {
                await clearWidgets(ifCurrent: generation)
            } else {
                let status = await publisher.status()
                if widgetGeneration == generation { widgetStatus = status }
            }
        }
        schedule()
        beginPolling()
    }

    func disconnect(expired: Bool = false) async {
        guard let scope = session?.id else { return }
        // Close the view hierarchy and invalidate queued work before awaiting any actors.
        session = nil
        updater.cancelDownload()
        detailRetry = nil
        problem = expired ? .expired : nil
        connecting = true
        poll?.cancel()
        poll = nil
        cancelRead()
        fleet = FleetHealth()
        checkedAt = nil
        attemptedAt = nil
        confirmed = false
        preferences = Preferences(scope: UUID())
        reminderRevision = UUID()
        reminderRequest = nil
        reminderError = false
        Reminders.remove()
        BackgroundRefresh.cancel()
        store.clear()
        widgetGeneration &+= 1
        let generation = widgetGeneration
        async let end: Void = hub.logout()
        await reads.cancel(scope: scope)
        await clearWidgets(ifCurrent: generation)
        await end
        connecting = false
    }

    func handle(_ error: HubError, scope: UUID) async {
        guard session?.id == scope else { return }
        switch error {
        case .expired:
            await disconnect(expired: true)
        case .forbidden:
            problem = .forbidden
            BackgroundRefresh.cancel()
            confirmed = false
            poll?.cancel()
            poll = nil
            cancelRead()
            await reads.cancel(scope: scope)
            guard session?.id == scope else { return }
            await publish(state: .deferred, force: true)
        default: break
        }
    }

    /// A scene that is viewing a root list needs a faster check than a detail.
    /// A single scene going away must not cancel another scene's observations.
    func scene(_ id: UUID, active: Bool, needsList: Bool) {
        let wasEmpty = scenes.isEmpty
        if active {
            scenes[id] = needsList
            updateBudget()
            if wasEmpty {
                confirmed = false
                Task {
                    await bootstrapIfNeeded(retry: problem == .protectedData)
                    if needsClear && session != nil { await clearWidgets() }
                    beginPolling()
                }
            }
        } else {
            scenes[id] = nil
            if scenes.isEmpty && !wasEmpty {
                poll?.cancel()
                poll = nil
                cancelRead()
                confirmed = false
                schedule()
                Task { _ = await publisher.flush() }
            }
        }
    }

    private func beginPolling() {
        guard poll == nil, !scenes.isEmpty, !accessDenied, let scope = session?.id else { return }
        poll = Task { @MainActor in
            while !Task.isCancelled, session?.id == scope, !scenes.isEmpty {
                await refresh(force: false)
                let base = scenes.values.contains(true) ? 15 : 30
                let policy = PollPolicy.delay(base: base, failures: failures, constrained: constrained)
                let delay = min(120, Double(policy) * (failures == 0 ? 1 : Double.random(in: 0.9...1.1)))
                let timeout = max(delay, cooldown?.timeIntervalSinceNow ?? 0)
                do { try await Task.sleep(for: .seconds(timeout)) } catch { return }
            }
        }
    }

    func refresh(force: Bool = true) async {
        guard !scenes.isEmpty, !Task.isCancelled else { return }
        await refreshInventory(force: force)
    }

    private func refreshInventory(force: Bool) async {
        guard let scope = session?.id, !accessDenied else { return }
        if let reading { return await reading.value }
        guard (cooldown ?? .distantPast) <= .now else { return }
        let id = UUID()
        requestID = id
        refreshing = true
        attemptedAt = .now
        let task = Task { await read(scope: scope, id: id, force: force) }
        reading = task
        await task.value
        if requestID == id {
            reading = nil
            refreshing = false
        }
    }

    private func cancelRead() {
        requestID = UUID()
        reading?.cancel()
        reading = nil
        refreshing = false
    }

    private func read(scope: UUID, id: UUID, force: Bool) async {
        let start = ContinuousClock.now
        do {
            let inventory = try await reads.read(scope: scope, key: .inventory) { [hub] in
                try await hub.inventory(scope: scope)
            }
            guard let current = await hub.currentSession(), current.id == scope,
                  session?.id == scope, requestID == id, !Task.isCancelled else { return }
            session = current
            if !current.remembered, preferences.backgroundRefresh {
                edit { $0.backgroundRefresh = false }
            }
            lastReadSlow = start.duration(to: .now) >= .milliseconds(1500)
            updateBudget()
            fleet = FleetHealth(inventory.devices, thresholds: preferences.thresholds)
            checkedAt = inventory.checkedAt
            confirmed = true
            cooldown = nil
            failures = 0
            problem = nil
            // Only an authenticated complete inventory is evidence of a deletion.
            if preferences.pins.contains(where: { fleet[$0.key] == nil }) {
                edit { $0.pins.removeAll { fleet[$0.key] == nil } }
            } else {
                await publish(state: .ok, force: force)
            }
        } catch is CancellationError {
            return
        } catch {
            guard requestID == id, session?.id == scope, !Task.isCancelled else { return }
            let failure = error as? HubError ?? .offline
            failures += 1
            confirmed = false
            problem = failure
            if case let .rateLimited(seconds) = failure {
                cooldown = Date.now.addingTimeInterval(TimeInterval(seconds))
            }
            if failure == .expired || failure == .forbidden {
                await handle(failure, scope: scope)
                return
            }
            if let checkedAt, !(0..<86_400).contains(-checkedAt.timeIntervalSinceNow) {
                fleet = FleetHealth()
                self.checkedAt = nil
            }
            await publish(state: failure == .protectedData ? .deferred : .unreachable, force: force)
        }
    }

    func edit(_ change: (inout Preferences) -> Void) {
        guard let account = session else { return }
        var next = preferences
        change(&next)
        guard next != preferences else { return }
        let privacyChanged = next.pins != preferences.pins || next.visibility != preferences.visibility
        let rulesChanged = next.thresholds != preferences.thresholds
        let schedulingChanged = next.backgroundRefresh != preferences.backgroundRefresh
        preferences = next
        persist(account)
        if rulesChanged {
            fleet = FleetHealth(fleet.devices, thresholds: next.thresholds)
        }
        if schedulingChanged { schedule() }
        if privacyChanged || rulesChanged {
            if privacyChanged {
                widgetGeneration &+= 1
                needsClear = true
            }
            let generation = widgetGeneration
            Task {
                if privacyChanged { await clearWidgets(ifCurrent: generation) }
                guard generation == widgetGeneration else { return }
                await publish(state: confirmed ? .ok : .deferred, force: true)
            }
        }
    }

    private func persist(_ account: HubSession) {
        guard account.remembered else { return }
        do {
            try store.save(preferences, whenLocked: account.backgroundAccess)
            preferenceError = false
        } catch {
            // Never restore an old, less restrictive widget policy on relaunch.
            store.clear()
            preferenceError = true
        }
    }

    private func publish(state: WidgetRefreshState, force: Bool) async {
        guard preferences.visibility != .off, let checkedAt, !needsClear else { return }
        let generation = widgetGeneration
        let snapshot = fleet.projection(preferences: preferences, checkedAt: checkedAt,
                                        attemptedAt: attemptedAt, state: state, now: .now)
        let status = await publisher.publish(snapshot, visibility: preferences.visibility,
                                             generation: generation, force: force)
        guard generation == widgetGeneration else { return }
        widgetStatus = status
        needsClear = status == .blocked
    }

    func clearWidgets(ifCurrent generation: UInt64? = nil) async {
        if let generation, widgetGeneration != generation { return }
        if generation == nil { widgetGeneration &+= 1 }
        let revision = widgetGeneration
        let status = await publisher.clear(generation: revision)
        guard widgetGeneration == revision else { return }
        widgetStatus = status
        needsClear = status == .blocked || status == .unavailable
    }

    func proveWidgets() async {
        guard preferences.visibility == .off else { return }
        widgetGeneration &+= 1
        let revision = widgetGeneration
        let status = await publisher.proveSharing(generation: revision)
        guard widgetGeneration == revision else { return }
        widgetStatus = status
    }

    func setBackgroundAccess(_ enabled: Bool) async {
        guard let current = session, current.remembered else { return }
        do {
            let updated = try await hub.setBackgroundAccess(enabled, scope: current.id)
            guard session?.id == updated.id else { return }
            session = updated
            persist(updated)
            schedule()
        } catch {
            if session?.id == current.id { preferenceError = true }
        }
    }

    private func schedule() {
        let enabled = session?.remembered == true && preferences.backgroundRefresh && !accessDenied
        backgroundError = !BackgroundRefresh.schedule(enabled: enabled)
    }

    func refreshInBackground() async {
        await bootstrapIfNeeded(retry: problem == .protectedData)
        if session == nil, problem == .protectedData {
            // This task was scheduled while opted in. The session is still
            // locked, so defer without replacing the last confirmed snapshot.
            _ = BackgroundRefresh.schedule(enabled: true)
            return
        }
        guard preferences.backgroundRefresh, let account = session, account.remembered,
              !accessDenied, !Task.isCancelled else { return }
        schedule()
        guard scenes.isEmpty else { return }
        if !account.backgroundAccess && !BackgroundRefresh.unlocked {
            await publish(state: .deferred, force: true)
            return
        }
        let timer = Task { @MainActor in
            do { try await Task.sleep(for: .seconds(15)) } catch { return }
            if scenes.isEmpty { cancelRead() }
        }
        defer { timer.cancel() }
        await withTaskCancellationHandler {
            await refreshInventory(force: true)
        } onCancel: {
            Task { @MainActor in if self.scenes.isEmpty { self.cancelRead() } }
        }
    }

    func setReminder(_ minutes: Int?) async {
        guard let account = session else { return }
        let revision = UUID()
        reminderRevision = revision
        reminderError = false
        guard let minutes else {
            Reminders.remove()
            edit { $0.reminderMinutes = nil }
            return
        }
        let succeeded = await Reminders.schedule(minutes: minutes)
        guard account.id == session?.id, revision == reminderRevision else {
            if session == nil || preferences.reminderMinutes == nil { Reminders.remove() }
            return
        }
        reminderError = !succeeded
        if succeeded { edit { $0.reminderMinutes = minutes } }
    }

    func consumeReminder(_ id: UUID) -> Bool {
        guard reminderRequest == id, session != nil else { return false }
        reminderRequest = nil
        return true
    }
}
