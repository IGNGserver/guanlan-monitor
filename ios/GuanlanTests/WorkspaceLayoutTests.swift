import SwiftUI
import XCTest
@testable import DeviceStateConsole

final class WorkspaceLayoutTests: XCTestCase {
    func testPlaceholderUsesTheSamePlotAreaAsEmptyAndLoadedCharts() {
        XCTAssertEqual(LoadingPresentation.chartHeight(compact: true, accessibility: false), 168)
        XCTAssertEqual(LoadingPresentation.chartHeight(compact: false, accessibility: false), 224)
        for compact in [true, false] {
            XCTAssertEqual(LoadingPresentation.chartHeight(compact: compact, accessibility: true), 268)
        }
    }

    func testProgressDelayUsesTheInitialRequestClock() {
        let start = ContinuousClock.now
        let handoff = start.advanced(by: .milliseconds(199))
        XCTAssertEqual(LoadingPresentation.remaining(since: start, at: handoff), .milliseconds(1))
        XCTAssertEqual(LoadingPresentation.remaining(since: start, at: start.advanced(by: .milliseconds(200))), .zero)
        XCTAssertEqual(LoadingPresentation.remaining(since: start, at: start.advanced(by: .seconds(3))), .zero)
        XCTAssertEqual(LoadingPresentation.remaining(since: handoff, at: handoff), .milliseconds(200))
    }

    func testWindowBoundaries() {
        func layout(_ width: CGFloat, _ height: CGFloat = 840,
                    regular: Bool = true, large: Bool = false) -> WorkspaceLayout {
            WorkspaceLayout(width: width, height: height, regular: regular, accessibility: large)
        }
        XCTAssertEqual(layout(739), .compact)
        XCTAssertEqual(layout(740), .double)
        XCTAssertEqual(layout(1059), .double)
        XCTAssertEqual(layout(1060), .triple)
        XCTAssertEqual(layout(1200, 479), .compact)
        XCTAssertEqual(layout(1200, 480), .triple)
        XCTAssertEqual(layout(1024, regular: false), .compact)
        XCTAssertEqual(layout(834, large: true), .compact)
        XCTAssertEqual(layout(1366, large: true), .double)
        XCTAssertEqual(WorkspaceLayout.double.defaultColumns, .doubleColumn)
        XCTAssertEqual(WorkspaceLayout.triple.defaultColumns, .all)
    }

    func testPanelsUseTheirOwnWidthAndAccessibility() {
        XCTAssertFalse(WorkspaceLayout.calendarGrid(width: 389, type: .medium))
        XCTAssertTrue(WorkspaceLayout.calendarGrid(width: 390, type: .xLarge))
        XCTAssertFalse(WorkspaceLayout.calendarGrid(width: 600, type: .accessibility1))
        XCTAssertEqual(WorkspaceLayout.summaryColumns(width: 680, accessibility: false), 1)
        XCTAssertEqual(WorkspaceLayout.summaryColumns(width: 681, accessibility: false), 2)
        XCTAssertEqual(WorkspaceLayout.summaryColumns(width: 900, accessibility: true), 1)
        XCTAssertFalse(WorkspaceLayout.trafficSplit(width: 800, accessibility: false))
        XCTAssertTrue(WorkspaceLayout.trafficSplit(width: 801, accessibility: false))
        XCTAssertLessThan(WorkspaceLayout.calendarWidth(801, split: true), 440)
        XCTAssertFalse(WorkspaceLayout.processTable(width: 619, accessibility: false))
        XCTAssertTrue(WorkspaceLayout.processTable(width: 620, accessibility: false))
        XCTAssertFalse(WorkspaceLayout.processTable(width: 740, accessibility: true))
        XCTAssertEqual(WorkspaceLayout.tiles(width: 651, accessibility: false), 1)
        XCTAssertEqual(WorkspaceLayout.tiles(width: 652, accessibility: false), 2)
        XCTAssertEqual(WorkspaceLayout.tiles(width: 900, accessibility: true), 1)
    }
}
