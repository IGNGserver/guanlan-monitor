import SwiftUI

// TableColumn needs a nonoptional Comparable sort key. Missing readings
// sort below zero and keep their unavailable label in the displayed cells.
private extension LiveProcess {
    var cpuOrder: Double { cpuPercent ?? -.infinity }
    var memoryOrder: Double { memoryBytes ?? -.infinity }
}

struct ProcessTableState {
    var sort = [KeyPathComparator(\LiveProcess.cpuOrder, order: .reverse)]
    var selection: String?
    var search = ""

    func matches(_ item: LiveProcess) -> Bool {
        let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return term.isEmpty || item.name.localizedStandardContains(term) ||
            String(item.pid).contains(term) || item.status?.localizedStandardContains(term) == true
    }
}

struct ProcessList: View {
    @Binding var table: ProcessTableState
    let processes: LiveProcesses
    let wide: Bool
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        let ordered = processes.items.filter(table.matches).sorted(using: table.sort)
        Section {
            HStack {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Process name or PID", text: $table.search)
                    .textFieldStyle(.plain)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("live.process.search")
                if !table.search.isEmpty {
                    Button { table.search = "" } label: {
                        Label("Clear", systemImage: "xmark.circle.fill").labelStyle(.iconOnly)
                            .frame(minWidth: 44, minHeight: 44)
                    }.buttonStyle(.borderless)
                }
            }
            if processes.items.isEmpty {
                ContentUnavailableView("No processes", systemImage: "list.bullet.rectangle")
                    .accessibilityIdentifier("live.process.empty")
            } else if ordered.isEmpty {
                ContentUnavailableView("No matching processes", systemImage: "list.bullet.rectangle")
            } else if wide && !textSize.isAccessibilitySize {
                Table(ordered, selection: $table.selection, sortOrder: $table.sort) {
                    TableColumn(tr("Name"), value: \.name)
                    TableColumn("PID", value: \.pid) { Text($0.pid.formatted()) }.width(68)
                    TableColumn("CPU", value: \.cpuOrder) { Text(ReadingUnit.percent.format($0.cpuPercent)) }
                    TableColumn("RSS", value: \.memoryOrder) { Text(ReadingUnit.bytes.format($0.memoryBytes)) }
                }
                .frame(minHeight: 320)
                if let item = ordered.first(where: { $0.id == table.selection }) { details(item) }
            } else {
                Menu {
                    Button("CPU") { table.sort = [KeyPathComparator(\LiveProcess.cpuOrder, order: .reverse)] }
                    Button("RSS") { table.sort = [KeyPathComparator(\LiveProcess.memoryOrder, order: .reverse)] }
                    Button("PID") { table.sort = [KeyPathComparator(\LiveProcess.pid)] }
                    Button(tr("Name")) { table.sort = [KeyPathComparator(\LiveProcess.name)] }
                } label: { Label("Sort By", systemImage: "arrow.up.arrow.down") }
                ForEach(ordered) { item in
                    DisclosureGroup {
                        details(item)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            ReadingRow(item.name, ReadingUnit.percent.format(item.cpuPercent))
                            Text("PID \(item.pid) · RSS " + ReadingUnit.bytes.format(item.memoryBytes))
                                .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        } header: {
            resultCount(tr("Processes"), ordered.count, processes.totalCount, processes.truncated)
        } footer: { Text(tr("CPU is a percentage of the entire host. RSS is resident memory.")) }
    }

    @ViewBuilder private func details(_ item: LiveProcess) -> some View {
        ReadingRow("PID", item.pid.formatted())
        if let status = item.status { ReadingRow(tr("Status"), status) }
        if let start = item.startedAt { ReadingRow(tr("Started"), start.formatted(date: .abbreviated, time: .standard)) }
        ReadingRow("RSS", ReadingUnit.bytes.format(item.memoryBytes))
        ReadingRow("GPU", ReadingUnit.percent.format(item.gpuPercent))
        ReadingRow(tr("Disk read"), ReadingUnit.rate.format(item.diskReadBytesPerSec))
        ReadingRow(tr("Disk write"), ReadingUnit.rate.format(item.diskWriteBytesPerSec))
    }
}

struct ContainerList: View {
    let docker: LiveDocker
    let rates: [String: ContainerRates]

    var body: some View {
        Section {
            if let read = docker.statsRead, let total = docker.statsCandidates, read < total {
                ReadingRow(tr("Containers sampled"), "\(read) / \(total)")
            }
            if docker.items.isEmpty {
                ContentUnavailableView("No containers", systemImage: "shippingbox")
            } else if docker.items.contains(where: { rates[$0.id] == nil }) {
                Label(tr("Waiting for the next sample"), systemImage: "clock")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(docker.items) { item in
                DisclosureGroup {
                    ReadingRow(tr("Image"), item.image)
                    if let project = item.project { ReadingRow(tr("Project"), project) }
                    ReadingRow(tr("Status"), item.status)
                    ReadingRow("CPU", ReadingUnit.percent.format(item.cpuPercent))
                    ReadingRow(tr("Memory used"), ReadingUnit.bytes.format(item.memoryBytes))
                    ReadingRow(tr("Memory limit"), ReadingUnit.bytes.format(item.memoryLimitBytes))
                    ReadingRow(tr("Received"), rates[item.id]?.rx.map { ReadingUnit.rate.format($0) } ?? "—")
                    ReadingRow(tr("Sent"), rates[item.id]?.tx.map { ReadingUnit.rate.format($0) } ?? "—")
                    ReadingRow(tr("Disk read"), rates[item.id]?.read.map { ReadingUnit.rate.format($0) } ?? "—")
                    ReadingRow(tr("Disk write"), rates[item.id]?.write.map { ReadingUnit.rate.format($0) } ?? "—")
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        ReadingRow(item.name, item.state)
                        Text("CPU " + ReadingUnit.percent.format(item.cpuPercent) + " · " +
                             ReadingUnit.bytes.format(item.memoryBytes))
                            .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    }
                }
            }
        } header: {
            resultCount(tr("Containers"), docker.items.count, docker.totalCount, docker.truncated)
        } footer: { Text(tr("Rates require two consecutive readings from the same engine.")) }
    }
}

private func resultCount(_ name: String, _ count: Int, _ total: Int, _ truncated: Bool) -> Text {
    Text("\(name) · \(count) / \(total)" + (truncated ? " · " + tr("Partial list") : ""))
}
