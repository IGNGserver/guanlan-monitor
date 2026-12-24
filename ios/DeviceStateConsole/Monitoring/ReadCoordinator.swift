import Foundation

enum ReadKey: Hashable, Sendable {
    case inventory, version
    case overview(HistoryWindow, Int)
    case metrics(DeviceKey, String, Int)
    case traffic(DeviceKey, TrafficQuery)
    case connection(DeviceKey)
    case live(DeviceKey, LiveTopic, String)

    var priority: Int {
        switch self {
        case .inventory: 0
        case .overview: 2
        default: 1
        }
    }
}

/// Each scene has a separate waiter. Only the last waiter leaving cancels a
/// shared request. An old completion cannot finish its replacement.
actor ReadCoordinator {
    private struct Request: Hashable {
        let scope: UUID
        let key: ReadKey
        let resultType: ObjectIdentifier
    }

    private struct Work {
        let id = UUID()
        let operation: @Sendable () async throws -> any Sendable
        var waiters = [UUID: CheckedContinuation<any Sendable, Error>]()
        var task: Task<Void, Never>?
    }

    private var jobs = [Request: Work]()
    private var pending = [Request]()
    private var cooldowns = [Request: ContinuousClock.Instant]()
    private var running = 0
    private var limit = 2

    func setConstrained(_ value: Bool) {
        limit = value ? 1 : 2
        drain()
    }

    func read<T: Sendable>(
        scope: UUID, key: ReadKey, _ operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        let request = Request(scope: scope, key: key, resultType: ObjectIdentifier(T.self))
        // Reattaching a view or pulling manually must not bypass Retry-After.
        let now = ContinuousClock.now
        cooldowns = cooldowns.filter { $0.value > now }
        if let until = cooldowns[request] {
            throw HubError.rateLimited(seconds: Int(now.duration(to: until).components.seconds) + 1)
        }
        let waiter = UUID()
        let value: any Sendable = try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                if jobs[request] == nil {
                    jobs[request] = Work(operation: operation)
                    let index = pending.firstIndex { $0.key.priority > key.priority } ?? pending.endIndex
                    pending.insert(request, at: index)
                }
                jobs[request]?.waiters[waiter] = continuation
                drain()
            }
        } onCancel: {
            Task { await self.leave(request, waiter: waiter) }
        }
        try Task.checkCancellation()
        guard let typed = value as? T else { throw HubError.invalidResponse }
        return typed
    }

    func cancel(scope: UUID) {
        for request in jobs.keys.filter({ $0.scope == scope }) {
            guard let work = jobs.removeValue(forKey: request) else { continue }
            work.task?.cancel()
            for waiter in work.waiters.values { waiter.resume(throwing: CancellationError()) }
        }
        pending.removeAll { $0.scope == scope }
        cooldowns = cooldowns.filter { $0.key.scope != scope }
    }

    private func leave(_ request: Request, waiter: UUID) {
        guard let consumer = jobs[request]?.waiters.removeValue(forKey: waiter) else { return }
        consumer.resume(throwing: CancellationError())
        if jobs[request]?.waiters.isEmpty == true {
            jobs.removeValue(forKey: request)?.task?.cancel()
            pending.removeAll { $0 == request }
        }
    }

    private func drain() {
        while running < limit && !pending.isEmpty {
            let request = pending.removeFirst()
            guard let work = jobs[request] else { continue }
            running += 1
            jobs[request]?.task = Task { [id = work.id, operation = work.operation] in
                let result: Result<any Sendable, Error>
                do {
                    try Task.checkCancellation()
                    result = .success(try await operation())
                } catch {
                    result = .failure(error)
                }
                running -= 1
                if jobs[request]?.id == id, let finished = jobs.removeValue(forKey: request) {
                    if case .failure(let error) = result,
                       case .rateLimited(let seconds) = error as? HubError {
                        cooldowns[request] = .now.advanced(by: .seconds(max(1, seconds)))
                    }
                    for consumer in finished.waiters.values { consumer.resume(with: result) }
                }
                drain()
            }
        }
    }
}

enum PollPolicy {
    static func delay(base: Int, failures: Int, constrained: Bool, retryAfter: Int = 0) -> Int {
        let floor = constrained ? max(30, base) : base
        let delay = min(120, floor * (1 << min(4, max(0, failures))))
        return max(delay, retryAfter)
    }
}
