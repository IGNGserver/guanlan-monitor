package agentconfig

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
)

func TestNormalizeFillsMissingDefaults(t *testing.T) {
	config := Normalize(LocalConfig{}, nil)

	if config.ConfigVersion != CurrentConfigVersion {
		t.Fatalf("configVersion = %d, want %d", config.ConfigVersion, CurrentConfigVersion)
	}
	if config.Connection.ServerURL == "" || config.Connection.DeviceID == "" {
		t.Fatalf("connection defaults were not applied: %+v", config.Connection)
	}
	if config.Connection.Hostname != "" {
		t.Fatalf("a new config must leave hostname empty for device-name fallback: %+v", config.Connection)
	}
	if config.Sampling.NormalIntervalSeconds <= 0 || config.Sampling.SlowIntervalSeconds <= 0 {
		t.Fatalf("sampling defaults were not applied: %+v", config.Sampling)
	}
	if len(config.ProbeSelections) == 0 {
		t.Fatal("probe selections were not defaulted")
	}
	if len(config.EnabledMetrics) == 0 {
		t.Fatal("metrics were not defaulted")
	}
	if !config.CloudSyncEnabled || !config.DataRecordingEnabled || !config.AutoRestartCollector {
		t.Fatalf("feature defaults were not applied: %+v", config)
	}
}

func TestNormalizeUsesDeviceNameWhenHostnameIsEmpty(t *testing.T) {
	config := Normalize(LocalConfig{}, []byte(`{"connection":{"hostname":""}}`))
	if config.Connection.Hostname != "" {
		t.Fatalf("empty hostname was replaced with %q", config.Connection.Hostname)
	}

	legacy := Normalize(LocalConfig{Connection: Connection{Hostname: "Windows Agent"}}, []byte(`{"configVersion":2,"connection":{"hostname":"Windows Agent"}}`))
	if legacy.Connection.Hostname != "" {
		t.Fatalf("legacy placeholder hostname was not migrated: %q", legacy.Connection.Hostname)
	}
}

// A document that never mentioned autoStartCollector used to keep the zero
// value, which silently disabled collection on every restart. An interactive
// configuration keeps meaning "do not auto-start", but the machine-scope
// service must read an absent key as "collect continuously".
func TestServiceScopeBackfillsAutoStartCollector(t *testing.T) {
	dir := t.TempDir()
	path := ConfigPath(dir)
	raw := []byte(`{"connection":{"serverUrl":"https://hub.example.com"},"dataRecordingEnabled":true}`)
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	interactive, created, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if created {
		t.Fatal("created = true for an existing document")
	}
	if interactive.AutoStartCollector {
		t.Fatal("an interactive read must keep the documented default (false)")
	}

	service, _, err := LoadWithOptions(path, LoadOptions{ServiceScope: true})
	if err != nil {
		t.Fatal(err)
	}
	if !service.AutoStartCollector {
		t.Fatal("the machine-scope service must start collecting when the key is absent")
	}

	// An explicit decision on a current-schema document is always respected.
	explicit := []byte(`{"configVersion":2,"autoStartCollector":false,"dataRecordingEnabled":true}`)
	if err := os.WriteFile(path, explicit, 0o600); err != nil {
		t.Fatal(err)
	}
	respected, _, err := LoadWithOptions(path, LoadOptions{ServiceScope: true})
	if err != nil {
		t.Fatal(err)
	}
	if respected.AutoStartCollector {
		t.Fatal("an explicit autoStartCollector=false must be preserved")
	}

	serviceDefaults := ServiceDefaults()
	if !serviceDefaults.AutoStartCollector || !serviceDefaults.DataRecordingEnabled {
		t.Fatalf("service defaults must enable collection: %+v", serviceDefaults)
	}
}

// enabledMetrics distinguishes "key absent" (all defaults) from "explicitly
// empty" (collect nothing), and that behaviour must survive normalization.
func TestNormalizeKeepsExplicitEmptyMetrics(t *testing.T) {
	raw := []byte(`{"enabledMetrics":[]}`)
	var decoded LocalConfig
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if got := Normalize(decoded, raw); len(got.EnabledMetrics) != 0 {
		t.Fatalf("enabledMetrics = %v, want empty", got.EnabledMetrics)
	}
}

func TestNormalizeMetricKeysFiltersUnknownAndDuplicates(t *testing.T) {
	got := NormalizeMetricKeys([]string{" cpuUsage ", "cpuUsage", "notAMetric", "", "diskUsage"})
	want := []string{"cpuUsage", "diskUsage"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
}

func TestNormalizeProbeSelectionsRepairsUnsupportedProvider(t *testing.T) {
	got := NormalizeProbeSelections(
		[]ProbeSelection{{Target: "CPU", Provider: "nonsense", Enabled: true}, {Target: "unknown", Enabled: true}},
		Default().ProbeSelections,
	)

	cpu := findProbe(got, "cpu")
	if cpu == nil {
		t.Fatalf("cpu selection missing from %+v", got)
	}
	if cpu.Provider != findProbe(Default().ProbeSelections, "cpu").Provider {
		t.Fatalf("cpu provider = %q, want the platform default", cpu.Provider)
	}
	if findProbe(got, "unknown") != nil {
		t.Fatalf("unknown target should have been dropped: %+v", got)
	}
	if findProbe(got, "fan") == nil {
		t.Fatalf("missing default target should have been appended: %+v", got)
	}
}

func TestSaveAndLoadRoundTrip(t *testing.T) {
	dir := t.TempDir()
	path := ConfigPath(dir)

	config := ServiceDefaults()
	config.Connection.ServerURL = "https://hub.example.com"
	config.Connection.Secret = "secret-value"
	config.Connection.DeviceID = "node-01"
	if err := Save(path, config); err != nil {
		t.Fatal(err)
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("config mode = %o, want 600", info.Mode().Perm())
	}

	loaded, created, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if created {
		t.Fatal("created = true for an existing document")
	}
	if loaded.Connection.ServerURL != "https://hub.example.com" || loaded.Connection.Secret != "secret-value" {
		t.Fatalf("round trip lost data: %+v", loaded.Connection)
	}
	if !loaded.AutoStartCollector {
		t.Fatal("round trip lost autoStartCollector")
	}

	redacted := Redact(loaded)
	if redacted.Connection.Secret != "" {
		t.Fatal("Redact must clear the secret")
	}
	if redacted.Connection.ServerURL == "" {
		t.Fatal("Redact must keep non-secret fields")
	}
}

func TestLoadMissingDocumentReturnsCreated(t *testing.T) {
	dir := t.TempDir()
	config, created, err := Load(ConfigPath(dir))
	if err != nil {
		t.Fatal(err)
	}
	if !created {
		t.Fatal("created = false for a missing document")
	}
	if config.ConfigVersion != CurrentConfigVersion {
		t.Fatalf("configVersion = %d, want %d", config.ConfigVersion, CurrentConfigVersion)
	}
}

func TestResolveDirPrecedence(t *testing.T) {
	explicit := filepath.Join(t.TempDir(), "explicit")
	fromEnv := filepath.Join(t.TempDir(), "env")

	t.Setenv(EnvConfigRoot, fromEnv)
	t.Setenv(EnvLegacyConfigRoot, "")

	if got := ResolveDir(""); got != fromEnv {
		t.Fatalf("ResolveDir(\"\") = %q, want %q", got, fromEnv)
	}
	if got := ResolveDir(explicit); got != explicit {
		t.Fatalf("ResolveDir(explicit) = %q, want %q", got, explicit)
	}

	t.Setenv(EnvConfigRoot, "")
	t.Setenv(EnvLegacyConfigRoot, fromEnv)
	if got := ResolveDir(""); got != fromEnv {
		t.Fatalf("legacy override = %q, want %q", got, fromEnv)
	}

	t.Setenv(EnvLegacyConfigRoot, "")
	if got := ResolveDir(""); got != MachineDir() {
		t.Fatalf("ResolveDir(\"\") = %q, want the machine scope %q", got, MachineDir())
	}
}

func TestPendingStatePathHonoursOverride(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("DSC_AGENT_PENDING_FILE", "")
	if got, want := PendingStatePath(dir), ConfigPath(dir)+".pending.jsonl"; got != want {
		t.Fatalf("PendingStatePath = %q, want %q", got, want)
	}

	override := filepath.Join(t.TempDir(), "spool.jsonl")
	t.Setenv("DSC_AGENT_PENDING_FILE", override)
	if got := PendingStatePath(dir); got != override {
		t.Fatalf("PendingStatePath = %q, want %q", got, override)
	}
}

// A host upgraded from a release whose service wrote the interactive default
// has autoStartCollector=false recorded in a version 1 document. An upgraded
// service must start collecting instead of silently never reporting.
func TestServiceScopeMigratesBrokenVersion1OptOut(t *testing.T) {
	dir := t.TempDir()
	path := ConfigPath(dir)
	legacy := []byte(`{"configVersion":1,"connection":{"serverUrl":"https://hub.example.com","secret":"s3cret","deviceId":"node-01"},"autoStartCollector":false,"dataRecordingEnabled":true}`)
	if err := os.WriteFile(path, legacy, 0o600); err != nil {
		t.Fatal(err)
	}

	config, _, err := LoadWithOptions(path, LoadOptions{ServiceScope: true})
	if err != nil {
		t.Fatal(err)
	}
	if !config.AutoStartCollector {
		t.Fatal("a legacy version 1 opt-out must be migrated to collecting")
	}
	if config.ConfigVersion != CurrentConfigVersion {
		t.Fatalf("configVersion = %d, want %d after migration", config.ConfigVersion, CurrentConfigVersion)
	}

	// The migration must be durable: once stamped, an explicit opt-out on the
	// current schema is honoured.
	if err := Save(path, config); err != nil {
		t.Fatal(err)
	}
	explicit, _, err := LoadWithOptions(path, LoadOptions{ServiceScope: true})
	if err != nil {
		t.Fatal(err)
	}
	explicit.AutoStartCollector = false
	if err := Save(path, explicit); err != nil {
		t.Fatal(err)
	}
	respected, _, err := LoadWithOptions(path, LoadOptions{ServiceScope: true})
	if err != nil {
		t.Fatal(err)
	}
	if respected.AutoStartCollector {
		t.Fatal("an explicit opt-out on the current schema must be preserved")
	}
}

// An interactive read must never rewrite the recorded intent.
func TestInteractiveReadLeavesLegacyDocumentAlone(t *testing.T) {
	dir := t.TempDir()
	path := ConfigPath(dir)
	legacy := []byte(`{"configVersion":1,"autoStartCollector":false,"dataRecordingEnabled":true}`)
	if err := os.WriteFile(path, legacy, 0o600); err != nil {
		t.Fatal(err)
	}
	config, _, err := LoadWithOptions(path, LoadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if config.AutoStartCollector {
		t.Fatal("an interactive load must not enable collection")
	}
}

func findProbe(selections []ProbeSelection, target string) *ProbeSelection {
	for index := range selections {
		if selections[index].Target == target {
			return &selections[index]
		}
	}
	return nil
}

// A document written by an older build holds the old equal cadence (30/30).
// Migrating it once is what actually reduces probe churn on existing installs;
// without this only fresh installations would get the slower slow interval.
func TestNormalizeMigratesLegacyEqualSamplingCadence(t *testing.T) {
	legacy := Normalize(LocalConfig{
		Sampling: Sampling{NormalIntervalSeconds: 30, SlowIntervalSeconds: 30},
	}, []byte(`{"sampling":{"normalIntervalSeconds":30,"slowIntervalSeconds":30}}`))
	if legacy.Sampling.SlowIntervalSeconds != 60 {
		t.Fatalf("legacy 30/30 cadence must migrate to slow=60, got %+v", legacy.Sampling)
	}
}

// An administrator who deliberately chose a slow cadence keeps it: the migration
// only targets the exact legacy pair, not "any 30 second fast interval".
func TestNormalizeKeepsExplicitSamplingCadence(t *testing.T) {
	custom := Normalize(LocalConfig{
		Sampling: Sampling{NormalIntervalSeconds: 30, SlowIntervalSeconds: 300},
	}, []byte(`{"sampling":{"normalIntervalSeconds":30,"slowIntervalSeconds":300}}`))
	if custom.Sampling.SlowIntervalSeconds != 300 {
		t.Fatalf("explicit slow interval must be preserved, got %+v", custom.Sampling)
	}
}

// --- Windows ARM64 kernel-sensor gating -------------------------------------

func TestWindowsKernelSensorProbingCapabilityMatrix(t *testing.T) {
	tests := []struct {
		goos      string
		goarch    string
		supported bool
	}{
		{goos: "windows", goarch: "amd64", supported: true},
		{goos: "windows", goarch: "arm64", supported: false},
		{goos: "windows", goarch: "386", supported: false},
		{goos: "windows", goarch: "arm", supported: false},
		{goos: "linux", goarch: "amd64", supported: false},
		{goos: "linux", goarch: "arm64", supported: false},
		{goos: "darwin", goarch: "arm64", supported: false},
		{goos: "darwin", goarch: "amd64", supported: false},
		{goos: "", goarch: "", supported: false},
	}
	for _, test := range tests {
		if got := WindowsKernelSensorProbingSupported(test.goos, test.goarch); got != test.supported {
			t.Errorf("WindowsKernelSensorProbingSupported(%q, %q) = %v, want %v", test.goos, test.goarch, got, test.supported)
		}
	}
	if !WindowsKernelSensorProbingSupported(" Windows ", "AMD64") {
		t.Error("windows/amd64 capability must normalize case and whitespace")
	}
}

type probePlanExpectation struct {
	providers []string
	def       string
}

func planByTarget(plans []ProbePlan, target string) (ProbePlan, bool) {
	for _, plan := range plans {
		if plan.Target == target {
			return plan, true
		}
	}
	return ProbePlan{}, false
}

func assertProbePlans(t *testing.T, platform string, got []ProbePlan, want map[string]probePlanExpectation) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s plans = %#v, want %d targets", platform, got, len(want))
	}
	for target, expected := range want {
		plan, ok := planByTarget(got, target)
		if !ok {
			t.Fatalf("%s missing probe plan for %q: %#v", platform, target, got)
		}
		if !reflect.DeepEqual(plan.Providers, expected.providers) || plan.Default != expected.def {
			t.Fatalf("%s plan[%s] = %#v, want providers=%v default=%q", platform, target, plan, expected.providers, expected.def)
		}
	}
}

func TestSupportedProbePlansByPlatform(t *testing.T) {
	gopsutilTargets := map[string]probePlanExpectation{
		"connection": {providers: []string{"gopsutil"}, def: "gopsutil"},
		"cpu":        {providers: []string{"disabled", "gopsutil"}, def: "gopsutil"},
		"memory":     {providers: []string{"disabled", "gopsutil"}, def: "gopsutil"},
		"disk":       {providers: []string{"disabled", "gopsutil"}, def: "gopsutil"},
		"network":    {providers: []string{"disabled", "gopsutil"}, def: "gopsutil"},
		"gpu":        {providers: []string{"disabled", "wmi"}, def: "wmi"},
	}

	x64 := map[string]probePlanExpectation{}
	for target, expectation := range gopsutilTargets {
		x64[target] = expectation
	}
	// Windows x64 keeps LibreHardwareMonitor as the default fan provider.
	x64["fan"] = probePlanExpectation{providers: []string{"disabled", "librehardwaremonitor"}, def: "librehardwaremonitor"}
	assertProbePlans(t, "windows/amd64", supportedProbePlansFor("windows", "amd64"), x64)

	// Windows ARM64 keeps GPU WMI and the gopsutil targets but must not
	// advertise librehardwaremonitor: end-to-end LHM ARM64 kernel sensor support
	// is not functional there.
	arm64 := map[string]probePlanExpectation{}
	for target, expectation := range gopsutilTargets {
		arm64[target] = expectation
	}
	arm64["fan"] = probePlanExpectation{providers: []string{"disabled"}, def: "disabled"}
	assertProbePlans(t, "windows/arm64", supportedProbePlansFor("windows", "arm64"), arm64)

	// Other non-amd64 Windows architectures degrade the same way.
	arm32 := map[string]probePlanExpectation{}
	for target, expectation := range gopsutilTargets {
		arm32[target] = expectation
	}
	arm32["fan"] = probePlanExpectation{providers: []string{"disabled"}, def: "disabled"}
	assertProbePlans(t, "windows/386", supportedProbePlansFor("windows", "386"), arm32)

	// Linux and macOS probe plans stay byte-for-byte unchanged.
	linux := map[string]probePlanExpectation{
		"connection": {providers: []string{"gopsutil"}, def: "gopsutil"},
		"cpu":        {providers: []string{"disabled", "gopsutil"}, def: "gopsutil"},
		"memory":     {providers: []string{"disabled", "gopsutil"}, def: "gopsutil"},
		"disk":       {providers: []string{"disabled", "gopsutil"}, def: "gopsutil"},
		"network":    {providers: []string{"disabled", "gopsutil"}, def: "gopsutil"},
		"gpu":        {providers: []string{"disabled", "wmi"}, def: "wmi"},
		"fan":        {providers: []string{"disabled", "librehardwaremonitor"}, def: "librehardwaremonitor"},
	}
	assertProbePlans(t, "linux/amd64", supportedProbePlansFor("linux", "amd64"), linux)

	darwin := map[string]probePlanExpectation{
		"connection": {providers: []string{"gopsutil"}, def: "gopsutil"},
		"cpu":        {providers: []string{"disabled", "darwin"}, def: "darwin"},
		"memory":     {providers: []string{"disabled", "darwin"}, def: "darwin"},
		"disk":       {providers: []string{"disabled", "darwin"}, def: "darwin"},
		"network":    {providers: []string{"disabled", "gopsutil"}, def: "gopsutil"},
		"gpu":        {providers: []string{"disabled", "darwin"}, def: "darwin"},
		"fan":        {providers: []string{"disabled", "darwin"}, def: "darwin"},
	}
	assertProbePlans(t, "darwin/arm64", supportedProbePlansFor("darwin", "arm64"), darwin)

	// The host-facing helper must resolve to the pure platform helper.
	if host, pure := SupportedProbePlans(), supportedProbePlansFor(runtime.GOOS, runtime.GOARCH); !reflect.DeepEqual(host, pure) {
		t.Fatalf("SupportedProbePlans() = %#v, want %#v", host, pure)
	}
}

func TestDefaultByPlatform(t *testing.T) {
	x64 := defaultFor("windows", "amd64")
	arm64 := defaultFor("windows", "arm64")

	// Windows x64 keeps the existing fan provider and the shared gopsutil/WMI
	// targets.
	assertDefaultProbe := func(t *testing.T, platform string, config LocalConfig, want map[string]struct {
		provider string
		enabled  bool
	}) {
		t.Helper()
		for target, expected := range want {
			selection := findProbe(config.ProbeSelections, target)
			if selection == nil {
				t.Fatalf("%s missing probe selection for %q: %#v", platform, target, config.ProbeSelections)
			}
			if selection.Provider != expected.provider || selection.Enabled != expected.enabled {
				t.Fatalf("%s selection[%s] = %#v, want provider=%q enabled=%v", platform, target, *selection, expected.provider, expected.enabled)
			}
		}
	}
	baseSelections := map[string]struct {
		provider string
		enabled  bool
	}{
		"cpu":     {provider: "gopsutil", enabled: true},
		"memory":  {provider: "gopsutil", enabled: true},
		"disk":    {provider: "gopsutil", enabled: true},
		"network": {provider: "gopsutil", enabled: true},
		"gpu":     {provider: "wmi", enabled: true},
	}
	x64Selections := map[string]struct {
		provider string
		enabled  bool
	}{}
	for target, expected := range baseSelections {
		x64Selections[target] = expected
	}
	x64Selections["fan"] = struct {
		provider string
		enabled  bool
	}{provider: "librehardwaremonitor", enabled: true}
	assertDefaultProbe(t, "windows/amd64", x64, x64Selections)

	arm64Selections := map[string]struct {
		provider string
		enabled  bool
	}{}
	for target, expected := range baseSelections {
		arm64Selections[target] = expected
	}
	arm64Selections["fan"] = struct {
		provider string
		enabled  bool
	}{provider: "disabled", enabled: false}
	assertDefaultProbe(t, "windows/arm64", arm64, arm64Selections)

	// Everything except the fan selection is identical between x64 and ARM64.
	for _, field := range []string{"ConfigVersion", "Connection", "Sampling", "EnabledDeviceIDs", "InstanceMetricConfig", "CloudSyncEnabled", "DataRecordingEnabled", "AutoRestartCollector", "AutoStartCollector", "EnabledMetrics"} {
		if !reflect.DeepEqual(reflect.ValueOf(x64).FieldByName(field).Interface(), reflect.ValueOf(arm64).FieldByName(field).Interface()) {
			t.Fatalf("windows/arm64 default %s differs from windows/amd64", field)
		}
	}
	if len(x64.ProbeSelections) != len(arm64.ProbeSelections) {
		t.Fatalf("probe selection counts differ: x64=%d arm64=%d", len(x64.ProbeSelections), len(arm64.ProbeSelections))
	}
	if ContainsMetricPrefix(arm64.EnabledMetrics, "fan") {
		t.Fatalf("windows/arm64 default metrics must not advertise fan metrics while fan probing is disabled: %v", arm64.EnabledMetrics)
	}

	// Linux and macOS defaults keep their existing providers.
	linux := defaultFor("linux", "amd64")
	assertDefaultProbe(t, "linux/amd64", linux, map[string]struct {
		provider string
		enabled  bool
	}{
		"cpu":     {provider: "gopsutil", enabled: true},
		"memory":  {provider: "gopsutil", enabled: true},
		"disk":    {provider: "gopsutil", enabled: true},
		"network": {provider: "gopsutil", enabled: true},
		"gpu":     {provider: "disabled", enabled: false},
		"fan":     {provider: "hwmon", enabled: true},
	})
	darwin := defaultFor("darwin", "arm64")
	assertDefaultProbe(t, "darwin/arm64", darwin, map[string]struct {
		provider string
		enabled  bool
	}{
		"cpu":     {provider: "darwin", enabled: true},
		"memory":  {provider: "darwin", enabled: true},
		"disk":    {provider: "darwin", enabled: true},
		"network": {provider: "gopsutil", enabled: true},
		"gpu":     {provider: "darwin", enabled: true},
		"fan":     {provider: "darwin", enabled: true},
	})

	// Default() and ServiceDefaults() must follow the same pure helper on the
	// host platform.
	if got, want := Default(), defaultFor(runtime.GOOS, runtime.GOARCH); !reflect.DeepEqual(got, want) {
		t.Fatalf("Default() = %#v, want defaultFor(host) = %#v", got, want)
	}
	service := ServiceDefaults()
	if !service.AutoStartCollector || !service.DataRecordingEnabled {
		t.Fatalf("ServiceDefaults must enable collection: %+v", service)
	}
}

func TestNormalizeProbeSelectionsValidatesProvidersByArchitecture(t *testing.T) {
	// A config written on/for x64 with librehardwaremonitor must stay valid on
	// Windows x64 (validation uses SupportedProbePlans).
	x64Defaults := defaultFor("windows", "amd64").ProbeSelections
	x64Input := []ProbeSelection{
		{Target: "fan", Provider: "librehardwaremonitor", Enabled: true},
		{Target: "gpu", Provider: "wmi", Enabled: true},
	}
	x64Got := normalizeProbeSelectionsFor(x64Input, x64Defaults, "windows", "amd64")
	x64Fan := findProbe(x64Got, "fan")
	if x64Fan == nil || x64Fan.Provider != "librehardwaremonitor" || !x64Fan.Enabled {
		t.Fatalf("windows/amd64 explicit librehardwaremonitor fan must stay valid, got %#v", x64Fan)
	}
	if !IsProbeSelectionEnabled(x64Got, "fan") {
		t.Fatalf("windows/amd64 fan must remain enabled with librehardwaremonitor: %#v", x64Got)
	}
	if len(x64Got) != len(x64Defaults) {
		t.Fatalf("windows/amd64 normalized selections = %d, want %d (missing defaults appended once)", len(x64Got), len(x64Defaults))
	}

	// On Windows ARM64 the same provider is unsupported: it must not be
	// advertised by the plans and must be repaired to the ARM64 default
	// ("disabled") instead of surviving validation.
	for _, plan := range supportedProbePlansFor("windows", "arm64") {
		for _, provider := range plan.Providers {
			if provider == "librehardwaremonitor" {
				t.Fatalf("windows/arm64 probe plan %s must not advertise librehardwaremonitor: %#v", plan.Target, plan)
			}
		}
		if plan.Default == "librehardwaremonitor" {
			t.Fatalf("windows/arm64 probe plan %s must not default to librehardwaremonitor: %#v", plan.Target, plan)
		}
	}
	arm64Defaults := defaultFor("windows", "arm64").ProbeSelections
	arm64Input := []ProbeSelection{
		{Target: "fan", Provider: "librehardwaremonitor", Enabled: true},
	}
	arm64Got := normalizeProbeSelectionsFor(arm64Input, arm64Defaults, "windows", "arm64")
	arm64Fan := findProbe(arm64Got, "fan")
	if arm64Fan == nil || arm64Fan.Provider != "disabled" || arm64Fan.Enabled {
		t.Fatalf("windows/arm64 unsupported librehardwaremonitor fan must be repaired to {disabled, enabled:false}, got %#v", arm64Fan)
	}
	if IsProbeSelectionEnabled(arm64Got, "fan") {
		t.Fatalf("windows/arm64 fan must not be effectively enabled after repair: %#v", arm64Got)
	}
	if len(arm64Got) != len(arm64Defaults) {
		t.Fatalf("windows/arm64 normalized selections = %d, want %d (missing defaults appended once)", len(arm64Got), len(arm64Defaults))
	}
	// A missing fan selection is filled with the ARM64 default, never LHM.
	arm64Missing := normalizeProbeSelectionsFor(nil, arm64Defaults, "windows", "arm64")
	if fan := findProbe(arm64Missing, "fan"); fan == nil || fan.Provider != "disabled" || fan.Enabled {
		t.Fatalf("windows/arm64 missing fan must default to disabled, got %#v", fan)
	}

	// Linux keeps its existing validation (librehardwaremonitor is still listed
	// by the unchanged Linux probe plan).
	linuxDefaults := defaultFor("linux", "amd64").ProbeSelections
	linuxGot := normalizeProbeSelectionsFor([]ProbeSelection{{Target: "fan", Provider: "librehardwaremonitor", Enabled: true}}, linuxDefaults, "linux", "amd64")
	if fan := findProbe(linuxGot, "fan"); fan == nil || fan.Provider != "librehardwaremonitor" || !fan.Enabled {
		t.Fatalf("linux explicit librehardwaremonitor fan must stay unchanged, got %#v", fan)
	}

	// Windows x64 GPU WMI survives validation; a missing fan gets the x64 LHM
	// default.
	x64Missing := normalizeProbeSelectionsFor(nil, x64Defaults, "windows", "amd64")
	if fan := findProbe(x64Missing, "fan"); fan == nil || fan.Provider != "librehardwaremonitor" || !fan.Enabled {
		t.Fatalf("windows/amd64 missing fan must default to librehardwaremonitor, got %#v", fan)
	}
	// Repairs on x64 still land on a non-disabled provider, so an explicit
	// enabled flag is preserved exactly as before.
	x64Repaired := normalizeProbeSelectionsFor([]ProbeSelection{{Target: "fan", Provider: "bogus", Enabled: true}}, x64Defaults, "windows", "amd64")
	if fan := findProbe(x64Repaired, "fan"); fan == nil || fan.Provider != "librehardwaremonitor" || !fan.Enabled {
		t.Fatalf("windows/amd64 bogus fan provider must repair to enabled librehardwaremonitor, got %#v", fan)
	}
}
