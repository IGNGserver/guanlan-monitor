package collector

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

// --- shared helpers ---------------------------------------------------------

func findSensorBackendByID(backends []sensorBackendStatus, id string) (sensorBackendStatus, bool) {
	for _, backend := range backends {
		if backend.ID == id {
			return backend, true
		}
	}
	return sensorBackendStatus{}, false
}

func assertDegradedLHMBackend(t *testing.T, backend sensorBackendStatus) {
	t.Helper()
	if backend.ID != "librehardwaremonitor" || backend.Label != "LibreHardwareMonitor" {
		t.Fatalf("degraded backend identity = %#v, want librehardwaremonitor/LibreHardwareMonitor", backend)
	}
	if backend.OK {
		t.Fatalf("degraded backend must be OK=false, got %#v", backend)
	}
	// The degraded detail must state the verified blocker accurately (see
	// docs/WINDOWS_ARM64.md §3): LHM's official Release assets are x64-only and
	// its ARM64 CPU/opcode support is unmerged; PawnIO's ARM64 signed driver
	// exists upstream but is not shipped/installed/used on ARM64. Standard
	// metrics remain available.
	for _, fragment := range []string{
		"Windows ARM64", "LibreHardwareMonitor", "官方 Release", "x64",
		"CPU/opcode", "未合入", "issue #1162", "PR #1945",
		"PawnIO", "签名驱动虽存在", "未随 ARM64 分发", "端到端",
		"标准", "nvidia-smi", "smartctl",
	} {
		if !strings.Contains(backend.Detail, fragment) {
			t.Fatalf("degraded backend detail %q must mention %q", backend.Detail, fragment)
		}
	}
	// It must not repeat the out-of-date simplification that the blocker is a
	// missing ARM64-signed PawnIO driver: hardware-arm64 verified PawnIO 2.2.0
	// embeds a WHCP-signed ARM64 driver (verified/pinned separately).
	for _, stale := range []string{"缺少官方签名的 PawnIO", "缺少官方 ARM64 PawnIO", "缺少 ARM64 版 LibreHardwareMonitorLib.dll"} {
		if strings.Contains(backend.Detail, stale) {
			t.Fatalf("degraded backend detail still overstates the blocker with %q: %q", stale, backend.Detail)
		}
	}
	if strings.Contains(backend.Detail, "已通过") {
		t.Fatalf("degraded backend must not claim a successful probe read: %q", backend.Detail)
	}
}

func setBundleRootForTest(t *testing.T, dir string) {
	t.Helper()
	original := currentBundleRoot()
	SetBundleRoot(dir)
	t.Cleanup(func() { SetBundleRoot(original) })
}

// setupWindowsHardwareAssetFixtures creates the x64-only hardware assets an
// ARM64 machine could accidentally have (bundled LHM library, .NET probe DLL
// and a system-wide FanControl install) plus a fresh SYSTEM cache path. The
// ARM64 path must ignore all of them.
func setupWindowsHardwareAssetFixtures(t *testing.T, withProbeDLL bool) (bundleRoot, fanControlRoot, cachePath, bundleDLL string) {
	t.Helper()
	root := t.TempDir()
	bundleRoot = filepath.Join(root, "bundle")
	bundleDLL = filepath.Join(bundleRoot, "windows-hardware", "librehardwaremonitor", "LibreHardwareMonitorLib.dll")
	files := []string{bundleDLL}
	if withProbeDLL {
		files = append(files, filepath.Join(bundleRoot, "hardware-sensor-probe", "HardwareSensorProbe.dll"))
	}
	for _, file := range files {
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("x64-only-placeholder"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	fanControlRoot = filepath.Join(root, "ProgramFiles")
	fanControlDLL := filepath.Join(fanControlRoot, "FanControl", "LibreHardwareMonitorLib.dll")
	if err := os.MkdirAll(filepath.Dir(fanControlDLL), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fanControlDLL, []byte("x64-only-fancontrol-placeholder"), 0o644); err != nil {
		t.Fatal(err)
	}
	cachePath = filepath.Join(root, "ProgramData", "DeviceStateConsole", "hardware-sensors.json")
	return bundleRoot, fanControlRoot, cachePath, bundleDLL
}

func writeCPUTemperatureCache(t *testing.T, cachePath string, celsius float64) {
	t.Helper()
	temperature := celsius
	if err := writeHardwareSensorCache(cachePath, []hardwareSensorSnapshot{{
		HardwareType: "Cpu",
		Name:         "Cached x64 CPU",
		Sensors: []hardwareSensor{{
			SensorType: "Temperature",
			Name:       "CPU Package",
			Value:      &temperature,
		}},
	}}); err != nil {
		t.Fatal(err)
	}
}

func overrideHardwareSensorSeams(t *testing.T, resolver func() string, runner func(string) ([]hardwareSensorSnapshot, error)) {
	t.Helper()
	originalResolver := hardwareMonitorDLLPathResolver
	originalRunner := windowsLHMProbeRunner
	hardwareMonitorDLLPathResolver = resolver
	windowsLHMProbeRunner = runner
	t.Cleanup(func() {
		hardwareMonitorDLLPathResolver = originalResolver
		windowsLHMProbeRunner = originalRunner
	})
}

func stubScheduledTask(t *testing.T, behavior func(args []string) error) *[][]string {
	t.Helper()
	original := runScheduledTaskCommand
	calls := &[][]string{}
	runScheduledTaskCommand = func(args ...string) error {
		*calls = append(*calls, append([]string(nil), args...))
		if behavior != nil {
			return behavior(args)
		}
		return nil
	}
	t.Cleanup(func() { runScheduledTaskCommand = original })
	return calls
}

func scheduledCallContains(call []string, want string) bool {
	for _, arg := range call {
		if arg == want {
			return true
		}
	}
	return false
}

func assertNoScheduledTaskCreateOrRun(t *testing.T, calls [][]string) {
	t.Helper()
	for _, call := range calls {
		if scheduledCallContains(call, "/Create") || scheduledCallContains(call, "/Run") {
			t.Fatalf("Windows ARM64 must never create or run the LHM helper task, got call %#v", call)
		}
	}
}

// --- 1. capability matrix ---------------------------------------------------

func TestWindowsKernelSensorProbingCapabilityMatrix(t *testing.T) {
	tests := []struct {
		goos      string
		goarch    string
		supported bool
		degraded  bool
	}{
		{goos: "windows", goarch: "amd64", supported: true, degraded: false},
		{goos: "windows", goarch: "arm64", supported: false, degraded: true},
		{goos: "windows", goarch: "386", supported: false, degraded: true},
		{goos: "windows", goarch: "arm", supported: false, degraded: true},
		{goos: "linux", goarch: "amd64", supported: false, degraded: false},
		{goos: "linux", goarch: "arm64", supported: false, degraded: false},
		{goos: "darwin", goarch: "arm64", supported: false, degraded: false},
		{goos: "darwin", goarch: "amd64", supported: false, degraded: false},
		{goos: "freebsd", goarch: "amd64", supported: false, degraded: false},
		{goos: "", goarch: "", supported: false, degraded: false},
	}
	for _, test := range tests {
		if got := windowsKernelSensorProbingSupported(test.goos, test.goarch); got != test.supported {
			t.Errorf("windowsKernelSensorProbingSupported(%q, %q) = %v, want %v", test.goos, test.goarch, got, test.supported)
		}
		if got := windowsKernelSensorProbingDegraded(test.goos, test.goarch); got != test.degraded {
			t.Errorf("windowsKernelSensorProbingDegraded(%q, %q) = %v, want %v", test.goos, test.goarch, got, test.degraded)
		}
	}
	// Only real runtime values need to be handled; normalize case/whitespace so
	// callers passing human-readable platform labels stay consistent.
	if !windowsKernelSensorProbingSupported(" Windows ", "AMD64") {
		t.Error("windows/amd64 capability must normalize case and surrounding whitespace")
	}
	if got := WindowsKernelSensorProbingDegraded(); got != windowsKernelSensorProbingDegraded(runtime.GOOS, runtime.GOARCH) {
		t.Errorf("host degraded flag = %v, want pure helper result %v", got, windowsKernelSensorProbingDegraded(runtime.GOOS, runtime.GOARCH))
	}
}

// --- 2. collectHardwareSensors arm64 gating / x64 regression ----------------

func TestCollectHardwareSensorsWindowsArm64DegradesWithoutProbing(t *testing.T) {
	bundleRoot, fanControlRoot, cachePath, bundleDLL := setupWindowsHardwareAssetFixtures(t, true)
	t.Setenv("ProgramFiles", fanControlRoot)
	t.Setenv("ProgramFiles(x86)", filepath.Join(filepath.Dir(fanControlRoot), "ProgramFilesX86"))
	t.Setenv("DSC_HARDWARE_SENSOR_CACHE", cachePath)
	setBundleRootForTest(t, bundleRoot)
	writeCPUTemperatureCache(t, cachePath, 71.0)

	var resolverCalls, runnerCalls int
	overrideHardwareSensorSeams(t,
		func() string {
			resolverCalls++
			return bundleDLL
		},
		func(string) ([]hardwareSensorSnapshot, error) {
			runnerCalls++
			return nil, errors.New("LHM probe must not run on Windows ARM64")
		},
	)
	takeProbeSpawnCounts()

	for _, goarch := range []string{"arm64", "arm", "386"} {
		resolverBefore, runnerBefore := resolverCalls, runnerCalls
		metrics := collectHardwareSensorsForPlatform("windows", goarch, []windowsGPUAdapterRecord{})

		if resolverCalls != resolverBefore {
			t.Fatalf("windows/%s resolved the x64-only LHM library %d times", goarch, resolverCalls-resolverBefore)
		}
		if runnerCalls != runnerBefore {
			t.Fatalf("windows/%s invoked the LHM probe %d times", goarch, runnerCalls-runnerBefore)
		}
		if len(metrics.gpus) != 0 || len(metrics.fans) != 0 || len(metrics.diskSensorMetadata) != 0 || len(metrics.temperatureSensors) != 0 {
			t.Fatalf("windows/%s degraded metrics must be empty, got %#v", goarch, metrics)
		}
		if metrics.cpuTemperatureC != nil {
			t.Fatalf("windows/%s must not read the SYSTEM cache (cpuTemperatureC=%v)", goarch, *metrics.cpuTemperatureC)
		}
		if len(metrics.sensorBackends) != 1 {
			t.Fatalf("windows/%s expected exactly one degraded backend, got %#v", goarch, metrics.sensorBackends)
		}
		backend := metrics.sensorBackends[0]
		assertDegradedLHMBackend(t, backend)
		if strings.Contains(backend.Detail, bundleDLL) {
			t.Fatalf("windows/%s degraded detail leaked the x64 library path: %q", goarch, backend.Detail)
		}
		if strings.Contains(backend.Detail, cachePath) {
			t.Fatalf("windows/%s degraded detail leaked the SYSTEM cache path: %q", goarch, backend.Detail)
		}
	}
	if counts := takeProbeSpawnCounts(); counts != nil {
		t.Fatalf("windows/arm64 path spawned probes: %#v", counts)
	}

	// Even when x64-only assets are present, resolving them on ARM64 must yield
	// nothing; x64 resolution still finds the bundled assets (and FanControl as
	// a fallback), proving the assets really are visible to the resolver.
	if got := resolveHardwareMonitorPathFor("windows", "arm64"); got != "" {
		t.Fatalf("resolveHardwareMonitorPathFor(windows, arm64) = %q, want empty", got)
	}
	if got := resolveHardwareMonitorPathFor("windows", "amd64"); got != bundleDLL {
		t.Fatalf("resolveHardwareMonitorPathFor(windows, amd64) = %q, want bundled %q", got, bundleDLL)
	}
	if got := resolveHardwareMonitorProbePathFor("windows", "arm64"); got != "" {
		t.Fatalf("resolveHardwareMonitorProbePathFor(windows, arm64) = %q, want empty", got)
	}
	if got := resolveHardwareMonitorProbePathFor("windows", "amd64"); !strings.Contains(got, "hardware-sensor-probe") {
		t.Fatalf("resolveHardwareMonitorProbePathFor(windows, amd64) = %q, want the bundled probe DLL", got)
	}
	// With no bundled library, x64 falls back to the system-wide FanControl
	// install (proving that asset is visible to the resolver) while ARM64 still
	// resolves nothing from it.
	SetBundleRoot("")
	wantFanControlDLL := filepath.Join(fanControlRoot, "FanControl", "LibreHardwareMonitorLib.dll")
	if got := resolveHardwareMonitorPathFor("windows", "amd64"); got != wantFanControlDLL {
		t.Fatalf("resolveHardwareMonitorPathFor(windows, amd64) FanControl fallback = %q, want %q", got, wantFanControlDLL)
	}
	if got := resolveHardwareMonitorPathFor("windows", "arm64"); got != "" {
		t.Fatalf("resolveHardwareMonitorPathFor(windows, arm64) resolved a FanControl install: %q", got)
	}
}

func TestCollectHardwareSensorsWindowsX64KeepsLHMPath(t *testing.T) {
	t.Run("fresh SYSTEM cache is consumed", func(t *testing.T) {
		bundleRoot, fanControlRoot, cachePath, bundleDLL := setupWindowsHardwareAssetFixtures(t, false)
		t.Setenv("ProgramFiles", fanControlRoot)
		t.Setenv("DSC_HARDWARE_SENSOR_CACHE", cachePath)
		setBundleRootForTest(t, bundleRoot)
		writeCPUTemperatureCache(t, cachePath, 71.0)

		var resolverCalls, runnerCalls int
		overrideHardwareSensorSeams(t,
			func() string {
				resolverCalls++
				return bundleDLL
			},
			func(string) ([]hardwareSensorSnapshot, error) {
				runnerCalls++
				return nil, errors.New("LHM probe must not run when the SYSTEM cache is fresh")
			},
		)
		takeProbeSpawnCounts()

		metrics := collectHardwareSensorsForPlatform("windows", "amd64", []windowsGPUAdapterRecord{})
		if resolverCalls != 1 {
			t.Fatalf("x64 resolved the LHM library %d times, want 1", resolverCalls)
		}
		if runnerCalls != 0 {
			t.Fatalf("x64 invoked the live LHM probe %d times despite a fresh SYSTEM cache", runnerCalls)
		}
		if metrics.cpuTemperatureC == nil || *metrics.cpuTemperatureC != 71.0 {
			t.Fatalf("x64 cache temperature = %v, want 71.0", metrics.cpuTemperatureC)
		}
		if len(metrics.temperatureSensors) == 0 {
			t.Fatal("x64 cache path must export temperature sensor readings")
		}
		backend, ok := findSensorBackendByID(metrics.sensorBackends, "librehardwaremonitor")
		if !ok || !backend.OK {
			t.Fatalf("x64 cache backend = %#v (found=%v), want OK librehardwaremonitor", backend, ok)
		}
		if !strings.Contains(backend.Detail, "SYSTEM 硬件传感器缓存") || !strings.Contains(backend.Detail, bundleDLL) {
			t.Fatalf("x64 cache backend detail = %q, want cache source and library path", backend.Detail)
		}
		if counts := takeProbeSpawnCounts(); counts != nil {
			t.Fatalf("x64 fresh-cache path must not spawn probes, got %#v", counts)
		}
	})

	t.Run("cache miss invokes LHM probe runner", func(t *testing.T) {
		bundleRoot, _, cachePath, bundleDLL := setupWindowsHardwareAssetFixtures(t, false)
		t.Setenv("DSC_HARDWARE_SENSOR_CACHE", cachePath) // file intentionally absent
		setBundleRootForTest(t, bundleRoot)

		var gotDLL string
		overrideHardwareSensorSeams(t,
			func() string { return bundleDLL },
			func(dllPath string) ([]hardwareSensorSnapshot, error) {
				gotDLL = dllPath
				temperature := 55.5
				return []hardwareSensorSnapshot{{
					HardwareType: "Cpu",
					Name:         "Probed x64 CPU",
					Sensors: []hardwareSensor{{
						SensorType: "Temperature",
						Name:       "CPU Package",
						Value:      &temperature,
					}},
				}}, nil
			},
		)
		takeProbeSpawnCounts()

		metrics := collectHardwareSensorsForPlatform("windows", "amd64", []windowsGPUAdapterRecord{})
		if gotDLL != bundleDLL {
			t.Fatalf("LHM probe runner got dllPath %q, want %q", gotDLL, bundleDLL)
		}
		if metrics.cpuTemperatureC == nil || *metrics.cpuTemperatureC != 55.5 {
			t.Fatalf("x64 probe temperature = %v, want 55.5", metrics.cpuTemperatureC)
		}
		backend, ok := findSensorBackendByID(metrics.sensorBackends, "librehardwaremonitor")
		if !ok || !backend.OK || !strings.Contains(backend.Detail, "PowerShell 传感器探针") {
			t.Fatalf("x64 probe backend = %#v (found=%v), want OK PowerShell probe", backend, ok)
		}
		if counts := takeProbeSpawnCounts(); counts != nil {
			t.Fatalf("stubbed LHM probe runner must not spawn real processes, got %#v", counts)
		}
	})

	t.Run("probe failure reports failure without arm64 gating", func(t *testing.T) {
		bundleRoot, _, cachePath, bundleDLL := setupWindowsHardwareAssetFixtures(t, false)
		t.Setenv("DSC_HARDWARE_SENSOR_CACHE", cachePath) // file intentionally absent
		// Keep the fallback .NET probe unreachable so this test never spawns
		// dotnet even if the host happens to have one installed.
		t.Setenv("PATH", t.TempDir())
		t.Setenv("ProgramFiles", filepath.Join(t.TempDir(), "ProgramFiles"))
		t.Setenv("ProgramFiles(x86)", filepath.Join(t.TempDir(), "ProgramFilesX86"))
		setBundleRootForTest(t, bundleRoot)

		var runnerCalls int
		overrideHardwareSensorSeams(t,
			func() string { return bundleDLL },
			func(string) ([]hardwareSensorSnapshot, error) {
				runnerCalls++
				return nil, errors.New("simulated PowerShell probe failure")
			},
		)
		takeProbeSpawnCounts()

		metrics := collectHardwareSensorsForPlatform("windows", "amd64", []windowsGPUAdapterRecord{})
		if runnerCalls != 1 {
			t.Fatalf("x64 called the LHM probe runner %d times, want 1", runnerCalls)
		}
		backend, ok := findSensorBackendByID(metrics.sensorBackends, "librehardwaremonitor")
		if !ok || backend.OK {
			t.Fatalf("x64 failed probe backend = %#v (found=%v), want OK=false", backend, ok)
		}
		if !strings.Contains(backend.Detail, "读取失败") || !strings.Contains(backend.Detail, "simulated PowerShell probe failure") {
			t.Fatalf("x64 failure detail = %q, want the probe failure details", backend.Detail)
		}
		if strings.Contains(backend.Detail, "ARM64") || strings.Contains(backend.Detail, "内核驱动") {
			t.Fatalf("x64 failure must not be reported as the ARM64 degraded state: %q", backend.Detail)
		}
		if counts := takeProbeSpawnCounts(); counts != nil {
			t.Fatalf("probe failure path must not spawn processes with the stubbed runner, got %#v", counts)
		}
	})
}

// --- 3. windowsLHMWorker arm64 guard + Close/idle timer safety ---------------

func TestWindowsLHMWorkerPlatformGating(t *testing.T) {
	ctx := context.Background()
	dllPath := filepath.Join(t.TempDir(), "LibreHardwareMonitorLib.dll")

	t.Run("arm64 poll rejected before spawn", func(t *testing.T) {
		takeProbeSpawnCounts()
		var worker windowsLHMWorker
		_, err := worker.pollForPlatform("windows", "arm64", ctx, dllPath)
		if !errors.Is(err, errWindowsKernelSensorProbingUnsupported) {
			t.Fatalf("windows/arm64 Poll error = %v, want errWindowsKernelSensorProbingUnsupported", err)
		}
		if counts := takeProbeSpawnCounts(); counts != nil {
			t.Fatalf("windows/arm64 Poll spawned probes: %#v", counts)
		}
		worker.mu.Lock()
		if worker.cmd != nil || worker.stdin != nil || worker.stdout != nil || worker.done != nil || worker.dllPath != "" || worker.idleTimer != nil {
			t.Fatalf("windows/arm64 Poll must not mutate worker state: cmd=%v stdin=%v stdout=%v done=%v dllPath=%q idleTimer=%v",
				worker.cmd != nil, worker.stdin != nil, worker.stdout != nil, worker.done != nil, worker.dllPath, worker.idleTimer != nil)
		}
		worker.mu.Unlock()
		worker.Close()
	})

	t.Run("arm64 start rejected before spawn", func(t *testing.T) {
		takeProbeSpawnCounts()
		var worker windowsLHMWorker
		if err := worker.startLockedForPlatform("windows", "arm64", ctx, dllPath); !errors.Is(err, errWindowsKernelSensorProbingUnsupported) {
			t.Fatalf("windows/arm64 start error = %v, want errWindowsKernelSensorProbingUnsupported", err)
		}
		if counts := takeProbeSpawnCounts(); counts != nil {
			t.Fatalf("windows/arm64 start spawned probes: %#v", counts)
		}
		worker.Close()
	})

	t.Run("non-windows keeps Windows-only error", func(t *testing.T) {
		var worker windowsLHMWorker
		_, err := worker.pollForPlatform("linux", "amd64", ctx, dllPath)
		if err == nil {
			t.Fatal("linux/amd64 Poll must fail")
		}
		if errors.Is(err, errWindowsKernelSensorProbingUnsupported) {
			t.Fatalf("linux/amd64 Poll must report Windows-only, not the ARM64 guard: %v", err)
		}
		if !strings.Contains(err.Error(), "only available on Windows") {
			t.Fatalf("linux/amd64 Poll error = %v, want Windows-only message", err)
		}
		worker.Close()
	})

	t.Run("x64 is not short-circuited by the arm64 guard", func(t *testing.T) {
		t.Setenv("PATH", t.TempDir()) // deterministic exec failure: no powershell.exe
		takeProbeSpawnCounts()
		var worker windowsLHMWorker
		_, err := worker.pollForPlatform("windows", "amd64", ctx, dllPath)
		if err == nil {
			t.Fatal("windows/amd64 Poll must reach the worker start and fail without powershell.exe")
		}
		if errors.Is(err, errWindowsKernelSensorProbingUnsupported) {
			t.Fatalf("windows/amd64 Poll must not hit the ARM64 guard: %v", err)
		}
		if strings.Contains(err.Error(), "only available on Windows") {
			t.Fatalf("windows/amd64 Poll must not report Windows-only: %v", err)
		}
		if !strings.Contains(err.Error(), "powershell") {
			t.Fatalf("windows/amd64 Poll error = %v, want the exec failure for the worker process", err)
		}
		if counts := takeProbeSpawnCounts(); counts != nil {
			t.Fatalf("a failed worker start must not count as a spawn: %#v", counts)
		}
		worker.Close()
	})

	t.Run("close and idle timer stay safe after arm64 rejection", func(t *testing.T) {
		var worker windowsLHMWorker
		worker.mu.Lock()
		worker.resetIdleTimerLocked()
		worker.mu.Unlock()
		if _, err := worker.pollForPlatform("windows", "arm64", ctx, dllPath); !errors.Is(err, errWindowsKernelSensorProbingUnsupported) {
			t.Fatalf("windows/arm64 Poll error = %v, want unsupported", err)
		}
		// The rejection returns before touching the worker, so the timer is
		// still the one created above; Close must stop it cleanly.
		worker.mu.Lock()
		hasTimer := worker.idleTimer != nil
		worker.mu.Unlock()
		if !hasTimer {
			t.Fatal("arm64 rejection must not clear an existing idle timer before Close")
		}
		worker.Close()
		worker.mu.Lock()
		if worker.idleTimer != nil || worker.cmd != nil || worker.stdin != nil || worker.done != nil {
			t.Fatalf("Close must release the idle timer and worker fields: idleTimer=%v cmd=%v stdin=%v done=%v",
				worker.idleTimer != nil, worker.cmd != nil, worker.stdin != nil, worker.done != nil)
		}
		worker.mu.Unlock()
		worker.Close() // idempotent on an already-closed zero worker
	})
}

// --- 4. helper commands / ProbeHardwareSensors entrypoints ------------------

func TestHardwareSensorHelperCommandsPlatformGating(t *testing.T) {
	task := hardwareSensorHelperTaskName
	failingRunner := func(args []string) error { return errors.New("schtasks unavailable in test") }

	for _, goarch := range []string{"arm64", "arm", "386"} {
		t.Run("windows/"+goarch+" install never creates or runs task", func(t *testing.T) {
			t.Setenv("DSC_HARDWARE_SENSOR_CACHE", filepath.Join(t.TempDir(), "hardware-sensors.json"))
			calls := stubScheduledTask(t, failingRunner)
			if err := installHardwareSensorHelperForPlatform("windows", goarch); err != nil {
				t.Fatalf("install on windows/%s must return nil cleanly: %v", goarch, err)
			}
			if len(*calls) != 2 {
				t.Fatalf("install on windows/%s scheduled calls = %#v, want only /End + /Delete cleanup", goarch, *calls)
			}
			if !reflect.DeepEqual((*calls)[0], []string{"/End", "/TN", task}) {
				t.Fatalf("first cleanup call = %#v", (*calls)[0])
			}
			if !reflect.DeepEqual((*calls)[1], []string{"/Delete", "/TN", task, "/F"}) {
				t.Fatalf("second cleanup call = %#v", (*calls)[1])
			}
			assertNoScheduledTaskCreateOrRun(t, *calls)
		})

		t.Run("windows/"+goarch+" uninstall cleans best effort and returns nil", func(t *testing.T) {
			calls := stubScheduledTask(t, failingRunner)
			if err := uninstallHardwareSensorHelperForPlatform("windows", goarch); err != nil {
				t.Fatalf("uninstall on windows/%s must return nil cleanly: %v", goarch, err)
			}
			if len(*calls) != 2 {
				t.Fatalf("uninstall on windows/%s scheduled calls = %#v, want /End + /Delete", goarch, *calls)
			}
			assertNoScheduledTaskCreateOrRun(t, *calls)
		})
	}

	t.Run("windows/amd64 install keeps the existing task sequence", func(t *testing.T) {
		cachePath := filepath.Join(t.TempDir(), "hardware-sensors.json")
		t.Setenv("DSC_HARDWARE_SENSOR_CACHE", cachePath)
		calls := stubScheduledTask(t, nil)
		if err := installHardwareSensorHelperForPlatform("windows", "amd64"); err != nil {
			t.Fatalf("x64 install failed: %v", err)
		}
		if len(*calls) != 4 {
			t.Fatalf("x64 install calls = %#v, want End, Delete, Create, Run", *calls)
		}
		if !reflect.DeepEqual((*calls)[0], []string{"/End", "/TN", task}) {
			t.Fatalf("x64 End call = %#v", (*calls)[0])
		}
		if !reflect.DeepEqual((*calls)[1], []string{"/Delete", "/TN", task, "/F"}) {
			t.Fatalf("x64 Delete call = %#v", (*calls)[1])
		}
		create := (*calls)[2]
		if len(create) == 0 || create[0] != "/Create" || !scheduledCallContains(create, "/SC") || !scheduledCallContains(create, "ONSTART") || !scheduledCallContains(create, "/RU") || !scheduledCallContains(create, "SYSTEM") || !scheduledCallContains(create, "/RL") || !scheduledCallContains(create, "HIGHEST") || !scheduledCallContains(create, "/F") {
			t.Fatalf("x64 Create call changed: %#v", create)
		}
		trigger := ""
		for index := 0; index+1 < len(create); index++ {
			if create[index] == "/TR" {
				trigger = create[index+1]
			}
		}
		if !strings.Contains(trigger, "hardware-sensor-helper") || !strings.Contains(trigger, "--output") || !strings.Contains(trigger, cachePath) {
			t.Fatalf("x64 task trigger = %q, want hardware-sensor-helper --output <cache>", trigger)
		}
		if !reflect.DeepEqual((*calls)[3], []string{"/Run", "/TN", task}) {
			t.Fatalf("x64 Run call = %#v", (*calls)[3])
		}
	})

	t.Run("windows/amd64 uninstall keeps error propagation", func(t *testing.T) {
		calls := stubScheduledTask(t, nil)
		if err := uninstallHardwareSensorHelperForPlatform("windows", "amd64"); err != nil {
			t.Fatalf("x64 uninstall success path returned %v", err)
		}
		if len(*calls) != 2 {
			t.Fatalf("x64 uninstall calls = %#v, want /End + /Delete", *calls)
		}

		deleteFailure := func(args []string) error {
			if len(args) > 0 && args[0] == "/Delete" {
				return errors.New("delete failed")
			}
			return nil
		}
		calls = stubScheduledTask(t, deleteFailure)
		if err := uninstallHardwareSensorHelperForPlatform("windows", "amd64"); err == nil {
			t.Fatal("x64 uninstall must keep propagating a failed task delete")
		}
		if len(*calls) != 2 {
			t.Fatalf("x64 failed uninstall calls = %#v, want /End + /Delete", *calls)
		}
	})

	t.Run("non-windows install/uninstall unchanged", func(t *testing.T) {
		calls := stubScheduledTask(t, nil)
		if err := installHardwareSensorHelperForPlatform("linux", "amd64"); err == nil || !strings.Contains(err.Error(), "only available on Windows") {
			t.Fatalf("linux install error = %v, want Windows-only error", err)
		}
		if err := uninstallHardwareSensorHelperForPlatform("linux", "amd64"); err != nil {
			t.Fatalf("linux uninstall must be a no-op returning nil, got %v", err)
		}
		if len(*calls) != 0 {
			t.Fatalf("non-windows helper commands must not call schtasks, got %#v", *calls)
		}
	})
}

func TestHardwareSensorHelperLoopGating(t *testing.T) {
	takeProbeSpawnCounts()
	for _, goarch := range []string{"arm64", "arm", "386"} {
		if err := runHardwareSensorHelperForPlatform("windows", goarch, []string{"--output", filepath.Join(t.TempDir(), "cache.json")}); err != nil {
			t.Fatalf("hardware-sensor-helper on windows/%s must exit cleanly: %v", goarch, err)
		}
	}
	if counts := takeProbeSpawnCounts(); counts != nil {
		t.Fatalf("hardware-sensor-helper on Windows ARM64 must not spawn probes: %#v", counts)
	}
	if err := runHardwareSensorHelperForPlatform("linux", "amd64", nil); err == nil || !strings.Contains(err.Error(), "only available on Windows") {
		t.Fatalf("linux helper error = %v, want Windows-only error", err)
	}
}

func TestHardwareSensorProbeEntrypointsPlatformGating(t *testing.T) {
	original := hardwareSensorProbe
	t.Cleanup(func() { hardwareSensorProbe = original })
	var probeCalls int
	marker := HardwareSensorProbeResponse{
		TemperatureSensors: []temperatureSensorReading{{ID: "marker-temp", RawName: "Marker"}},
		SensorBackends:     []sensorBackendStatus{{ID: "marker-backend", Label: "Marker", OK: true}},
		Fans:               []fanSensorStats{{ID: "marker-fan", Label: "Marker Fan"}},
	}
	hardwareSensorProbe = func() HardwareSensorProbeResponse {
		probeCalls++
		return marker
	}

	// Windows ARM64: the CLI entrypoint emits the degraded JSON response without
	// invoking ProbeHardwareSensors at all.
	before := probeCalls
	var buffer bytes.Buffer
	if err := runHardwareSensorProbeToFor("windows", "arm64", &buffer); err != nil {
		t.Fatalf("windows/arm64 hardware-sensor-probe failed: %v", err)
	}
	if probeCalls != before {
		t.Fatalf("windows/arm64 hardware-sensor-probe invoked the probe pipeline %d times", probeCalls-before)
	}
	var decoded HardwareSensorProbeResponse
	if err := json.Unmarshal(buffer.Bytes(), &decoded); err != nil {
		t.Fatalf("windows/arm64 response is not valid JSON: %v (%s)", err, buffer.String())
	}
	if len(decoded.TemperatureSensors) != 0 || len(decoded.Fans) != 0 {
		t.Fatalf("windows/arm64 response must have empty sensors, got %#v", decoded)
	}
	if len(decoded.SensorBackends) != 1 {
		t.Fatalf("windows/arm64 response backends = %#v, want one degraded backend", decoded.SensorBackends)
	}
	assertDegradedLHMBackend(t, decoded.SensorBackends[0])
	// The JSON contract the backend unmarshals must carry arrays, not null.
	var rawJSON map[string]json.RawMessage
	if err := json.Unmarshal(buffer.Bytes(), &rawJSON); err != nil {
		t.Fatalf("decode raw response: %v", err)
	}
	for _, key := range []string{"temperatureSources", "temperatureSensorBackends", "fans"} {
		value, ok := rawJSON[key]
		if !ok {
			t.Fatalf("windows/arm64 response missing JSON key %q: %s", key, buffer.String())
		}
		if trimmed := strings.TrimSpace(string(value)); !strings.HasPrefix(trimmed, "[") {
			t.Fatalf("windows/arm64 JSON %q = %s, want an array (not null)", key, trimmed)
		}
	}

	// Windows x64: the CLI entrypoint still calls the probe pipeline unchanged.
	before = probeCalls
	buffer.Reset()
	if err := runHardwareSensorProbeToFor("windows", "amd64", &buffer); err != nil {
		t.Fatalf("windows/amd64 hardware-sensor-probe failed: %v", err)
	}
	if probeCalls != before+1 {
		t.Fatalf("windows/amd64 hardware-sensor-probe invoked the probe pipeline %d times, want 1", probeCalls-before)
	}
	decoded = HardwareSensorProbeResponse{}
	if err := json.Unmarshal(buffer.Bytes(), &decoded); err != nil {
		t.Fatalf("windows/amd64 response is not valid JSON: %v", err)
	}
	if !reflect.DeepEqual(decoded, marker) {
		t.Fatalf("windows/amd64 response = %#v, want marker %#v", decoded, marker)
	}

	// Other platforms (Linux, macOS) keep their existing probe pipeline path.
	for _, platform := range []struct {
		goos   string
		goarch string
	}{
		{goos: "linux", goarch: "amd64"},
		{goos: "linux", goarch: "arm64"},
		{goos: "darwin", goarch: "arm64"},
	} {
		before = probeCalls
		response := hardwareSensorProbeResponseFor(platform.goos, platform.goarch)
		if probeCalls != before+1 {
			t.Fatalf("%s/%s must keep invoking ProbeHardwareSensors, calls=%d", platform.goos, platform.goarch, probeCalls-before)
		}
		if !reflect.DeepEqual(response, marker) {
			t.Fatalf("%s/%s response = %#v, want marker", platform.goos, platform.goarch, response)
		}
	}
}

// The exported helpers are what cmd/windows-agent-backend calls on the
// embedded collector path; this compile-time use keeps their signatures honest.
var _ = HardwareSensorProbeDegradedResponse
var _ = WindowsKernelSensorProbingDegraded
