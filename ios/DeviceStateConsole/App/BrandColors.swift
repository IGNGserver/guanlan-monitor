import SwiftUI

/// The host uses named variants independent of the inherited interaction tint.
/// WidgetKit remains responsible for accented widget rendering.
enum BrandColors {
    static let accent = Color("BrandAccent")
    static let actionFill = Color("ActionFill")
    static let actionLabel = Color("ActionLabel")
    static let canvas = Color("Canvas")
    static let focus = Color("FocusRing")
    static let raised = Color("Raised")
    static let sunken = Color("Sunken")
    static let group = Color("GroupSurface")
    static let hairline = Color("Hairline")
    static let online = Color("OnlineContent")
    static let offline = Color("OfflineContent")
    static let warning = Color("WarningContent")
    static let critical = Color("CriticalContent")
    static let crosshair = Color("ChartCrosshair")

    static func series(_ index: Int) -> Color {
        Color("Series" + String(index % 6))
    }
}
