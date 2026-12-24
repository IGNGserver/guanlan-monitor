import SwiftUI

/// The live panel owns its own selection. Recompute only on a new observation,
/// never as a result of inspecting the existing buffer.
struct LiveMetricChart: View {
    let device: DeviceKey
    let traceID: UUID
    let history: [LiveMetrics]
    let thresholds: Threshold?
    @Binding var cursor: Date?
    @Environment(\.dynamicTypeSize) private var type
    @Environment(Monitor.self) private var monitor
    @State private var result: (input: Input, chart: ChartPresentation)?

    private struct Input: Hashable {
        let session: UUID?
        let device: DeviceKey
        let traceID: UUID
        let first: Date?
        let last: Date?
        let value: Double?
        let count: Int
    }

    var body: some View {
        let request = Input(session: monitor.session?.id, device: device, traceID: traceID,
                            first: history.first?.observedAt, last: history.last?.observedAt,
                            value: history.last?.cpuPercent, count: history.count)
        Group {
            if let result, result.input.session == request.session,
               result.input.device == request.device, result.input.traceID == traceID, request.count > 0 {
                TraceChart(data: result.chart, thresholds: thresholds, cursor: $cursor)
            } else {
                Color.clear.frame(height: LoadingPresentation.chartHeight(
                    compact: false, accessibility: type.isAccessibilitySize
                )).accessibilityHidden(true)
            }
        }
        .task(id: request) {
            guard !history.isEmpty else { result = nil; return }
            let values = history
            let prepared = await Task.detached(priority: .userInitiated) {
                let points = values.compactMap { sample -> SamplePoint? in
                    guard let value = sample.cpuPercent, (0...100).contains(value) else { return nil }
                    return SamplePoint(timestamp: sample.observedAt, value: value)
                }
                return ChartPresentation(traces: [Trace(id: "cpu", name: "CPU", points: points)], unit: .percent)
            }.value
            guard !Task.isCancelled, request.session == monitor.session?.id else { return }
            result = (request, prepared)
        }
    }
}
