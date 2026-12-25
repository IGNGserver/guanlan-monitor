import SwiftUI

/// A snapshot reader only. Workspace owns the one overview query for this window.
struct DeviceCard: View {
    let device: DeviceSummary
    let pinned: Bool
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.displayConfirmed) private var verified

    private var trends: Bool { router.trendCards }
    var body: some View {
        VStack(alignment: .leading, spacing: trends ? 12 : 5) {
            FleetDeviceLabel(device: device, pinned: pinned)
            if device.state == .online {
                if let issue = monitor.attention.byDevice[device.key]?.leading {
                    Label(issue.label, systemImage: issue.symbol)
                        .foregroundStyle(issue.severity == .critical ? BrandColors.critical : BrandColors.warning)
                }
                if !verified || !device.hasRecentReport(at: .now) {
                    Text("Last known readings").font(.caption).foregroundStyle(.secondary)
                }
                readings
                if let percent = device.gpuMemoryUsagePercent, (0...100).contains(percent),
                   !device.unavailableMetrics.contains("gpuMemory") {
                    ReadingRow(tr("Video memory used"), ReadingUnit.percent.format(percent)).font(.caption)
                }
                if trends { trend }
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

    @ViewBuilder private var readings: some View {
        let resources = router.resource.map { [$0] } ?? [.cpu, .memory, .disk, .gpu]
        let available = resources.filter { device.percentage($0) != nil }
        if available.isEmpty {
            Text("No usable readings").font(.caption)
        } else {
            let minimum: CGFloat = type.isAccessibilitySize ? 150 : 70
            LazyVGrid(columns: [GridItem(.adaptive(minimum: minimum), alignment: .leading)], spacing: 8) {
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
        let page = state.overview
        let matching = page.matches(state.overviewKey, scope: monitor.session?.id)
        if matching, let snapshot = page.value, snapshot.window == state.overviewWindow.rawValue,
           let row = snapshot.instances.first(where: { DeviceKey($0.deviceId) == device.key }) {
            let metric = state.fleetMetric
            let trace = Trace(id: "trend", name: metric.rawValue, points: metric.samples(row, summary: device),
                              budget: 60, bucket: state.overviewWindow.bucketSeconds,
                              sampling: metric.resource == .network ? nil : snapshot.sampling)
            trendHeader
            if !trace.runs.isEmpty {
                MetricSparkline(trace: trace, colorIndex: 0)
                    .frame(height: 52)
                    .accessibilityLabel(tr(metric.rawValue))
            } else { noSamples }
        } else if matching, page.loading {
            trendHeader
            Color.clear.frame(height: 52).accessibilityHidden(true)
        } else if matching, page.value != nil { noSamples }
    }

    private var trendHeader: some View {
        HStack {
            Text(tr(router.investigation.fleetMetric.rawValue))
            Spacer()
            Text(router.investigation.overviewWindow.rawValue)
        }.font(.caption).foregroundStyle(.secondary)
    }

    private var noSamples: some View {
        Text(tr("No observations in this range")).font(.caption).foregroundStyle(.secondary)
            .frame(minHeight: 52)
    }
}

struct FleetDeviceLabel: View {
    let device: DeviceSummary
    let pinned: Bool
    var checked: Date?
    @Environment(Monitor.self) private var monitor

    @Environment(\.fleetTime) private var now

    var body: some View {
        let time = checked.map { String(localized: "Checked \(RecordTime($0, now: now).short(now: now))") }
            ?? device.recordLabel(now: now)
        let fullTime = checked.map { String(localized: "Checked \(RecordTime.absolute($0, now: now))") }
            ?? device.recordLabel(now: now, absolute: true)
        let name = monitor.fleet.name(of: device)
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Image(systemName: device.state.symbol)
                .foregroundStyle(device.state.color)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(name).font(.headline).foregroundStyle(.primary)
                    if pinned { Image(systemName: "pin.fill").accessibilityLabel("Pinned") }
                }
                ViewThatFits(in: .horizontal) {
                    Text(detail(time)).fixedSize(horizontal: true, vertical: false)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(device.state.label + " · " + time)
                        if let system = device.systemName { Text(system) }
                    }
                }
                .foregroundStyle(.secondary)
                .font(.subheadline)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(detail(fullTime))
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func detail(_ time: String) -> String {
        [device.state.label, time, device.systemName].compactMap { $0 }.joined(separator: " · ")
    }
}

/// The unselected detail column can use more space than the master list.
struct FleetDashboard: View {
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.displayConfirmed) private var verified
    var body: some View {
        let fleet = monitor.fleet
        VStack(spacing: 12) {
            ViewThatFits(in: .horizontal) {
                if !type.isAccessibilitySize {
                    HStack(spacing: 12) {
                        tile(.online, count: fleet.online)
                        tile(.offline, count: fleet.offline)
                    }
                    .frame(minWidth: 652)
                }
                VStack(spacing: 12) {
                    tile(.online, count: fleet.online)
                    tile(.offline, count: fleet.offline)
                }
            }
            if fleet.unknown > 0 { tile(.unknown, count: fleet.unknown) }
        }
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
                    .foregroundStyle(status.color)
                Text(count.formatted()).font(.title.bold()).monospacedDigit()
                if !verified { Text("Last confirmed").font(.caption) }
            }
            .foregroundStyle(.primary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16)
            .background(BrandColors.group, in: RoundedRectangle(cornerRadius: DesignMetrics.cardRadius))
        }
    }
}

extension WidgetStatus {
    var color: Color {
        switch self {
        case .online: BrandColors.online
        case .offline: BrandColors.offline
        case .unknown: .secondary
        }
    }
}
