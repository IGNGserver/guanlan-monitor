import Foundation
import Observation

/// SwiftUI can attach a Section or Group task to several rows. Coalesce them
/// per visible component so a single response is prepared once. A late task
/// cannot publish into a different device, range or series selection.
@MainActor @Observable
final class ChartPreparation<Request: Equatable & Sendable, Value: Sendable> {
    private(set) var ready: (request: Request, data: Value)?
    @ObservationIgnored private var current: (request: Request, generation: UUID, task: Task<Value, Never>)?

    func load(_ request: Request, build: @escaping @Sendable () -> Value) async {
        guard !Task.isCancelled else { return }
        if ready?.request == request {
            current?.task.cancel()
            current = nil
            return
        }
        if current?.request != request {
            current?.task.cancel()
            current = (request, UUID(), Task.detached(priority: .userInitiated, operation: build))
        }
        guard let work = current else { return }
        let result = await work.task.value
        guard !Task.isCancelled, current?.generation == work.generation else { return }
        current = nil
        ready = (request, result)
    }
}
