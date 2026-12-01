package collector

import (
	"strings"
	"testing"
	"time"

	"device-state-console/agent/internal/macos"
)

func TestDarwinQualityCoversEveryMetricAndValidZeros(t *testing.T) {
	now := time.Now().UTC().Format(time.RFC3339)
	payload := metricsPayload{Timestamp: now, HardwareSampledAt: now, Memory: memoryStats{TotalBytes: 100, AvailableBytes: 100}, Fans: []fanSensorStats{{RPM: 0, RPMStatus: "observed"}}}
	applyDarwinMetricQuality(&payload, time.Minute)
	for _, key := range allMetricKeys {
		if payload.MetricQuality[key].State == "" {
			t.Fatalf("missing quality for %s", key)
		}
	}
	if payload.MetricQuality["swapUsage"].State != "direct" || payload.MetricQuality["fanRpm"].State != "direct" {
		t.Fatal("real zero was marked unavailable")
	}
	if payload.MetricQuality["memoryCommitted"].State != "not_applicable" || payload.MetricQuality["gpuUsage"].State != "unavailable" {
		t.Fatal("invented platform metric")
	}
}

func TestDarwinQualityExpiresHardwareWithoutChangingSourceTimestamp(t *testing.T) {
	old := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	frequency := 2000.0
	payload := metricsPayload{Timestamp: time.Now().UTC().Format(time.RFC3339), HardwareSampledAt: old, CPUFrequencyMHz: &frequency}
	applyDarwinMetricQuality(&payload, time.Minute)
	if q := payload.MetricQuality["cpuFrequency"]; q.State != "stale" || q.ObservedAt != old {
		t.Fatalf("stale quality=%+v", q)
	}
}

func TestDarwinDiskAliasesDoNotTruncateDiskNameAtLetterS(t *testing.T) {
	found := false
	for _, candidate := range diskRateCandidates("/dev/disk12s3") {
		if candidate == "disk12" {
			found = true
		}
	}
	if !found {
		t.Fatal("Darwin partition did not resolve to its whole disk")
	}
}

func TestDarwinCounterFailureOverridesARealLookingZero(t *testing.T) {
	payload := metricsPayload{UnavailableMetrics: []string{"cpuUsage", "diskRead"}, Disks: []diskDeviceStats{{TotalBytes: 100}}}
	applyDarwinMetricQuality(&payload, time.Minute)
	if payload.MetricQuality["cpuUsage"].State != "unavailable" || payload.MetricQuality["diskRead"].State != "unavailable" {
		t.Fatal("unreadable counters were advertised as zero")
	}
}

func TestDarwinCounterResetAndHotplugStartANewWindow(t *testing.T) {
	previous := &ioSnapshot{at: time.Now(), diskByKey: map[string]rateSnapshot{"disk0": {read: 100}}, netByKey: map[string]netSnapshot{"en0": {rx: 100}}}
	current := &ioSnapshot{at: previous.at.Add(time.Second), diskByKey: map[string]rateSnapshot{"disk0": {read: 100}}, netByKey: map[string]netSnapshot{"en0": {rx: 100}}}
	if !darwinDiskCounterWindowReady(previous, current) || !darwinNetworkCounterWindowReady(previous, current) {
		t.Fatal("idle counters rejected")
	}
	current.diskByKey["disk0"] = rateSnapshot{read: 0}
	current.netByKey["en0"] = netSnapshot{rx: 0}
	if darwinDiskCounterWindowReady(previous, current) || darwinNetworkCounterWindowReady(previous, current) {
		t.Fatal("counter reset accepted as a valid window")
	}
	current.diskByKey = map[string]rateSnapshot{"disk1": {read: 1000}}
	if darwinDiskCounterWindowReady(previous, current) {
		t.Fatal("hotplug accepted as continuous IO")
	}
	for _, name := range []string{"lo0", "utun3", "awdl0", "llw0", "bridge0"} {
		if darwinAggregateInterface(name) {
			t.Fatalf("double-counted virtual interface %s", name)
		}
	}
	if !darwinAggregateInterface("en0") {
		t.Fatal("physical interface excluded")
	}
}

func TestNormalizeOSNeverClassifiesDarwinOrUnknownAsLinux(t *testing.T) {
	if normalizeOS("darwin") != "macos" || normalizeOS("freebsd") != "unknown" || normalizeOS("linux") != "linux" {
		t.Fatal("incorrect OS classification")
	}
}

func TestDarwinFanNoteIsUserDataNotAHardwareReading(t *testing.T) {
	// A fanless machine (and every virtual machine) must not advertise the
	// per-device user note as unavailable: the Hub owns that value.
	now := time.Now().UTC().Format(time.RFC3339)
	payload := metricsPayload{Timestamp: now, HardwareSampledAt: now, Memory: memoryStats{TotalBytes: 100}, Fans: []fanSensorStats{}}
	applyDarwinMetricQuality(&payload, time.Minute)
	if payload.MetricQuality["fanNote"].State == "unavailable" || payload.MetricQuality["fanNote"].State == "not_applicable" {
		t.Fatalf("fanNote quality=%+v", payload.MetricQuality["fanNote"])
	}
}

func TestDarwinGPUMemoryUsesDisplayInventoryTotal(t *testing.T) {
	total := uint64(8 * 1024 * 1024 * 1024)
	single := []gpuDeviceStats{{ID: "gpu-0", Name: "AMDRadeonX4000", MemoryUsedBytes: 1700000000, memoryObserved: true}}
	applyDarwinGPUInventory(single, []macos.DisplayProfile{{Model: "AMD Radeon RX 580", VRAMTotalBytes: &total}}, nil)
	if single[0].MemoryTotalBytes != total || !single[0].memoryObserved {
		t.Fatalf("single GPU did not get the display total: %+v", single[0])
	}
	// Two GPUs and two displays need name agreement.
	pair := []gpuDeviceStats{{ID: "gpu-0", Name: "AMD Radeon RX 580"}, {ID: "gpu-1", Name: "Intel UHD Graphics 630"}}
	applyDarwinGPUInventory(pair, []macos.DisplayProfile{{Model: "AMD Radeon RX 580", VRAMTotalBytes: &total}, {Model: "Intel UHD Graphics 630"}}, nil)
	if pair[0].MemoryTotalBytes != total || pair[1].MemoryTotalBytes != 0 {
		t.Fatalf("display name matching is wrong: %+v", pair)
	}
	// When the counts disagree a name match is required; an unrelated display
	// must not hand its VRAM to a GPU.
	other := uint64(4 * 1024 * 1024 * 1024)
	ambiguous := []gpuDeviceStats{{ID: "gpu-0", Name: "Unrelated Adapter"}, {ID: "gpu-1", Name: "Another Adapter"}}
	applyDarwinGPUInventory(ambiguous, []macos.DisplayProfile{{Model: "AMD Radeon RX 580", VRAMTotalBytes: &other}}, nil)
	if ambiguous[0].MemoryTotalBytes != 0 || ambiguous[1].MemoryTotalBytes != 0 {
		t.Fatalf("unrelated display attributed VRAM: %+v", ambiguous)
	}
}

func TestDarwinGPUFanIsReportedWithoutDoubleCountingSMC(t *testing.T) {
	rpm := 1722
	gpus := []gpuDeviceStats{{ID: "gpu-0", Name: "AMD Radeon RX 580", FanRPM: &rpm}}
	fans := appendDarwinGPUFans(nil, gpus)
	if len(fans) != 1 || fans[0].RPM != rpm || fans[0].Interface == "" {
		t.Fatalf("GPU fan missing: %+v", fans)
	}
	// The same physical fan is also an SMC fan on some Macs.
	same := appendDarwinGPUFans([]fanSensorStats{{ID: "smc-F0", RPM: rpm}}, gpus)
	for _, fan := range same {
		if fan.ID != "smc-F0" {
			t.Fatalf("duplicate GPU fan added: %+v", same)
		}
	}
	// A distinct system fan keeps both entries.
	both := appendDarwinGPUFans([]fanSensorStats{{ID: "smc-F0", RPM: 900}}, gpus)
	if len(both) != 2 {
		t.Fatalf("distinct fans lost: %+v", both)
	}
	if got := appendDarwinGPUFans([]fanSensorStats{{ID: "smc-F0", RPM: 900}}, []gpuDeviceStats{{ID: "gpu-0"}}); len(got) != 1 {
		t.Fatalf("fan invented without a reading: %+v", got)
	}
}

func TestDarwinGPUDriverVersionComesFromKextTable(t *testing.T) {
	gpus := []gpuDeviceStats{{ID: "gpu-0", DriverVersion: "com.apple.kext.AMDRadeonX4000"}, {ID: "gpu-1", DriverVersion: "com.apple.kext.AGXAccelerator"}}
	applyDarwinGPUInventory(gpus, nil, map[string]string{"com.apple.kext.AMDRadeonX4000": "7.0.1", "com.apple.kext.AGXAccelerator": "2.0.0"})
	if gpus[0].DriverVersion != "com.apple.kext.AMDRadeonX4000 7.0.1" || gpus[1].DriverVersion != "com.apple.kext.AGXAccelerator 2.0.0" {
		t.Fatalf("driver versions=%+v", gpus)
	}
	// An unknown bundle keeps the identifier it has; a missing one stays empty.
	unknown := []gpuDeviceStats{{ID: "gpu-2", DriverVersion: "com.apple.kext.Other"}}
	applyDarwinGPUInventory(unknown, nil, map[string]string{"com.apple.kext.AMDRadeonX4000": "7.0.1"})
	if unknown[0].DriverVersion != "com.apple.kext.Other" {
		t.Fatalf("unknown bundle rewritten: %+v", unknown[0])
	}
}

func TestDarwinMachineProfileCountsOnlySMCSensors(t *testing.T) {
	readings := macos.Hardware{
		VirtualMachine:        true,
		VirtualizationSignals: []string{"AppleVirtIOBlockStorageDevice"},
		SMC: []macos.SMCValue{
			{Key: "TCAD", Type: "sp78", Data: []byte{0x2a, 0x80}},
			{Key: "PSTR", Type: "flt ", Data: make([]byte, 4)},
			{Key: "F0Ac", Type: "fpe2", Data: []byte{0x1f, 0x40}},
		},
	}
	profile := darwinMachineProfile(readings)
	if !profile.VirtualMachine || profile.SMCKeys != 3 || profile.SMCTemperatureSensors != 1 || profile.SMCFans != 1 {
		t.Fatalf("profile=%+v", profile)
	}
}

func TestDarwinUnavailableReasonsNameVirtualMachineCauses(t *testing.T) {
	quality := map[string]metricQuality{"cpuTemperature": {State: "unavailable"}, "fanRpm": {State: "unavailable"}, "gpuEncode": {State: "unavailable"}}
	vm := &machineProfile{VirtualMachine: true}
	applyDarwinUnavailableReasons(quality, &metricsPayload{Machine: vm})
	if !strings.Contains(quality["cpuTemperature"].Reason, "虚拟机") || !strings.Contains(quality["fanRpm"].Reason, "虚拟机") {
		t.Fatalf("vm reasons=%+v", quality)
	}
	if !strings.Contains(quality["gpuEncode"].Reason, "合计") {
		t.Fatalf("encode reason=%+v", quality["gpuEncode"])
	}
	quality = map[string]metricQuality{"cpuTemperature": {State: "unavailable"}}
	applyDarwinUnavailableReasons(quality, &metricsPayload{Machine: &machineProfile{}})
	if strings.Contains(quality["cpuTemperature"].Reason, "虚拟机") || quality["cpuTemperature"].Reason == "" {
		t.Fatalf("bare-metal reason=%+v", quality["cpuTemperature"])
	}
	// A direct reading keeps its state and gains no bogus explanation.
	quality = map[string]metricQuality{"cpuTemperature": {State: "direct"}}
	applyDarwinUnavailableReasons(quality, &metricsPayload{Machine: vm})
	if quality["cpuTemperature"].Reason != "" {
		t.Fatalf("direct reading rewritten: %+v", quality["cpuTemperature"])
	}
}

// The wire schema accepts only observed/disabled/unavailable. A Darwin fan used
// to be stamped "valid", which made the Hub reject the whole payload with
// invalid_agent_payload on any Mac that reported a fan — the collector looked
// online but every upload after the first slow sample failed.
func TestDarwinFanStatusesUseWireValues(t *testing.T) {
	allowed := map[string]bool{"observed": true, "disabled": true, "unavailable": true}
	rpm := 1722
	fans := appendDarwinGPUFans(nil, []gpuDeviceStats{{ID: "gpu-0", Name: "AMD Radeon RX 580", FanRPM: &rpm}})
	if len(fans) != 1 {
		t.Fatalf("gpu fan=%+v", fans)
	}
	fans = append(fans, fanSensorStats{ID: "smc-F0", Label: "SMC F0", Interface: "AppleSMC", RPM: 900, RPMStatus: "observed"})
	for _, fan := range fans {
		if !allowed[fan.RPMStatus] {
			t.Fatalf("fan %s status %q is not a wire value", fan.ID, fan.RPMStatus)
		}
	}
}
