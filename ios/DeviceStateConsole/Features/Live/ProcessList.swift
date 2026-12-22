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
}

struct ProcessList: View {
    @Binding var table: ProcessTableState
    let processes: LiveProcesses
    let wide: Bool
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        let ordered = processes.items.sorted(using: table.sort)
        Section {
            if wide && !textSize.isAccessibilitySize {
                Table(ordered, selection: $table.selection, sortOrder: $table.sort) {
                    TableColumn(tr("Name"), value: \.name)
                    TableColumn("PID", value: \.pid) { Text($0.pid.formatted()) }.width(68)
                    TableColumn("CPU", value: \.cpuOrder) { Text(ReadingUnit.percent.format($0.cpuPercent)) }
                    TableColumn("RSS", value: \.memoryOrder) { Text(ReadingUnit.bytes.format($0.memoryBytes)) }
                }
                .frame(minHeight: 320)
                if let item = ordered.first(where: { $0.id == table.selection }) { details(item) }
            } else {
                ForEach(ordered) { item in
                    DisclosureGroup {
                        details(item)
                    } label: {
                        ReadingRow(item.name, ReadingUnit.percent.format(item.cpuPercent))
                    }
                }
            }
        } header: {
            resultCount(tr("Processes"), processes.items.count, processes.totalCount, processes.truncated)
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
            ForEach(docker.items) { item in
                DisclosureGroup {
                    ReadingRow(tr("Image"), item.image)
                    if let project = item.project { ReadingRow(tr("Project"), project) }
                    ReadingRow(tr("Status"), item.status)
                    ReadingRow("CPU", ReadingUnit.percent.format(item.cpuPercent))
                    ReadingRow(tr("Memory used"), ReadingUnit.bytes.format(item.memoryBytes))
                    ReadingRow(tr("Memory limit"), ReadingUnit.bytes.format(item.memoryLimitBytes))
                    ReadingRow(tr("Received"), ReadingUnit.rate.format(rates[item.id]?.rx))
                    ReadingRow(tr("Sent"), ReadingUnit.rate.format(rates[item.id]?.tx))
                    ReadingRow(tr("Disk read"), ReadingUnit.rate.format(rates[item.id]?.read))
                    ReadingRow(tr("Disk write"), ReadingUnit.rate.format(rates[item.id]?.write))
                } label: {
                    ReadingRow(item.name, item.state)
                }
            }
        } header: {
            resultCount("Docker", docker.items.count, docker.totalCount, docker.truncated)
        } footer: { Text(tr("Rates require two consecutive readings from the same engine.")) }
    }
}

private func resultCount(_ name: String, _ count: Int, _ total: Int, _ truncated: Bool) -> Text {
    Text("\(name) · \(count) / \(total)" + (truncated ? " · " + tr("Partial list") : ""))
}
