import SwiftUI

struct DeviceView: View {
    let key: DeviceKey
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.visibleStack) private var visibleStack
    @Environment(\.scenePhase) private var phase
    private var dashboard: DashboardState { router.investigation.dashboard(for: key) }
    private var page: ReadPage<MetricsResponse> { dashboard.page }
    @Environment(\.dynamicTypeSize) private var type
    @State private var paneWidth: CGFloat = 0

    private var columns: Int {
        WorkspaceLayout.summaryColumns(width: paneWidth, accessibility: type.isAccessibilitySize)
    }

    private var active: Bool {
        phase == .active && visibleStack && !router.showingSettings && router.currentDestination == .device(key)
    }

    var body: some View {
        ScrollViewReader { proxy in
            detail(proxy)
        }
    }

    private func detail(_ proxy: ScrollViewProxy) -> some View {
        List {
            if let device = monitor.fleet[key] {
                Section {
                    DeviceCard(device: device, showReading: false, pinned: monitor.preferences.isPinned(key))
                        .accessibilityIdentifier("device.summary")
                    if let date = device.lastSeenAt {
                        ReadingRow(device.state == .offline ? tr("Hub record updated") : tr("Last report"),
                                   date.formatted(date: .abbreviated, time: .standard))
                    }
                    if let issue = monitor.attention.byDevice[key]?.leading {
                        Label(issue.label, systemImage: issue.symbol)
                    }
                }
                Picker("Device", selection: Binding(
                    get: { router.investigation.panels[key] ?? .overview },
                    set: { panel in
                        if panel == .live { router.push(.live(key)) }
                        else { router.investigation.panels[key] = panel }
                    }
                )) {
                    Text("Overview").tag(DevicePanel.overview)
                    Text("Hardware").tag(DevicePanel.hardware)
                    Text("Live").tag(DevicePanel.live)
                }
                .designChoicePicker(accessibilitySize: type.isAccessibilitySize)
                .accessibilityIdentifier("device.panel")
                if router.investigation.panels[key] == .hardware {
                    ReadStatus(failure: page.failure, waiting: page.value == nil) { dashboard.retry += 1 }
                    if let report = page.value, DeviceKey(report.device.deviceId) == key {
                        host(report)
                        ForEach([Resource.cpu, .gpu, .memory, .disk, .storage, .network, .temperature, .fan, .system], id: \.self) { resource in
                            HardwareDetails(response: report, resource: resource)
                        }
                    }
                } else {
                    NavigationLink(value: Destination.traffic(key)) {
                        Label(tr("Traffic calendar"), systemImage: "calendar")
                    }
                    .accessibilityIdentifier("device.traffic")
                    HStack {
                        liveLink(.processes, title: tr("Processes"), symbol: "list.bullet.rectangle")
                        Divider()
                        liveLink(.docker, title: "Docker", symbol: "shippingbox")
                    }
                    .buttonStyle(.borderless)
                    DeviceDashboardContent(key: key, state: dashboard, paneWidth: paneWidth, proxy: proxy)
                    historyLinks(device)
                }
            } else {
                ContentUnavailableView(tr("Device unavailable"), systemImage: "desktopcomputer.trianglebadge.exclamationmark")
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { paneWidth = $0 }
        .readablePanel(DesignMetrics.wideMaxWidth)
        .navigationTitle(monitor.fleet[key]?.displayName ?? tr("Device"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                let pinned = monitor.preferences.isPinned(key)
                Button {
                    monitor.edit { $0.togglePin(key) }
                } label: {
                    Label(pinned ? tr("Unpin") : tr("Pin"), systemImage: pinned ? "pin.slash" : "pin")
                }
                .disabled(monitor.fleet[key] == nil)
                .accessibilityIdentifier("device.pin")
                .designHaptic(.lightImpact, trigger: pinned)
            }
        }
        .refreshable {
            await monitor.refresh()
            dashboard.retry += 1
        }
        .readMetrics(page, monitor: monitor, device: key, window: dashboard.window,
                     active: active && monitor.fleet[key] != nil, retry: dashboard.retry)
    }

    private func liveLink(_ topic: LiveTopic, title: String, symbol: String) -> some View {
        Button {
            var settings = router.investigation.live[key] ?? LivePreferences()
            if settings.topic != topic {
                settings.cursor = nil
                settings.interval = 2
            }
            settings.topic = topic
            router.investigation.live[key] = settings
            router.push(.live(key))
        } label: {
            Label(title, systemImage: symbol)
                .frame(maxWidth: .infinity, minHeight: 44)
        }
        .accessibilityIdentifier("device.live." + topic.rawValue)
    }

    private func historyLinks(_ device: DeviceSummary) -> some View {
        Section {
            if columns == 2 {
                let resources = Array(Resource.allCases)
                Grid(horizontalSpacing: 12, verticalSpacing: 12) {
                    ForEach(Array(stride(from: 0, to: resources.count, by: 2)), id: \.self) { index in
                        GridRow {
                            historyLink(resources[index], device: device)
                            if index + 1 < resources.count {
                                historyLink(resources[index + 1], device: device)
                            }
                        }
                    }
                }
                .buttonStyle(.borderless)
            } else {
                ForEach(Resource.allCases, id: \.self) { resource in
                    historyLink(resource, device: device)
                }
            }
        } header: { Text(tr("Reported history")) }
          footer: {
            if !device.hasRecentReport(at: .now) {
                Text(tr("Readings reflect the last report and may be out of date."))
            }
        }
    }

    private func historyLink(_ resource: Resource, device: DeviceSummary) -> some View {
        NavigationLink(value: Destination.history(key, resource)) {
            LabeledContent {
                if device.state == .online, let reading = device.percentage(resource) {
                    Text(ReadingUnit.percent.format(reading)).monospacedDigit()
                }
            } label: { Label(resource.title, systemImage: resource.symbol) }
            .frame(maxWidth: .infinity, minHeight: 44)
            .padding(.horizontal, columns == 2 ? 12 : 0)
            .background(columns == 2 ? BrandColors.group : Color.clear,
                        in: RoundedRectangle(cornerRadius: DesignMetrics.insetRadius))
        }
        .accessibilityIdentifier("history." + resource.rawValue)
    }

    @ViewBuilder private func host(_ report: MetricsResponse) -> some View {
        let latest = report.latest
        Section(tr("Host")) {
            ReadingRow(tr("Platform"), [report.device.platform ?? report.device.os, report.device.arch]
                .compactMap { $0 }.joined(separator: " · "))
            if let cpu = report.device.cpuModel { ReadingRow("CPU", cpu) }
            if let version = report.device.agentVersion { ReadingRow(tr("Agent"), version) }
            if let uptime = latest.system?.uptimeSeconds, uptime.isFinite, uptime >= 0, uptime < 1e12 {
                ReadingRow(tr("Uptime"), Duration.seconds(uptime).formatted(.units(allowed: [.days, .hours, .minutes])))
            }
            if let machine = report.provenance?.machine, machine.virtualMachine {
                Label(tr("Virtual machine"), systemImage: "rectangle.on.rectangle")
            }
            ReadingRow(tr("Device identifier"), report.device.deviceId)
        }
        if latest.power != nil || latest.battery != nil || latest.thermal != nil {
            Section(tr("Power and thermals")) {
                if let power = latest.power {
                    if let watts = power.systemWatts {
                        ReadingRow(tr("Power"), watts.formatted(.number.precision(.fractionLength(0...2))) + " W")
                    }
                    ReadingRow(power.source, power.observedAt.formatted(date: .abbreviated, time: .standard))
                }
                if let battery = latest.battery {
                    if let charge = battery.chargePercent { ReadingRow(tr("Battery"), ReadingUnit.percent.format(charge)) }
                    if let health = battery.healthPercent { ReadingRow(tr("Battery health"), ReadingUnit.percent.format(health)) }
                    ReadingRow(battery.source, battery.observedAt.formatted(date: .abbreviated, time: .standard))
                }
                if let thermal = latest.thermal {
                    ReadingRow(tr("Thermal pressure"), thermal.pressureLevel)
                    ReadingRow(thermal.source, thermal.observedAt.formatted(date: .abbreviated, time: .standard))
                }
            }
        }
        if !latest.sensorBackends.isEmpty {
            Section(tr("Collectors")) {
                ForEach(latest.sensorBackends) { backend in
                    Label(backend.label, systemImage: backend.ok ? "checkmark.circle" : "exclamationmark.triangle")
                    if let detail = backend.detail { Text(detail).font(.footnote) }
                }
            }
        }
    }
}

struct HardwareDetails: View {
    let response: MetricsResponse
    let resource: Resource
    private var latest: MetricsLatest { response.latest }

    var body: some View {
        switch resource {
        case .cpu:
            ForEach(latest.cpuPackages) { cpu in
                Section(cpu.name) {
                    if let model = cpu.model { Text(model) }
                    if let cores = cpu.coreCount { ReadingRow(tr("Cores"), cores.formatted()) }
                    if let count = cpu.logicalCount { ReadingRow(tr("Logical CPUs"), count.formatted()) }
                    reading("Usage", cpu.usagePercent, .percent, "cpuUsage", cpu.id)
                    reading("Frequency", cpu.frequencyMHz, .megahertz, "cpuFrequency", cpu.id)
                    reading("Temperature", cpu.temperatureC, .celsius, "cpuTemperature", cpu.id)
                }
            }
        case .disk: disks
        case .memory:
            Section(tr("Last report")) {
                reading("Capacity", latest.memoryTotalBytes, .bytes, "memoryUsage")
                reading("Used", latest.memoryUsedBytes, .bytes, "memoryUsage")
                reading("Available", latest.memoryAvailableBytes, .bytes, "memoryAvailable")
                reading("Swap used", latest.swapUsedBytes, .bytes, "swapUsage")
                reading("Swap capacity", latest.swapTotalBytes, .bytes, "swapUsage")
                if let type = latest.memoryType { ReadingRow(tr("Type"), type) }
                if let pressure = latest.memoryPressureLevel { ReadingRow(tr("Memory pressure"), pressure) }
            }
        case .network:
            ForEach(latest.networkInterfaces) { nic in
                Section(nic.name) {
                    if let model = nic.model { Text(model) }
                    reading("Received", nic.rxBytesPerSec, .rate, "networkRxRate", nic.id)
                    reading("Sent", nic.txBytesPerSec, .rate, "networkTxRate", nic.id)
                    reading("Total received", nic.totalRxBytes, .bytes, "networkRxRate", nic.id)
                    reading("Total sent", nic.totalTxBytes, .bytes, "networkTxRate", nic.id)
                    if let type = nic.connectionType { ReadingRow(tr("Type"), type) }
                    if let link = nic.linkSpeedMbps { ReadingRow(tr("Link speed"), link.formatted() + " Mbps") }
                }
            }
        case .storage:
            ForEach(latest.storagePools) { pool in
                Section(pool.name) {
                    ReadingRow(tr("Type"), pool.kind)
                    reading("Used", pool.usedBytes, .bytes, "storagePools", pool.id)
                    reading("Capacity", pool.totalBytes, .bytes, "storagePools", pool.id)
                    reading("Available", pool.availableBytes, .bytes, "storagePools", pool.id)
                    if let meta = pool.metadataPercent { reading("Metadata", meta, .percent, "storagePools", pool.id) }
                    if let active = pool.active { ReadingRow(tr("Status"), active ? tr("Active") : tr("Inactive")) }
                    if let health = pool.health { ReadingRow(tr("Health"), health) }
                }
            }
        case .gpu:
            ForEach(latest.gpus) { gpu in
                Section(gpu.name) {
                    reading("GPU", gpu.utilizationPercent, .percent, "gpuUsage", gpu.id)
                    if let hz = gpu.frequencyMHz { reading("Frequency", hz, .megahertz, "gpuFrequency", gpu.id) }
                    if let source = gpu.temperatureSource { ReadingRow(tr("Source"), source) }
                    if let kind = gpu.memoryKind { ReadingRow(tr("Type"), kind) }
                    reading("Video memory used", gpu.memoryUsedBytes, .bytes, "gpuMemory", gpu.id)
                    reading("Capacity", gpu.memoryTotalBytes, .bytes, "gpuMemory", gpu.id)
                    reading("Temperature", gpu.temperatureC, .celsius, "gpuTemperature", gpu.id)
                    if let version = gpu.driverVersion { ReadingRow(tr("Driver"), version) }
                }
            }
        case .temperature:
            ForEach(latest.temperatureSensors) { sensor in
                Section(sensor.displayName ?? sensor.rawName) {
                    ReadingRow(tr("Source"), sensor.source)
                    ReadingRow(tr("Status"), sensor.status + " · " + sensor.confidence)
                    if sensor.status == "valid" {
                        reading("Temperature", sensor.currentC, .celsius, "temperatureSources", sensor.id)
                    }
                    if let date = sensor.observedAt {
                        ReadingRow(tr("Observed"), date.formatted(date: .abbreviated, time: .standard))
                    }
                }
            }
        case .fan:
            ForEach(latest.fans) { fan in
                Section(fan.label) {
                    if fan.rpmStatus == "disabled" { Text(tr("Collection disabled")) }
                    else { reading("Speed", fan.rpm, .rpm, "fanRpm", fan.id) }
                    if let target = fan.targetTemperatureC { ReadingRow(tr("Target temperature"), ReadingUnit.celsius.format(target)) }
                    if let mode = fan.controlMode { ReadingRow(tr("Control"), mode) }
                    if let note = fan.note, !note.isEmpty { Text(note) }
                }
            }
        case .system:
            Section(tr("Last report")) {
                reading("Processes", latest.system?.processCount.map(Double.init), .count, "systemOverview")
                reading("Threads", latest.system?.threadCount.map(Double.init), .count, "systemOverview")
                reading("Handles", latest.system?.handleCount.map(Double.init), .count, "systemOverview")
            }
        }
    }

    private var disks: some View {
        ForEach(latest.disks) { disk in
            Section(disk.name) {
                ReadingRow(tr("Mount point"), disk.mountPoint)
                if let model = disk.model { Text(model) }
                reading("Capacity", disk.totalBytes, .bytes, "diskUsage", disk.id)
                reading("Used", disk.usedBytes, .bytes, "diskUsage", disk.id)
                if let temperature = disk.temperatureC { reading("Temperature", temperature, .celsius, "diskTemperature", disk.id) }
                if let health = disk.healthPercent { ReadingRow(tr("Health"), ReadingUnit.percent.format(health)) }
                if let health = disk.healthStatus { ReadingRow(tr("Health"), health) }
                if let reason = disk.healthReason { Text(reason).font(.footnote) }
                if !disk.smartAttributes.isEmpty {
                    DisclosureGroup("SMART") {
                        ForEach(disk.smartAttributes) { attribute in
                            ReadingRow(attribute.name, attribute.value.formatted() + " / " + attribute.threshold.formatted())
                        }
                    }
                }
            }
        }
    }

    private func reading(_ label: String, _ value: Double?, _ unit: ReadingUnit,
                         _ metric: String, _ instance: String? = nil) -> some View {
        let quality = response.condition(metric, instance: instance, block: resource)
        let detail: String
        switch quality {
        case .unavailable, .disabled, .notApplicable: detail = quality.title
        case .direct: detail = unit.format(value)
        case .derived, .stale: detail = unit.format(value) + " · " + quality.title
        }
        return ReadingRow(tr(label), detail)
    }
}
