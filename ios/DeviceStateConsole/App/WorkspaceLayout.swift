import SwiftUI

/// Window breakpoints decide navigation. Content breakpoints use the measured pane.
enum WorkspaceLayout: Equatable {
    case compact, double, triple

    init(width: CGFloat, height: CGFloat, regular: Bool, accessibility: Bool) {
        if !regular || width < 740 || height < 480 || (accessibility && width < 900) {
            self = .compact
        } else if width < 1060 || accessibility {
            self = .double
        } else {
            self = .triple
        }
    }

    var split: Bool { self != .compact }
    var defaultColumns: NavigationSplitViewVisibility { self == .triple ? .all : .doubleColumn }

    static func tiles(width: CGFloat, accessibility: Bool) -> Int {
        width >= 652 && !accessibility ? 2 : 1
    }

    static func summaryColumns(width: CGFloat, accessibility: Bool) -> Int {
        width > 680 && !accessibility ? 2 : 1
    }

    static func trafficSplit(width: CGFloat, accessibility: Bool) -> Bool {
        width > 800 && !accessibility
    }

    static func calendarWidth(_ width: CGFloat, split: Bool) -> CGFloat {
        split ? width * 0.54 - 1 : width
    }

    static func calendarGrid(width: CGFloat, type: DynamicTypeSize) -> Bool {
        width >= 390 && type <= .xLarge
    }

    static func processTable(width: CGFloat, accessibility: Bool) -> Bool {
        width >= 620 && !accessibility
    }
}

extension View {
    func readablePanel(_ maximum: CGFloat) -> some View {
        frame(maxWidth: maximum)
            .frame(maxWidth: .infinity)
            .background(BrandColors.canvas)
    }
}
