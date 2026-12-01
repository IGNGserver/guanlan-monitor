package collector

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"device-state-console/agent/internal/macos"
	"github.com/shirou/gopsutil/v4/disk"
)

type metricQuality struct {
	State      string `json:"state"`
	Source     string `json:"source,omitempty"`
	Reason     string `json:"reason,omitempty"`
	ObservedAt string `json:"observedAt,omitempty"`
}

func collectDarwinHardwareSensors() hardwareSensorMetrics {
	result := hardwareSensorMetrics{gpus: []gpuDeviceStats{}, fans: []fanSensorStats{}, diskSensorMetadata: map[string]diskSensorMetadata{}}
	readings, err := macos.ReadHardware()
	if err != nil {
		result.sensorBackends = []sensorBackendStatus{{ID: "darwin-native", Label: "Darwin native bridge", Detail: err.Error()}}
		return result
	}
	result.sensorBackends = []sensorBackendStatus{
		{ID: "darwin-smc", Label: "AppleSMC (只读)", OK: readings.SMCError == "", Detail: readings.SMCError},
		{ID: "darwin-iokit", Label: "IOKit GPU", OK: readings.GPUError == "", Detail: readings.GPUError},
		{ID: "darwin-ioreport", Label: "IOReport CPU frequency", OK: false, Detail: "无明确频率标签或等待首个采样窗口"},
	}
	// Machine profile: a metric that is missing because the host has no such
	// hardware must not be reported with the generic "counter unreadable".
	result.machine = darwinMachineProfile(readings)
	result.cpuNominalFrequencyMHz = readings.CPUNominalMHz
	result.cpuFrequencyMHz = macos.Frequency(readings.CPUChannels)
	if result.cpuFrequencyMHz != nil {
		result.sensorBackends[2].OK = true
		result.sensorBackends[2].Detail = "活动驻留时间加权频率（非标称频率）"
	}
	if readings.FrequencyError != "" {
		result.sensorBackends[2].Detail = readings.FrequencyError
	}
	for _, entry := range readings.GPUs {
		gpu := gpuDeviceStats{ID: entry.ID, Name: entry.Name, MemoryKind: entry.MemoryKind, Integrated: entry.MemoryKind == "shared" || entry.MemoryKind == "unified", FrequencyMHz: entry.Frequency, TemperatureC: entry.Temperature, TemperatureSource: "IOKit", DriverVersion: entry.Driver}
		if entry.FanRPM != nil {
			value := int(*entry.FanRPM)
			gpu.FanRPM = &value
		}
		gpu.FanPercent = entry.FanPercent
		if entry.Usage != nil {
			gpu.UtilizationPercent = *entry.Usage
			gpu.utilizationObserved = true
		}
		if entry.MemoryUsed != nil {
			gpu.MemoryUsedBytes = *entry.MemoryUsed
			gpu.memoryObserved = true
		}
		if entry.MemoryTotal != nil {
			gpu.MemoryTotalBytes = *entry.MemoryTotal
			gpu.memoryObserved = true
		}
		result.gpus = append(result.gpus, gpu)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	var cpuZones []float64
	smcPower := map[string]float64{}
	for _, entry := range readings.SMC {
		value, decodeErr := macos.DecodeSMC(entry.Type, entry.Data)
		if decodeErr != nil {
			continue
		}
		if entry.Key[0] == 'P' {
			smcPower[entry.Key] = *value
			continue
		}
		if strings.HasPrefix(entry.Key, "T") {
			if *value <= 0 || *value >= 125 {
				continue
			}
			role, confidence := "unknown", "unmapped"
			// TCAD is a documented package key. CPU diode/proximity and Apple
			// thermal-zone keys are retained without pretending to be core IDs.
			if entry.Key == "TCAD" {
				role = "cpu_package"
				confidence = "direct"
				result.cpuTemperatureC = value
				result.cpuTemperatureSampledAt = now
			}
			if readings.AppleSilicon && (strings.HasPrefix(entry.Key, "Tp") || strings.HasPrefix(entry.Key, "Te") || strings.HasPrefix(entry.Key, "Tf0") || strings.HasPrefix(entry.Key, "Tf4")) {
				cpuZones = append(cpuZones, *value)
			}
			result.temperatureSensors = append(result.temperatureSensors, temperatureSensorReading{ID: "smc-" + entry.Key, Source: "AppleSMC", Backend: "darwin-smc", RawName: entry.Key, DisplayName: "SMC " + entry.Key, Role: role, Confidence: confidence, Status: "valid", CurrentC: value, ObservedAt: now, Note: "只读 SMC；未映射键不作逐核或封装温度"})
		}
		if len(entry.Key) == 4 && entry.Key[0] == 'F' && entry.Key[2:] == "Ac" && *value >= 0 && *value <= 30000 {
			result.fans = append(result.fans, fanSensorStats{ID: "smc-" + entry.Key[:2], Label: "SMC " + entry.Key[:2], Interface: "AppleSMC", RPM: int(*value), RPMStatus: "observed", ChannelState: "observed"})
		}
	}
	// Apple HID die sensors come before the SMC zone mean: their names are
	// stable across SoC generations, SMC zone keys are not.
	collectDarwinExtendedHardware(&result, readings, smcPower, now)
	if result.cpuTemperatureC == nil && len(cpuZones) > 0 {
		result.cpuTemperatureC = averagePointer(cpuZones)
		result.cpuTemperatureSource = "AppleSMC CPU thermal zones (derived mean)"
		result.cpuTemperatureSampledAt = now
	}
	for index := range result.fans {
		for _, entry := range readings.SMC {
			if "smc-"+entry.Key[:min(2, len(entry.Key))] != result.fans[index].ID || !strings.HasSuffix(entry.Key, "Md") {
				continue
			}
			value, err := macos.DecodeSMC(entry.Type, entry.Data)
			if err == nil && *value == 0 {
				result.fans[index].ControlMode = "automatic"
			} else if err == nil && *value == 1 {
				result.fans[index].ControlMode = "manual"
			}
		}
	}
	return result
}

var darwinDiskIdentifier = regexp.MustCompile(`^disk[0-9]+(s[0-9]+)*$`)
var regexpDarwinWholeDisk = regexp.MustCompile(`^disk[0-9]+`)

func darwinAggregateInterface(name string) bool {
	for _, prefix := range []string{"lo", "utun", "awdl", "llw", "gif", "stf", "bridge"} {
		if strings.HasPrefix(name, prefix) {
			return false
		}
	}
	return true
}

func darwinDiskCounterWindowReady(previous, current *ioSnapshot) bool {
	if previous == nil || current == nil || !current.at.After(previous.at) || len(previous.diskByKey) != len(current.diskByKey) {
		return false
	}
	for key, value := range current.diskByKey {
		before, ok := previous.diskByKey[key]
		if !ok || value.read < before.read || value.write < before.write {
			return false
		}
	}
	return true
}

func darwinNetworkCounterWindowReady(previous, current *ioSnapshot) bool {
	if previous == nil || current == nil || !current.at.After(previous.at) || len(previous.netByKey) != len(current.netByKey) {
		return false
	}
	for key, value := range current.netByKey {
		before, ok := previous.netByKey[key]
		if !ok || value.rx < before.rx || value.tx < before.tx {
			return false
		}
	}
	return true
}

func collectDarwinDisks(cached map[string]*float64) ([]diskDeviceStats, storageUsage, map[string]*float64, error) {
	containers, err := macos.ReadAPFS()
	if err != nil {
		return nil, storageUsage{}, cached, fmt.Errorf("APFS container inventory: %w", err)
	}
	mounts, mountErr := macos.ReadMounts()
	if mountErr != nil {
		return nil, storageUsage{}, cached, fmt.Errorf("mount table: %w", mountErr)
	}
	result := []diskDeviceStats{}
	aggregate := storageUsage{}
	for _, container := range containers {
		id, name, mount := macos.APFSIdentity(container, mounts)
		if mount == "" || container.CapacityCeiling == 0 {
			continue
		}
		physical := ""
		if len(container.PhysicalStores) == 1 {
			identifier := container.PhysicalStores[0].DeviceIdentifier
			if darwinDiskIdentifier.MatchString(identifier) {
				physical = "/dev/" + identifier
			}
		}
		// A physical store can be a partition. IO counters are whole disks;
		// never choose a single disk for a multi-store (Fusion) container.
		source := physical
		if physical != "" {
			source = "/dev/" + regexpDarwinWholeDisk.FindString(filepath.Base(physical))
		}
		used := container.CapacityCeiling - container.CapacityFree
		result = append(result, diskDeviceStats{ID: id, Name: name, MountPoint: mount, FileSystem: "apfs", SourceKey: source, PhysicalDevice: physical, TotalBytes: container.CapacityCeiling, UsedBytes: used})
		aggregate.TotalBytes += container.CapacityCeiling
		aggregate.UsedBytes += used
	}
	partitions, partitionErr := disk.Partitions(false)
	if partitionErr != nil {
		return nil, storageUsage{}, cached, partitionErr
	}
	seen := map[string]bool{}
	for _, partition := range partitions {
		if partition.Fstype == "apfs" || !strings.HasPrefix(partition.Device, "/dev/disk") || seen[partition.Device] || strings.HasPrefix(partition.Mountpoint, "/System/") {
			continue
		}
		usage, usageErr := diskUsageWithTimeout(partition.Mountpoint, diskUsageTimeout)
		if usageErr != nil || usage.Total == 0 {
			continue
		}
		seen[partition.Device] = true
		result = append(result, diskDeviceStats{ID: partition.Device, Name: partition.Device, MountPoint: partition.Mountpoint, FileSystem: partition.Fstype, SourceKey: partition.Device, PhysicalDevice: partition.Device, TotalBytes: usage.Total, UsedBytes: usage.Used})
		aggregate.TotalBytes += usage.Total
		aggregate.UsedBytes += usage.Used
	}
	return result, aggregate, cached, nil
}

func applyDarwinMetricQuality(payload *metricsPayload, maxHardwareAge time.Duration) {
	quality := map[string]metricQuality{}
	set := func(key string, available bool, source string) {
		state := "unavailable"
		if available {
			state = "direct"
		}
		quality[key] = metricQuality{State: state, Source: source, ObservedAt: payload.Timestamp}
	}
	set("cpuUsage", true, "Mach CPU times")
	set("cpuFrequency", payload.CPUFrequencyMHz != nil, "IOReport active-residency weighted")
	if payload.CPUFrequencyMHz != nil {
		q := quality["cpuFrequency"]
		q.State = "derived"
		if payload.CPUFrequencySource == "powermetrics" {
			q.Source = "powermetrics average frequency (root)"
			q.Reason = "窗口平均频率，来自 root powermetrics 采样"
		}
		quality["cpuFrequency"] = q
	}
	set("cpuTemperature", payload.CPUTemperatureC != nil, "AppleSMC TCAD")
	if payload.CPUTemperatureC != nil {
		direct, hid := false, false
		for _, sensor := range payload.TemperatureSensors {
			if sensor.RawName == "TCAD" && sensor.CurrentC != nil {
				direct = true
			}
			if sensor.Backend == "darwin-hid" && sensor.Role == "cpu_package" {
				hid = true
			}
		}
		if !direct {
			q := quality["cpuTemperature"]
			q.State = "derived"
			q.Source = "AppleSMC CPU thermal zones mean"
			q.Reason = "aggregate zones, not a physical per-core/package sensor"
			if hid {
				q.Source = "Apple HID die/cluster sensors mean"
				q.Reason = "mean of on-die monitors, not a per-core reading"
			}
			quality["cpuTemperature"] = q
		}
	}
	set("cpuTopology", len(payload.CPUPackages) > 0, "sysctl")
	set("systemOverview", payload.System.ProcessCount > 0, "proc_listallpids / proc_pidinfo / kern.num_files")
	set("memoryUsage", payload.Memory.TotalBytes > 0, "Mach VM statistics64")
	set("swapUsage", payload.Memory.TotalBytes > 0, "sysctl vm.swapusage")
	set("memoryCached", payload.Memory.TotalBytes > 0, "external + purgeable physical pages")
	set("memoryAvailable", payload.Memory.TotalBytes > 0, "total - application - wired - compressor physical bytes")
	if payload.Memory.TotalBytes > 0 {
		q := quality["memoryAvailable"]
		q.State = "derived"
		q.Reason = "reclaimable estimate, not Linux MemAvailable"
		quality["memoryAvailable"] = q
	}
	quality["memoryCommitted"] = metricQuality{State: "not_applicable", Reason: "Darwin has no equivalent Windows commit limit"}
	set("memoryHardware", payload.Memory.SlotCount != nil || payload.Memory.FormFactor != "" || payload.Memory.MemoryType != "", "system_profiler SPMemoryDataType")
	if payload.Memory.FormFactor == "On-package" {
		q := quality["memoryHardware"]
		q.Reason = "unified on-package memory: no slots or published speed"
		quality["memoryHardware"] = q
	}
	set("diskUsage", len(payload.Disks) > 0, "APFS containers / mounted filesystems")
	set("diskMetadata", len(payload.Disks) > 0, "diskutil physical stores / IOKit device characteristics")
	// Rates have a legitimate zero at baseline/idle. Busy percent is not
	// derived from cumulative request latency (parallel requests overlap).
	set("diskRead", len(payload.Disks) > 0, "IOKit IO counters")
	set("diskWrite", len(payload.Disks) > 0, "IOKit IO counters")
	response, health, nativeHealth := false, false, false
	for _, entry := range payload.Disks {
		response = response || entry.AverageResponseMs != nil
		health = health || entry.HealthStatus != "" || entry.TemperatureC != nil
	}
	for _, sensor := range payload.TemperatureSensors {
		nativeHealth = nativeHealth || sensor.Backend == "darwin-smart"
	}
	set("diskActivity", response, "IOKit block storage total time / operations")
	if response {
		q := quality["diskActivity"]
		q.State = "derived"
		q.Reason = "average response time only; Darwin has no device busy-time counter"
		quality["diskActivity"] = q
	}
	healthSource := "smartctl"
	if nativeHealth {
		healthSource = "IOKit NVMe/ATA SMART user client"
	}
	set("diskHealth", health, healthSource)
	// Storage pools (Proxmox storages, LVM thin pools, ZFS pools) are a Linux
	// host concept. macOS reports none rather than an empty list, so the console
	// hides the section instead of drawing an empty one.
	quality["storagePools"] = metricQuality{State: "not_applicable", Reason: "no Proxmox/LVM/ZFS pool source on macOS"}
	for _, key := range []string{"networkRxRate", "networkTxRate", "networkTraffic"} {
		set(key, len(payload.NetworkIfaces) > 0, "Darwin interface counters")
	}
	set("networkIdentity", len(payload.NetworkIfaces) > 0, "interface addresses / IONetworkController / CoreWLAN signal")
	usage, memory, frequency, temperature, driver := false, false, false, false, false
	for _, gpu := range payload.GPUs {
		usage = usage || gpu.utilizationObserved
		memory = memory || gpu.memoryObserved
		frequency = frequency || gpu.FrequencyMHz != nil
		temperature = temperature || gpu.TemperatureC != nil
		driver = driver || gpu.DriverVersion != ""
	}
	set("gpuUsage", usage, "IOKit PerformanceStatistics")
	set("gpuMemory", memory, "IOKit driver allocation counters + display VRAM inventory")
	set("gpuFrequency", frequency, "IOKit Core Clock / IOReport GPU performance states")
	set("gpuTemperature", temperature, "IOKit GPU temperature / Apple HID GPU sensors")
	set("gpuDriverInfo", driver, "Apple graphics kext identifier and version")
	set("gpuEncode", false, "no encoder counter")
	set("gpuDecode", false, "no decoder counter")
	set("temperatureSources", len(payload.TemperatureSensors) > 0, "AppleSMC / Apple HID / IOKit GPU / SMART")
	set("fanRpm", len(payload.Fans) > 0, "AppleSMC F<n>Ac / IOKit GPU tachometer")
	mode := false
	for _, fan := range payload.Fans {
		mode = mode || fan.ControlMode != ""
	}
	set("fanControl", mode, "AppleSMC F<n>Md (read-only)")
	for _, key := range []string{"fanTargetTemperature", "fanPwm"} {
		quality[key] = metricQuality{State: "not_applicable", Reason: "no supported read-only mapping"}
	}
	set("fanChannelState", len(payload.Fans) > 0, "AppleSMC / IOKit GPU observation")
	// fanNote is user data owned by the Hub, not a hardware reading. Gating it
	// on the presence of a hardware fan (the old behaviour) marked a per-device
	// user note unavailable on every fanless or virtual machine.
	set("fanNote", true, "user configuration")
	hardwareKeys := []string{"cpuFrequency", "cpuTemperature", "gpuUsage", "gpuMemory", "gpuFrequency", "gpuTemperature", "gpuDriverInfo", "temperatureSources", "fanRpm", "fanControl", "fanChannelState"}
	sampledAt, err := time.Parse(time.RFC3339, payload.HardwareSampledAt)
	for _, key := range hardwareKeys {
		q := quality[key]
		q.ObservedAt = payload.HardwareSampledAt
		if (q.State == "direct" || q.State == "derived") && (err != nil || time.Since(sampledAt) > maxHardwareAge) {
			q.State = "stale"
			q.Reason = "hardware sample expired"
		}
		quality[key] = q
	}
	applyDarwinUnavailableReasons(quality, payload)
	payload.MetricQuality = quality
	for _, key := range payload.UnavailableMetrics {
		q := quality[key]
		q.State = "unavailable"
		q.Reason = "counter source unreadable or sampling window not ready"
		quality[key] = q
	}
	for _, key := range allMetricKeys {
		state := quality[key].State
		if state == "unavailable" || state == "not_applicable" || state == "stale" {
			payload.UnavailableMetrics = append(payload.UnavailableMetrics, key)
		}
	}
	payload.UnavailableMetrics = uniqueStrings(payload.UnavailableMetrics)
}

// darwinMachineProfile records what the host actually exposes, so an
// unavailable metric can name the cause instead of reporting a generic
// sampling failure. A virtual machine looks like a Mac from the outside while
// missing every SMC sensor; that distinction has to survive into the UI.
func darwinMachineProfile(readings macos.Hardware) *machineProfile {
	profile := &machineProfile{
		VirtualMachine:        readings.VirtualMachine,
		VirtualizationSignals: readings.VirtualizationSignals,
		AppleSilicon:          readings.AppleSilicon,
		SMCKeys:               len(readings.SMC),
	}
	for _, entry := range readings.SMC {
		if len(entry.Key) == 0 {
			continue
		}
		if entry.Key[0] == 'T' {
			profile.SMCTemperatureSensors++
		}
		if len(entry.Key) == 4 && entry.Key[0] == 'F' && entry.Key[2:] == "Ac" {
			profile.SMCFans++
		}
	}
	return profile
}

// applyDarwinUnavailableReasons names why a metric has no reading. Three
// causes are actionable for a user and must not be collapsed into one line:
// the platform has no such concept, this machine's hardware does not expose
// it, and the value would need a privilege the agent does not have.
func applyDarwinUnavailableReasons(quality map[string]metricQuality, payload *metricsPayload) {
	virtualMachine := payload.Machine != nil && payload.Machine.VirtualMachine
	smcFans := payload.Machine != nil && payload.Machine.SMCFans > 0
	reason := func(key, text string) {
		entry := quality[key]
		if entry.State != "unavailable" && entry.State != "not_applicable" {
			return
		}
		entry.Reason = text
		quality[key] = entry
	}
	if virtualMachine {
		reason("cpuTemperature", "虚拟机：宿主没有向客户机暴露 SMC/片上温度传感器")
		reason("temperatureSources", "虚拟机：SMC/HID 均未暴露温度传感器")
		reason("fanRpm", "虚拟机：没有 SMC 风扇键，显卡驱动也没有转速遥测")
		reason("fanChannelState", "虚拟机：没有 SMC 风扇通道")
		reason("diskHealth", "虚拟机：虚拟磁盘不提供 SMART 数据")
		reason("cpuFrequency", "虚拟机：没有 IOReport CPU 频率组；Intel 实时频率需要宿主 powermetrics")
	} else {
		reason("cpuTemperature", "SMC/HID 未暴露 CPU 温度键")
		reason("temperatureSources", "本机 SMC/HID/IOKit GPU 均未暴露温度传感器")
		reason("fanRpm", "SMC 未暴露风扇转速键，显卡驱动也没有转速遥测")
		reason("fanChannelState", "SMC 未暴露风扇通道")
		reason("diskHealth", "磁盘未暴露可读的 NVMe/ATA SMART 数据")
		reason("cpuFrequency", "本机无 IOReport CPU 频率组；Intel 实时频率只能由 root powermetrics 提供")
	}
	if !smcFans {
		reason("fanControl", "风扇控制模式来自 SMC F<n>Md；本机没有可读的 SMC 风扇（只读采集，不写 SMC）")
	}
	reason("gpuMemory", "显卡驱动未提供显存分配计数，显示清单也没有 VRAM 总量")
	reason("gpuDriverInfo", "GPU 驱动没有暴露 kext 标识")
	// The video engine always publishes one combined busy counter. Reporting it
	// twice as encode and decode utilization would be a fabricated split.
	reason("gpuEncode", "媒体引擎只有合计占用（IOReport Video Busy），无法拆成编码利用率")
	reason("gpuDecode", "媒体引擎只有合计占用（IOReport Video Busy），无法拆成解码利用率")
}
