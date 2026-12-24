import Foundation
import XCTest
@testable import DeviceStateConsole

final class ChartPreparationTests: XCTestCase {
    private let origin = Date(timeIntervalSince1970: 1_800_000_000)
    private func at(_ offset: TimeInterval) -> Date { origin.addingTimeInterval(offset) }
    private func sample(_ offset: TimeInterval, _ value: Double) -> SamplePoint {
        SamplePoint(timestamp: at(offset), value: value)
    }

    func testSharedChartContract() throws {
        struct Fixture: Decodable {
            let bucket: Double
            let samples: [[Double]]
            let segments: [[Double]]
            let cursor: Double
            let value: Double?
        }
        let file = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "ChartFixture", withExtension: "json"))
        let cases = try JSONDecoder().decode([Fixture].self, from: Data(contentsOf: file))
        XCTAssertFalse(cases.isEmpty)
        for item in cases {
            let points = item.samples.map { sample($0[0], $0[1]) }
            let trace = Trace(id: "fixture", name: "CPU", points: points, bucket: item.bucket)
            let times = trace.runs.map { $0.points.map { $0.timestamp.timeIntervalSince(origin) } }
            XCTAssertEqual(times, item.segments)
            XCTAssertEqual(trace.nearest(to: at(item.cursor))?.value, item.value)
        }
    }

    func testOriginalSamplesSurvivePresentationBudgetAndRevision() {
        var points = (0..<1000).map { sample(Double($0), Double($0 % 10)) }
        points.append(sample(504, 99))
        points.append(sample(504, .nan))
        points.append(sample(700, .infinity))
        points.append(SamplePoint(timestamp: Date(timeIntervalSince1970: .nan), value: 30))
        let trace = Trace(id: "cpu", name: "CPU", points: points, budget: 32)
        XCTAssertEqual(trace.samples.count, 1000)
        XCTAssertEqual(trace.minimum, 0)
        XCTAssertEqual(trace.maximum, 99)
        XCTAssertEqual(trace.sampleMean ?? -1, 4.595, accuracy: 0.00001)
        XCTAssertEqual(trace.nearest(to: at(343.4))?.value, 3)
        XCTAssertEqual(trace.nearest(to: at(504))?.value, 99)
        XCTAssertEqual(trace.runs.first?.points.last?.timestamp, at(999))
        XCTAssertEqual(trace.runs.first?.points.first?.timestamp, origin)
        XCTAssertLessThanOrEqual(trace.runs.first?.points.count ?? .max, 32)
        XCTAssertTrue(trace.runs.first?.points.contains(where: { $0.value == 99 }) == true)
        let chart = ChartPresentation(traces: [trace], unit: .percent)
        XCTAssertEqual(chart.timeline.count, 1000)
        XCTAssertEqual(chart.valueRange, 0...100)
        let session = UUID()
        func request(_ revision: UUID) -> ChartRequest {
            .init(session: session, device: DeviceKey("same"), revision: revision, window: .hour,
                  resource: .cpu, metric: "CPU", sources: ["all:"], budget: 32)
        }
        XCTAssertNotEqual(request(UUID()), request(UUID()))
    }

    func testMedianAndExplicitBucketsAndServerExtrema() {
        let gaps = Trace(id: "g", name: "g", points: [sample(0, 1), sample(1, 0), sample(3, 1)])
        XCTAssertEqual(gaps.interval, 1)
        XCTAssertEqual(gaps.runs.count, 2)
        XCTAssertNil(gaps.nearest(to: at(2)))
        let points = (0...20).map { sample(Double($0 * 180), 0) }
        let dense = Trace(id: "a", name: "a", points: points, bucket: 60,
                          sampling: SeriesSampling(method: "minmax-v1", targetPoints: 240))
        let compressed = Trace(id: "b", name: "b", points: points, bucket: 60,
                               sampling: SeriesSampling(method: "minmax-v1", targetPoints: 20))
        XCTAssertEqual(dense.runs.count, points.count)
        XCTAssertEqual(compressed.runs.count, 1)
        XCTAssertEqual(compressed.interval, 180)
        XCTAssertEqual(compressed.nearest(to: at(90))?.timestamp, origin)
        XCTAssertEqual(HistoryWindow.week.bucketSeconds, 3600)
        XCTAssertNil(HistoryWindow.fiveMinutes.bucketSeconds)
        let empty = Trace(id: "empty", name: "empty", points: [])
        XCTAssertTrue(empty.runs.isEmpty)
        XCTAssertNil(empty.sampleMean)
        XCTAssertNil(empty.nearest(to: origin))
    }

    func testLinkedCursorMatchesWithinHalfABucketAndDoesNotCrossGaps() {
        let rx = Trace(id: "rx", name: "rx", points: [sample(0, 0), sample(10, 1), sample(40, 2)], bucket: 10)
        let tx = Trace(id: "tx", name: "tx", points: [sample(11, 3), sample(26, 4)], bucket: 10)
        let chart = ChartPresentation(traces: [rx, tx], unit: .rate, range: at(-5)...at(45))
        XCTAssertEqual(chart.timeline, [0, 10, 11, 26, 40].map(at))
        XCTAssertEqual(chart.selection(at: at(10.5)), at(10))
        XCTAssertEqual(chart.selection(at: at(18)), at(18))
        XCTAssertEqual(rx.nearest(to: at(0))?.value, 0)
        XCTAssertEqual(tx.nearest(to: at(10))?.value, 3)
        XCTAssertNil(rx.nearest(to: at(26)))
        XCTAssertEqual(chart.step(from: nil, direction: -1), at(26))
        XCTAssertEqual(chart.step(from: at(18), direction: 1), at(26))
        XCTAssertEqual(chart.step(from: at(18), direction: -1), at(11))
        let singleton = Trace(id: "one", name: "one", points: [sample(0, 0)])
        XCTAssertNil(singleton.nearest(to: at(0.1)))
        let flat = ChartPresentation(traces: [singleton], unit: .rate)
        XCTAssertGreaterThan(flat.valueRange.upperBound, flat.valueRange.lowerBound)
        XCTAssertGreaterThan(flat.timeRange.upperBound, flat.timeRange.lowerBound)
    }

    func testFleetPercentagesPartialRatesRankingAndStablePalette() throws {
        let devices = (0..<8).map { DeviceSummary(deviceId: "lab-\($0)", hostname: "lab", status: $0 == 7 ? "offline" : "online") }
        let rows = devices.enumerated().map { index, device in
            var row = OverviewInstanceSeries(deviceId: device.deviceId, hostname: device.hostname)
            row.cpuUsagePercent = [sample(0, Double(index))]
            row.memoryUsedBytes = [sample(0, 50)]
            row.networkRxBytesPerSec = [sample(0, 1), sample(10, 2)]
            row.networkTxBytesPerSec = [sample(10, 3)]
            return row
        }
        var device = devices[0]
        XCTAssertTrue(FleetMetric.memory.readings(rows[0], summary: device).missingCapacity)
        device.memoryTotalBytes = 200
        XCTAssertEqual(FleetMetric.memory.samples(rows[0], summary: device).first?.value, 25)
        XCTAssertTrue(FleetMetric.memory.samples(rows[1], summary: device).isEmpty)
        let rates = FleetMetric.network.readings(rows[0], summary: device)
        XCTAssertTrue(rates.partial)
        XCTAssertEqual(rates.points.map(\.value), [1, 5])
        func comparison(_ rows: [OverviewInstanceSeries], manual: [DeviceKey] = []) -> FleetComparison {
            FleetComparison(rows: rows, fleet: FleetHealth(devices), group: nil, metric: .cpu, window: .hour,
                            sampling: nil, manual: manual, preferred: [])
        }
        let ranked = comparison(rows)
        XCTAssertEqual(ranked.selected, devices[1...6].reversed().map(\.key))
        XCTAssertEqual(ranked.total, 8)
        XCTAssertEqual(Set(ranked.chart.traces.compactMap(\.colorIndex)).count, 6)
        XCTAssertEqual(ranked.chart.traces.map(\.colorIndex), comparison(rows.reversed()).chart.traces.map(\.colorIndex))
        XCTAssertEqual(comparison(rows, manual: [device.key]).selected, [device.key])
    }
    func testOneSnapshotKeepsCoreAndVideoMemorySeparateAndSharesTimeRange() throws {
        let wire = #"""
        {
          "device":{"deviceId":"lab","hostname":"Sample","status":"online","os":"test"},
          "status":"online","window":"1h",
          "rangeStart":"2026-01-01T04:30:00Z","rangeEnd":"2026-01-01T05:30:00Z",
          "latest":{},
          "series":{
            "cpuUsagePercent":[
              {"timestamp":"2026-01-01T03:00:00Z","value":70},
              {"timestamp":"2026-01-01T05:00:00Z","value":0},
              {"timestamp":"2026-01-01T05:01:00Z","value":101}
            ],
            "swapUsagePercent":[{"timestamp":"2026-01-01T05:00:00Z","value":37}],
            "gpuUsagePercent":[{"timestamp":"2026-01-01T05:00:00Z","value":15}],
            "gpuMemoryUsagePercent":[{"timestamp":"2026-01-01T05:00:00Z","value":95}],
            "networkRxBytesPerSec":[
              {"timestamp":"2026-01-01T05:00:00Z","value":1},
              {"timestamp":"2026-01-01T05:01:00Z","value":2}
            ],
            "networkTxBytesPerSec":[{"timestamp":"2026-01-01T05:01:00Z","value":3}],
            "cpuTemperatureC":[{"timestamp":"2026-01-01T05:01:00Z","value":45}]
          }
        }
        """#
        let response = try HubJSON.decode(MetricsResponse.self, from: Data(wire.utf8))
        let snapshot = DashboardSnapshot(response: response, budget: 120)
        XCTAssertEqual(snapshot.cards.map(\.id), [.cpu, .memory, .disk, .network, .gpu, .temperature])
        XCTAssertTrue(snapshot.cards.allSatisfy { $0.data.timeRange == response.rangeStart...response.rangeEnd })
        let first = try Date.ISO8601FormatStyle().parse("2026-01-01T05:00:00Z")
        XCTAssertEqual(snapshot.cards.first?.data.timeline, [first])
        XCTAssertEqual(snapshot.cards.first?.reading(at: first).value, 0)
        XCTAssertNil(snapshot.cards.first { $0.id == .memory }?.reading(at: first).value)
        let gpu = try XCTUnwrap(snapshot.cards.first { $0.id == .gpu })
        XCTAssertEqual(gpu.data.traces.map { $0.nearest(to: first)?.value }, [15, 95])
        let network = try XCTUnwrap(snapshot.cards.first { $0.id == .network })
        XCTAssertTrue(network.reading(at: first).partial)
        XCTAssertEqual(network.reading(at: first).value, 1)
        XCTAssertFalse(network.reading(at: nil).partial)
        XCTAssertEqual(network.reading(at: nil).value, 5)
        XCTAssertNil(network.reading(at: first.addingTimeInterval(300)).value)
        XCTAssertEqual(snapshot.cards.last?.data.traces.first?.maximum, 45)
    }

    @MainActor
    func testWindowInteractionIsScopedAndEvictsOnlyLargeSnapshots() {
        let state = Investigation()
        let key = DeviceKey("é")
        let other = DeviceKey("e\u{301}")
        let dashboard = state.dashboard(for: key)
        dashboard.cursor = origin
        dashboard.sources[.cpu] = "one"
        let page = dashboard.page
        XCTAssertTrue(page === state.dashboard(for: key).page)
        XCTAssertNil(state.dashboard(for: other).cursor)
        let route = Destination.history(key, .cpu)
        state.selection(for: route).cursor = origin
        XCTAssertEqual(state.selection(for: route).cursor, origin)
        for id in ["A", "B", "C"] { _ = state.dashboard(for: DeviceKey(id)) }
        XCTAssertFalse(page === state.dashboard(for: key).page)
        XCTAssertEqual(state.dashboard(for: key).cursor, origin)
        dashboard.window = .day
        XCTAssertNil(dashboard.cursor)
        state.retainDevices([other])
        XCTAssertNil(state.history[route])
        XCTAssertNil(state.dashboard(for: key).sources[.cpu])
    }

    func testChartRetentionIgnoresOnlyRevision() {
        let session = UUID()
        func query(_ scope: UUID, device: String = "a", resource: Resource = .cpu,
                   window: HistoryWindow = .hour, metric: String = "Usage",
                   source: String = "all:", budget: Int = 120) -> ChartRequest {
            ChartRequest(session: scope, device: DeviceKey(device), revision: UUID(), window: window,
                         resource: resource, metric: metric, sources: [source], budget: budget)
        }
        let first = query(session)
        XCTAssertNotEqual(first, query(session))
        XCTAssertTrue(first.sameQuery(as: query(session)))
        for other in [query(UUID()), query(session, device: "b"), query(session, resource: .memory),
                      query(session, window: .day), query(session, metric: "Frequency"),
                      query(session, source: "core"), query(session, budget: 240)] {
            XCTAssertFalse(first.sameQuery(as: other))
        }
    }

    @MainActor
    func testPreparationReusesARevisionButRefreshesCorrectedBuckets() async {
        let cache = ChartPreparation<Int, Int>()
        await cache.load(1) { 0 }
        await cache.load(1) { 10 }
        XCTAssertEqual(cache.ready?.data, 0)
        await cache.load(2) { 10 }
        XCTAssertEqual(cache.ready?.data, 10)
    }
}
