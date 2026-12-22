import Charts
import SwiftUI

/// A snapshot reader only. Workspace owns the one overview query for this window.
struct DeviceCard: View {
    let device: DeviceSummary
    let showReading: Bool
    let pinned: Bool
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.dynamicTypeSize) private var type

    private var trends: Bool { showReading && router.trendCards }
    private var statusColor: Color {
        switch device.state {
        case .online: BrandColors.online
        case .offline: BrandColors.offline
        case .unknown: .secondary
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: trends ? 12 : 5) {
            HStack {
                Text(monitor.fleet.name(of: device)).font(.headline)
                if pinned { Image(systemName: "pin.fill").accessibilityLabel("Pinned") }
            }
            ViewThatFits(in: .horizontal) {
                HStack { statusAndTime }
                VStack(alignment: .leading, spacing: 3) { statusAndTime }
            }
            if showReading && device.state == .online {
                if let issue = monitor.fleet.concern(device.key)?.leading {
                    Label(issue.label, systemImage: issue.symbol)
                        .foregroundStyle(issue.severity == .critical ? BrandColors.critical : BrandColors.warning)
                }
                if !monitor.confirmed || !device.hasRecentReport(at: .now) {
                    Text("Last known readings").font(.caption).foregroundStyle(.secondary)
                }
                readings
                if trends, monitor.confirmed { trend }
            }
        }
        .foregroundStyle(.primary)
        .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
        .padding(trends ? 16 : 4)
        .background(trends ? BrandColors.group : Color.clear, in: shape)
        .overlay {
            if router.currentDestination?.deviceKey == device.key {
                shape.stroke(.tint, lineWidth: 2)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: trends ? DesignMetrics.cardRadius : DesignMetrics.insetRadius,
                         style: .continuous)
    }

    @ViewBuilder private var statusAndTime: some View {
        Label(device.state.label, systemImage: device.state.symbol)
            .foregroundStyle(statusColor).font(.subheadline)
        ReportAge(device: device)
    }

    @ViewBuilder private var readings: some View {
        let resources = router.resource.map { [$0] } ?? [.cpu, .memory, .disk]
        let available = resources.filter { device.percentage($0) != nil }
        if available.isEmpty {
            Text("No usable readings").font(.caption)
        } else {
            let layout = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) :
                AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
            layout {
                ForEach(available, id: \.self) { metric in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(metric.title).font(.caption).foregroundStyle(.secondary)
                        Text(ReadingUnit.percent.format(device.percentage(metric)))
                            .font(trends ? .headline : .subheadline).monospacedDigit()
                    }
                }
            }
        }
    }

    @ViewBuilder private var trend: some View {
        let state = router.investigation
        if let snapshot = state.overview.value, snapshot.window == state.overviewWindow.rawValue,
           let row = snapshot.instances.first(where: { DeviceKey($0.deviceId) == device.key }) {
            let metric = state.fleetMetric
            let trace = Trace(id: "trend", name: metric.rawValue, points: metric.samples(row), budget: 60)
            if !trace.runs.isEmpty {
                HStack {
                    Text(tr(metric.rawValue))
                    Spacer()
                    Text(state.overviewWindow.rawValue)
                }.font(.caption).foregroundStyle(.secondary)
                Chart {
                    ForEach(trace.runs) { run in
                        ForEach(run.points, id: \.timestamp) { point in
                            LineMark(x: .value(tr("Time"), point.timestamp),
                                     y: .value(metric.rawValue, point.value),
                                     series: .value("Run", run.id))
                        }
                    }
                }
                .chartXAxis(.hidden).chartYAxis(.hidden)
                .foregroundStyle(BrandColors.series(0))
                .frame(height: 52)
                .accessibilityLabel(tr(metric.rawValue))
            }
        }
    }
}

/// The unselected detail column can use more space than the master list.
struct FleetDashboard: View {
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.dynamicTypeSize) private var type
    @State private var width: CGFloat = 0

    var body: some View {
        let count = WorkspaceLayout.tiles(width: width, accessibility: type.isAccessibilitySize)
        let fleet = monitor.fleet
        Grid(horizontalSpacing: 12, verticalSpacing: 12) {
            if count == 2 {
                GridRow {
                    tile(.online, count: fleet.online)
                    tile(.offline, count: fleet.offline)
                }
            } else {
                GridRow { tile(.online, count: fleet.online) }
                GridRow { tile(.offline, count: fleet.offline) }
            }
            if fleet.unknown > 0 {
                GridRow { tile(.unknown, count: fleet.unknown).gridCellColumns(count) }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .buttonStyle(.borderless)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets())
    }

    private func tile(_ status: WidgetStatus, count: Int) -> some View {
        Button {
            router.resetFilters()
            router.status = status
            router.setDirectory(.all)
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                Label(status.label, systemImage: status.symbol)
                    .foregroundStyle(status == .online ? BrandColors.online : BrandColors.offline)
                Text(count.formatted()).font(.title.bold()).monospacedDigit()
                if !monitor.confirmed { Text("Last confirmed").font(.caption) }
            }
            .foregroundStyle(.primary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16)
            .background(BrandColors.group, in: RoundedRectangle(cornerRadius: DesignMetrics.cardRadius))
        }
    }
}
