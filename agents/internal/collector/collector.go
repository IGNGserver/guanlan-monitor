package collector

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"device-state-console/agent/internal/agentconfig"
	"device-state-console/agent/internal/macos"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/mem"
	gnet "github.com/shirou/gopsutil/v4/net"
	gprocess "github.com/shirou/gopsutil/v4/process"
)

const (
	defaultNormalIntervalSeconds = 30
	// Hardware metadata, temperatures and sensor backends change slowly. Running
	// the slow collector at the same 30s cadence as the fast counters meant every
	// cycle paid for a stack of PowerShell/netsh/smartctl process spawns; 60s
	// halves that churn with no loss for CPU/memory/disk/network rates, which
	// stay on the fast path.
	defaultSlowIntervalSeconds = 60
	maxSamplingIntervalSeconds = 86400
	// The SYSTEM helper refreshes the privileged sensor cache once per slow
	// interval: 30s made it the most expensive recurring probe on a Windows
	// machine (a PowerShell LHM run twice a minute) while the collector accepts
	// the cache for hardwareSensorCacheMaxAge. One probe per minute keeps every
	// slow cycle supplied from cache and still tolerates one missed cycle.
	hardwareSensorHelperInterval = 60 * time.Second
	// The 2 minute acceptance window tolerates one missed helper cycle without
	// falling back to a per-collector PowerShell probe.
	hardwareSensorCacheMaxAge = 120 * time.Second
	// Upper bound for one slow collection. Every external probe has its own
	// timeout, but they run in sequence; without a global budget a set of
	// individually-timed-out probes can exceed the sampling interval and make
	// the collector run back-to-back. 15s keeps a cycle shorter than the 30s
	// fast interval even in the worst case.
	slowMetricsGlobalBudget = 15 * time.Second
	// TTL for hardware inventory (memory modules, NIC models, disk model/vendor,
	// CPU package topology) that only changes on a hot-plug or reboot.
	hardwareAssetCacheTTL = 10 * time.Minute
	// Floor between inventory refreshes that were brought forward by a device-set
	// change. Protects the cache from a fingerprint that oscillates.
	hardwareAssetMinRefreshInterval = time.Minute
	// TTL for disk temperature/health sensors. Deliberately much shorter than the
	// hardware inventory TTL: unlike a DIMM's speed, a disk's temperature is a
	// live reading the dashboard plots as a trend, so freezing it for ten minutes
	// would visibly flatten that line. Two minutes still halves the smartctl /
	// Get-StorageReliabilityCounter probes while keeping a usable resolution on a
	// quantity whose physical time constant is minutes, not seconds.
	diskSensorCacheTTL = 2 * time.Minute
)

const (
	hardwareSensorHelperTaskName   = "DeviceStateConsoleHardwareSensors"
	defaultHardwareSensorCachePath = `C:\ProgramData\DeviceStateConsole\hardware-sensors.json`
)

const (
	identityQueryTimeout     = 5 * time.Second
	cpuPackagesTimeout       = 4 * time.Second
	hardwareSensorsTimeout   = 8 * time.Second
	networkInterfacesTimeout = 4 * time.Second
	diskUsageTimeout         = 2 * time.Second
)

const (
	logCategoryConfigParse = "config_parse"
	logCategoryConfigRead  = "config_read"
	logCategoryUpload      = "upload"
	logCategoryCPUSlow     = "cpu_slow"
	logCategoryGPUSlow     = "gpu_slow"
	logCategoryDiskSlow    = "disk_slow"
	logCategoryDiskFast    = "disk_fast"
	logCategoryStorageSlow = "storage_slow"
	logCategoryNetworkSlow = "network_slow"
	logCategoryNetworkFast = "network_fast"
)

const (
	defaultPendingMaxBytes    int64 = 64 * 1024 * 1024
	defaultPendingMaxAgeHours       = 24 * 7
)

type collectorIssueError struct {
	category string
	err      error
}

func (e *collectorIssueError) Error() string {
	return e.err.Error()
}

func (e *collectorIssueError) Unwrap() error {
	return e.err
}

func newCollectorIssueError(category string, err error) error {
	if err == nil {
		return nil
	}
	return &collectorIssueError{
		category: category,
		err:      err,
	}
}

var errDiskUsageTimeout = errors.New("disk_usage_timeout")

// allMetricKeys is the shared metric whitelist (agents/internal/agentconfig).
var allMetricKeys = agentconfig.AllMetricKeys

type agentIdentity struct {
	DeviceID string `json:"deviceId"`
	Hostname string `json:"hostname"`
	OS       string `json:"os"`
	Platform string `json:"platform"`
	Arch     string `json:"arch"`
	CPUModel string `json:"cpuModel,omitempty"`
	Version  string `json:"version,omitempty"`
	Channel  string `json:"channel,omitempty"`
}

type memoryStats struct {
	TotalBytes       uint64   `json:"totalBytes"`
	UsedBytes        uint64   `json:"usedBytes"`
	AvailableBytes   uint64   `json:"availableBytes"`
	CachedBytes      uint64   `json:"cachedBytes"`
	CommittedBytes   uint64   `json:"committedBytes"`
	CommitLimitBytes uint64   `json:"commitLimitBytes"`
	SwapTotalBytes   uint64   `json:"swapTotalBytes"`
	SwapUsedBytes    uint64   `json:"swapUsedBytes"`
	SpeedMHz         *float64 `json:"speedMHz,omitempty"`
	SlotCount        *int     `json:"slotCount,omitempty"`
	FormFactor       string   `json:"formFactor,omitempty"`
	// Darwin additions. Compressed is the physical memory the compressor
	// occupies (already inside usedBytes); pressure is the kernel's own level.
	CompressedBytes uint64 `json:"compressedBytes,omitempty"`
	PressureLevel   string `json:"pressureLevel,omitempty"`
	MemoryType      string `json:"memoryType,omitempty"`
}

type systemStats struct {
	ProcessCount  int    `json:"processCount"`
	ThreadCount   int    `json:"threadCount"`
	HandleCount   uint64 `json:"handleCount"`
	UptimeSeconds uint64 `json:"uptimeSeconds,omitempty"`
}

type storageUsage struct {
	TotalBytes uint64 `json:"totalBytes"`
	UsedBytes  uint64 `json:"usedBytes"`
}

type diskDeviceStats struct {
	ID                string               `json:"id"`
	Name              string               `json:"name"`
	MountPoint        string               `json:"mountPoint"`
	FileSystem        string               `json:"filesystem,omitempty"`
	Model             string               `json:"model,omitempty"`
	Vendor            string               `json:"vendor,omitempty"`
	SourceKey         string               `json:"sourceKey,omitempty"`
	PhysicalDevice    string               `json:"physicalDevice,omitempty"`
	TemperatureC      *float64             `json:"temperatureC,omitempty"`
	HealthStatus      string               `json:"healthStatus,omitempty"`
	HealthReason      string               `json:"healthReason,omitempty"`
	HealthPercent     *float64             `json:"healthPercent,omitempty"`
	SmartAttributes   []diskSmartAttribute `json:"smartAttributes,omitempty"`
	ActivePercent     *float64             `json:"activePercent,omitempty"`
	AverageResponseMs *float64             `json:"averageResponseMs,omitempty"`
	InterfaceType     string               `json:"interfaceType,omitempty"`
	TotalBytes        uint64               `json:"totalBytes"`
	UsedBytes         uint64               `json:"usedBytes"`
}

type diskSmartAttribute struct {
	ID        int     `json:"id"`
	Name      string  `json:"name"`
	Value     float64 `json:"value"`
	Threshold float64 `json:"threshold"`
}

type cpuPackageStats struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	SocketIndex  int      `json:"socketIndex"`
	Model        string   `json:"model,omitempty"`
	CoreCount    int      `json:"coreCount,omitempty"`
	LogicalCount int      `json:"logicalCount,omitempty"`
	L3CacheBytes uint64   `json:"l3CacheBytes,omitempty"`
	FrequencyMHz *float64 `json:"frequencyMHz,omitempty"`
	UsagePercent *float64 `json:"usagePercent,omitempty"`
	TemperatureC *float64 `json:"temperatureC,omitempty"`
	// Heterogeneous core clusters (Apple performance/efficiency levels).
	L2CacheBytes uint64            `json:"l2CacheBytes,omitempty"`
	Clusters     []cpuClusterStats `json:"clusters,omitempty"`
}

type cpuClusterStats struct {
	Name         string   `json:"name"`
	CoreCount    int      `json:"coreCount"`
	LogicalCount int      `json:"logicalCount,omitempty"`
	L2CacheBytes uint64   `json:"l2CacheBytes,omitempty"`
	L3CacheBytes uint64   `json:"l3CacheBytes,omitempty"`
	FrequencyMHz *float64 `json:"frequencyMHz,omitempty"`
}

type rateStats struct {
	ReadBytesPerSec   float64              `json:"readBytesPerSec"`
	WriteBytesPerSec  float64              `json:"writeBytesPerSec"`
	ActivePercent     float64              `json:"activePercent,omitempty"`
	AverageResponseMs float64              `json:"averageResponseMs,omitempty"`
	Instances         map[string]rateStats `json:"instances,omitempty"`
}

type networkTrafficStats struct {
	RxBytesPerSec float64                        `json:"rxBytesPerSec"`
	TxBytesPerSec float64                        `json:"txBytesPerSec"`
	TotalRxBytes  uint64                         `json:"totalRxBytes"`
	TotalTxBytes  uint64                         `json:"totalTxBytes"`
	Instances     map[string]networkTrafficStats `json:"-"`
}

type networkInterfaceStats struct {
	ID                    string   `json:"id"`
	Name                  string   `json:"name"`
	Model                 string   `json:"model,omitempty"`
	MacAddress            string   `json:"macAddress,omitempty"`
	IPv4                  []string `json:"ipv4,omitempty"`
	IPv6                  []string `json:"ipv6,omitempty"`
	RxBytesPerSec         float64  `json:"rxBytesPerSec,omitempty"`
	TxBytesPerSec         float64  `json:"txBytesPerSec,omitempty"`
	TotalRxBytes          uint64   `json:"totalRxBytes,omitempty"`
	TotalTxBytes          uint64   `json:"totalTxBytes,omitempty"`
	LinkSpeedMbps         *float64 `json:"linkSpeedMbps,omitempty"`
	ConnectionType        string   `json:"connectionType,omitempty"`
	SignalStrengthPercent *float64 `json:"signalStrengthPercent,omitempty"`
	RSSIdBm               *float64 `json:"rssiDbm,omitempty"`
	NoiseDbm              *float64 `json:"noiseDbm,omitempty"`
}

// gpuEngineStats mirrors macos.EngineUtilization in the wire schema. Percent
// values are 0-100; a nil engine is absent, never zero.
type gpuEngineStats struct {
	OverallPercent  *float64 `json:"overallPercent,omitempty"`
	GraphicsPercent *float64 `json:"graphicsPercent,omitempty"`
	MediaPercent    *float64 `json:"mediaPercent,omitempty"`
	ComputePercent  *float64 `json:"computePercent,omitempty"`
	DMAPercent      *float64 `json:"dmaPercent,omitempty"`
}

// machineProfile records what kind of Mac this is, so an unavailable metric
// can say "this virtual machine has no SMC sensors" instead of the generic
// "counter source unreadable".
type machineProfile struct {
	VirtualMachine        bool     `json:"virtualMachine"`
	VirtualizationSignals []string `json:"virtualizationSignals,omitempty"`
	AppleSilicon          bool     `json:"appleSilicon,omitempty"`
	SMCKeys               int      `json:"smcKeys"`
	SMCTemperatureSensors int      `json:"smcTemperatureSensors"`
	SMCFans               int      `json:"smcFans"`
}

type gpuDeviceStats struct {
	ID                       string   `json:"id"`
	Name                     string   `json:"name"`
	UtilizationPercent       float64  `json:"utilizationPercent"`
	EncodeUtilizationPercent *float64 `json:"encodeUtilizationPercent,omitempty"`
	DecodeUtilizationPercent *float64 `json:"decodeUtilizationPercent,omitempty"`
	FrequencyMHz             *float64 `json:"frequencyMHz,omitempty"`
	Integrated               bool     `json:"integrated,omitempty"`
	MemoryKind               string   `json:"memoryKind,omitempty"`
	MemoryUsedBytes          uint64   `json:"memoryUsedBytes"`
	MemoryTotalBytes         uint64   `json:"memoryTotalBytes"`
	TemperatureC             *float64 `json:"temperatureC,omitempty"`
	TemperatureSource        string   `json:"temperatureSource,omitempty"`
	DriverVersion            string   `json:"driverVersion,omitempty"`
	// Board telemetry published by discrete drivers. A GPU fan is a different
	// physical fan from the SMC system fans, so it is reported on the GPU and
	// only promoted into fans[] when the machine has no SMC fans at all.
	FanRPM     *int     `json:"fanRpm,omitempty"`
	FanPercent *float64 `json:"fanPercent,omitempty"`
	// EngineUtilization is the driver's physical engine busy ratio (IOReport
	// Internal Statistics on AMD). Media is encode+decode combined.
	Engines             *gpuEngineStats `json:"engines,omitempty"`
	utilizationObserved bool            `json:"-"`
	memoryObserved      bool            `json:"-"`
}

type fanSensorStats struct {
	ID                 string   `json:"id"`
	Label              string   `json:"label"`
	Interface          string   `json:"interface"`
	RPM                int      `json:"rpm"`
	RPMStatus          string   `json:"rpmStatus,omitempty"`
	ControlMode        string   `json:"controlMode,omitempty"`
	TargetTemperatureC *float64 `json:"targetTemperatureC,omitempty"`
	MinPWMPercent      *float64 `json:"minPwmPercent,omitempty"`
	MaxPWMPercent      *float64 `json:"maxPwmPercent,omitempty"`
	ChannelState       string   `json:"channelState,omitempty"`
	Note               string   `json:"note,omitempty"`
}

type temperatureSensorReading struct {
	ID           string   `json:"id"`
	Source       string   `json:"source"`
	Backend      string   `json:"backend,omitempty"`
	Hardware     string   `json:"hardware,omitempty"`
	HardwareType string   `json:"hardwareType,omitempty"`
	InstanceID   string   `json:"instanceId,omitempty"`
	Path         string   `json:"path,omitempty"`
	RawName      string   `json:"rawName"`
	DisplayName  string   `json:"displayName,omitempty"`
	Role         string   `json:"role"`
	CurrentC     *float64 `json:"currentC,omitempty"`
	ObservedAt   string   `json:"observedAt,omitempty"`
	HighC        *float64 `json:"highC,omitempty"`
	CriticalC    *float64 `json:"criticalC,omitempty"`
	EmergencyC   *float64 `json:"emergencyC,omitempty"`
	Alarm        *bool    `json:"alarm,omitempty"`
	Status       string   `json:"status"`
	Confidence   string   `json:"confidence"`
	Note         string   `json:"note,omitempty"`
}

type sensorBackendStatus struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail,omitempty"`
}

type metricsPayload struct {
	SampleID                string        `json:"sampleId,omitempty"`
	InventoryHash           string        `json:"inventoryHash,omitempty"`
	InventoryOmitted        bool          `json:"inventoryOmitted,omitempty"`
	Identity                agentIdentity `json:"identity"`
	Timestamp               string        `json:"timestamp"`
	HeartbeatAt             string        `json:"heartbeatAt"`
	HardwareSampledAt       string        `json:"hardwareSampledAt,omitempty"`
	CPUTemperatureSampledAt string        `json:"cpuTemperatureSampledAt,omitempty"`
	System                  systemStats   `json:"system"`
	CPUUsagePercent         float64       `json:"cpuUsagePercent"`
	CPUFrequencyMHz         *float64      `json:"cpuFrequencyMHz,omitempty"`
	// CPUFrequencySource distinguishes the unprivileged residency average from
	// the root powermetrics average; it is provenance, not telemetry.
	CPUFrequencySource  string                     `json:"-"`
	CPUBaseFrequencyMHz *float64                   `json:"cpuBaseFrequencyMHz,omitempty"`
	CPUTemperatureC     *float64                   `json:"cpuTemperatureC,omitempty"`
	CPUPackages         []cpuPackageStats          `json:"cpuPackages,omitempty"`
	Memory              memoryStats                `json:"memory"`
	DiskUsage           storageUsage               `json:"diskUsage"`
	Disks               []diskDeviceStats          `json:"disks,omitempty"`
	StoragePools        []storagePoolStats         `json:"storagePools,omitempty"`
	DiskRate            rateStats                  `json:"diskRate"`
	NetworkRate         networkTrafficStats        `json:"networkRate"`
	NetworkIfaces       []networkInterfaceStats    `json:"networkInterfaces,omitempty"`
	GPUs                []gpuDeviceStats           `json:"gpus"`
	Fans                []fanSensorStats           `json:"fans"`
	TemperatureSensors  []temperatureSensorReading `json:"temperatureSensors,omitempty"`
	SensorBackends      []sensorBackendStatus      `json:"sensorBackends,omitempty"`
	Machine             *machineProfile            `json:"machine,omitempty"`
	UnavailableMetrics  []string                   `json:"unavailableMetrics,omitempty"`
	MetricQuality       map[string]metricQuality   `json:"metricQuality,omitempty"`
	// External probe processes started during this cycle, by executable, and the
	// wall time of the last slow collection. Optional and additive: it makes the
	// collector's own process churn an observable number for the performance job
	// instead of something only visible in a process monitor.
	ProbeSpawns    map[string]int        `json:"probeSpawns,omitempty"`
	CollectorStats *collectorStatsReport `json:"collectorStats,omitempty"`
	// Optional observations outside the metric whitelist. They are omitted
	// when the machine has no source, so older Hubs pass them through and
	// existing per-device metric selections are unaffected.
	Power   *powerStats   `json:"power,omitempty"`
	Battery *batteryStats `json:"battery,omitempty"`
	Thermal *thermalStats `json:"thermal,omitempty"`
}

// collectorStatsReport is the cumulative, self-observed cost of the collector.
type collectorStatsReport struct {
	SlowRuns       int64 `json:"slowRuns"`
	SlowOverruns   int64 `json:"slowOverruns"`
	LastSlowMillis int64 `json:"lastSlowMillis"`
}

// The configuration sub-schema lives in agents/internal/agentconfig so the
// collector, the backend and the helper commands cannot drift apart. The file
// view below stays pointer-typed because the collector must tell "key absent"
// apart from "key explicitly empty".
type (
	agentConnectionConfig = agentconfig.Connection
	agentSamplingConfig   = agentconfig.Sampling
	agentProbeSelection   = agentconfig.ProbeSelection
)

type agentConfigFile struct {
	Connection           agentConnectionConfig `json:"connection"`
	Sampling             agentSamplingConfig   `json:"sampling"`
	EnabledMetrics       *[]string             `json:"enabledMetrics"`
	EnabledDeviceIDs     map[string][]string   `json:"enabledDeviceIds"`
	InstanceMetricConfig map[string][]string   `json:"instanceMetricConfig"`
	ProbeSelections      []agentProbeSelection `json:"probeSelections"`
	CloudSyncEnabled     *bool                 `json:"cloudSyncEnabled"`
	DataRecordingEnabled *bool                 `json:"dataRecordingEnabled"`
}

type agentRuntimeConfig struct {
	Connection           agentConnectionConfig
	Sampling             agentSamplingConfig
	EnabledMetrics       []string
	EnabledDeviceIDs     map[string][]string
	InstanceMetricConfig map[string][]string
	ProbeSelections      []agentProbeSelection
	CloudSyncEnabled     bool
	DataRecordingEnabled bool
}

type cpuSnapshot struct {
	idle  float64
	total float64
}

type cpuTimesSample struct {
	aggregate cpuSnapshot
	packages  map[string]cpuSnapshot
}

type cpuPackageRuntimeMetrics struct {
	usagePercent *float64
	frequencyMHz *float64
	temperatureC *float64
}

type cpuRuntimeMetrics struct {
	packages              map[string]cpuPackageRuntimeMetrics
	aggregateFrequencyMHz *float64
	aggregateTemperatureC *float64
	linuxDynamic          bool
}

type ioSnapshot struct {
	read      uint64
	write     uint64
	rx        uint64
	tx        uint64
	diskByKey map[string]rateSnapshot
	netByKey  map[string]netSnapshot
	at        time.Time
}

type rateSnapshot struct {
	read       uint64
	write      uint64
	readTime   uint64
	writeTime  uint64
	ioTime     uint64
	readCount  uint64
	writeCount uint64
}

type netSnapshot struct {
	rx uint64
	tx uint64
}

type networkHardwareMetadata struct {
	Model                 string
	LinkSpeedMbps         *float64
	ConnectionType        string
	SignalStrengthPercent *float64
	RSSIdBm               *float64
	NoiseDbm              *float64
}

type diskHardwareMetadata struct {
	Model          string
	Vendor         string
	InterfaceType  string
	TemperatureC   *float64
	PhysicalDevice string
	DiskNumber     int
}

type diskSensorMetadata struct {
	TemperatureC       *float64
	TemperatureSensors []temperatureSensorReading
	HealthStatus       string
	HealthReason       string
	HealthPercent      *float64
	SmartAttributes    []diskSmartAttribute
}

type windowsHardwareMetadata struct {
	MemorySpeedMHz   *float64
	MemorySlotCount  *int
	MemoryFormFactor string
	GpuDrivers       map[string]string
	Networks         map[string]networkHardwareMetadata
	DiskInterfaces   map[string]string
	DiskMetadata     map[string]diskHardwareMetadata
}

type slowMetrics struct {
	machine                 *machineProfile
	power                   *powerStats
	battery                 *batteryStats
	thermal                 *thermalStats
	memoryType              string
	collectedAt             time.Time
	hardwareSampledAt       time.Time
	cpuCollected            bool
	diskCollected           bool
	storagePoolCollected    bool
	networkCollected        bool
	hardwareCollected       bool
	cpuFrequencyMHz         *float64
	cpuFrequencySource      string
	cpuNominalFrequencyMHz  *float64
	cpuTemperatureC         *float64
	cpuTemperatureSampledAt string
	memorySpeedMHz          *float64
	memorySlotCount         *int
	memoryFormFactor        string
	cpuPackages             []cpuPackageStats
	diskUsage               storageUsage
	disks                   []diskDeviceStats
	storagePools            []storagePoolStats
	networkInterfaces       []networkInterfaceStats
	gpus                    []gpuDeviceStats
	gpuDrivers              map[string]string
	networkMetadata         map[string]networkHardwareMetadata
	diskInterfaces          map[string]string
	diskMetadata            map[string]diskHardwareMetadata
	diskSensorMetadata      map[string]diskSensorMetadata
	fans                    []fanSensorStats
	sensorBackends          []sensorBackendStatus
	temperatureSensors      []temperatureSensorReading
}

type agentState struct {
	asyncSlow               bool
	slowPending             bool
	nextSlowAt              time.Time
	slowResults             chan slowCollectionOutcome
	slowCollector           func(hardwareAssetCache, collectionPlan) slowCollectionOutcome
	baseIdentity            agentIdentity
	configPath              string
	client                  *http.Client
	hubSession              *hubSessionState
	lastCPU                 cpuSnapshot
	hasLastCPU              bool
	lastCPUByPackage        map[string]cpuSnapshot
	currentCPUUsage         map[string]*float64
	lastDiskIO              *ioSnapshot
	lastNetIO               *ioSnapshot
	cpuUsageObserved        bool
	diskCountersObserved    bool
	networkCountersObserved bool
	networkRatesObserved    bool
	lastSlow                slowMetrics
	hasSlow                 bool
	// System overview counters are refreshed on the slow cadence. Enumerating
	// every process and its file descriptors is the most expensive fast-path
	// step on Linux; Windows reads the same numbers from one syscall and keeps
	// the per-cycle refresh.
	lastSystem   systemStats
	lastSystemAt time.Time
	currentCfg   agentRuntimeConfig
	hasConfig    bool
	config       *configSource
	// Slow-changing hardware inventory, refreshed on a TTL instead of every slow
	// cycle. Populated without any environment probe on platforms that do not
	// expose one, so the collector never spawns a process just to fill it.
	assets hardwareAssetCache
	// Wall-clock accounting for the slow collector, exported so a regression in
	// probe cost is visible instead of inferred.
	slowStats slowCollectionStats
}

// hardwareAssetCache holds hardware inventory that only changes on a hot-plug
// or reboot. It is refreshed on a TTL so a steady-state cycle does not re-query
// memory module speeds, NIC models and disk model/vendor every 60 seconds.
//
// The GPU adapter records ride along because the same PowerShell inventory query
// produces them: they are what the LHM snapshot alignment, the adapter fallback
// and the GPU performance fallback all need, and querying them separately cost
// three extra process spawns per cycle.
type hardwareAssetCache struct {
	collectedAt time.Time
	metadata    windowsHardwareMetadata
	gpuAdapters []windowsGPUAdapterRecord
	// linuxMemory is the dmidecode-derived memory speed/slot/form-factor triple.
	// Memory module speeds are fixed for the lifetime of a boot (no hot-plug
	// DIMMs on any supported machine), so this is the same class of inventory as
	// the Windows metadata: worth a TTL to avoid a root-only process per cycle.
	linuxMemory *linuxMemoryMetadata
	// diskSensors caches the disk temperature/health metadata on its own, much
	// shorter TTL; see diskSensorCacheTTL.
	diskSensors            map[string]diskSensorMetadata
	diskSensorsCollectedAt time.Time
	// linuxDiskTemperatures caches the smartctl -A fallback for disks without an
	// hwmon temperature on the same TTL as the other disk sensors. Without the
	// cache it spawned smartctl for every physical disk on every slow cycle.
	linuxDiskTemperatures map[string]*float64
	// windowsCPUFallback is the Win32_Processor projection used to fill L3
	// cache sizes that gopsutil cannot read. L3 is fixed for the lifetime of
	// the machine, so it is refreshed with the rest of the Windows inventory
	// instead of spawning PowerShell on every slow cycle.
	windowsCPUFallback   []cpuPackageStats
	referenceDeviceCount int
	// darwinMemory is the system_profiler module inventory, refreshed on the
	// same TTL as the other platforms' memory inventory.
	darwinMemory *darwinMemoryMetadata
	// darwinDisplays is the per-display inventory. It is the only source for
	// installed VRAM, which the accelerator's PerformanceStatistics does not
	// publish. Refreshed with the rest of the Darwin inventory.
	darwinDisplays []macos.DisplayProfile
	// darwinKexts maps graphics kext bundle identifiers to versions; macOS has
	// no vendor driver version, so this is what "driver version" means here.
	darwinKexts map[string]string
}

// linuxMemoryMetadata is the static memory inventory dmidecode reports.
type linuxMemoryMetadata struct {
	speedMHz   *float64
	slotCount  *int
	formFactor string
}

// expiredFor reports whether the cached inventory is older than ttl. A zero
// collectedAt is always expired, so the first cycle fills the cache.
func (c hardwareAssetCache) expiredFor(ttl time.Duration) bool {
	return c.collectedAt.IsZero() || time.Since(c.collectedAt) >= ttl
}

// diskSensorsExpired reports whether the cached disk sensors need a re-read.
func (c hardwareAssetCache) diskSensorsExpired() bool {
	return c.diskSensorsCollectedAt.IsZero() || time.Since(c.diskSensorsCollectedAt) >= diskSensorCacheTTL
}

// deviceReferenceCount is a cheap fingerprint of the hot-pluggable device set:
// the number of disks and network interfaces the slow collector just saw. A
// change means the cached inventory may be stale, so it is dropped early.
//
// GPUs are deliberately excluded. Their detection goes through LHM/WMI and can
// legitimately return a different count between cycles on a machine with a
// virtual or flaky adapter, and a fingerprint that oscillates would invalidate
// the cache every cycle and reintroduce the probe storm this cache removes. An
// eGPU appearing is left to the TTL.
func deviceReferenceCount(metrics slowMetrics) int {
	return len(metrics.disks) + len(metrics.networkInterfaces)
}

// slowCollectionStats records how long a slow collection took and how often it
// ran past its budget. They are cheap in-process counters, exported into the
// metrics payload so "the collector got slower" is measurable.
type slowCollectionStats struct {
	runs       int64
	overruns   int64
	lastMillis int64
}

// probeSpawnCounts counts external probe processes started since the last time
// the collector took a reading. The collection loop is a single goroutine, but
// the counters are still mutex-guarded so a future parallel probe cannot race
// the metrics payload.
var (
	probeSpawnMu     sync.Mutex
	probeSpawnCounts = map[string]int{}
)

// recordProbeSpawn counts one external probe process. The name is normalized so
// the platform extension cannot split one executable into two counters: Windows
// PowerShell arrives as both `powershell` (through runWindowsPowerShell) and
// `powershell.exe` (through the generic runner), which made the breakdown read
// as two processes.
func recordProbeSpawn(name string) {
	normalized := normalizeProbeName(name)
	if normalized == "" {
		return
	}
	probeSpawnMu.Lock()
	if probeSpawnCounts == nil {
		probeSpawnCounts = map[string]int{}
	}
	probeSpawnCounts[normalized]++
	probeSpawnMu.Unlock()
}

func normalizeProbeName(name string) string {
	trimmed := strings.ToLower(strings.TrimSpace(name))
	// Callers pass a bare executable name, but trim a path defensively. Both
	// separators are handled because the collector runs on Windows and the
	// counters are also exercised by host-platform tests.
	if index := strings.LastIndexAny(trimmed, `/\`); index >= 0 {
		trimmed = trimmed[index+1:]
	}
	return strings.TrimSuffix(trimmed, ".exe")
}

// takeProbeSpawnCounts returns the spawns accumulated since the previous call
// and resets the counters. Reporting per-cycle counts keeps the payload small
// and lets an observer sum them over a minute to get spawns/min.
func takeProbeSpawnCounts() map[string]int {
	probeSpawnMu.Lock()
	defer probeSpawnMu.Unlock()
	if len(probeSpawnCounts) == 0 {
		return nil
	}
	counts := probeSpawnCounts
	probeSpawnCounts = map[string]int{}
	return counts
}

type pendingSample struct {
	ID        string         `json:"id"`
	ServerURL string         `json:"serverUrl"`
	SampledAt string         `json:"sampledAt"`
	Payload   metricsPayload `json:"payload"`
}

type pendingStateFile struct {
	PendingCount    int    `json:"pendingCount"`
	PendingBytes    int64  `json:"pendingBytes"`
	OldestSampledAt string `json:"oldestSampledAt,omitempty"`
	UpdatedAt       string `json:"updatedAt"`
	LastUploadError string `json:"lastUploadError,omitempty"`
	// Fingerprint of the JSONL spool these counts were computed from, so the
	// desktop backend can trust the cache without rescanning the spool.
	SpoolSize    int64 `json:"spoolSize,omitempty"`
	SpoolModTime int64 `json:"spoolModTime,omitempty"`
}

type pendingStore struct {
	path           string
	statePath      string
	maxBytes       int64
	maxAge         time.Duration
	lastUploadErr  string
	stateSynced    bool
	knownEmpty     bool
	lastWrittenErr string
}

func Main(args []string) {
	if len(args) > 1 {
		switch args[1] {
		case "version":
			fmt.Printf("%s (%s)\n", BuildVersion, BuildChannel)
			return
		case "update":
			if err := runUpdateCommand(args[2:]); err != nil {
				log.Printf("update failed: %v", err)
				os.Exit(1)
			}
			return
		case "hardware-sensor-helper":
			ApplyHeadlessMemoryTuning()
			if err := runHardwareSensorHelper(args[2:]); err != nil {
				log.Printf("hardware sensor helper failed: %v", err)
				os.Exit(1)
			}
			return
		case "hardware-sensor-probe":
			if err := runHardwareSensorProbe(); err != nil {
				log.Printf("hardware sensor probe failed: %v", err)
				os.Exit(1)
			}
			return
		case "install-hardware-helper":
			if err := installHardwareSensorHelper(); err != nil {
				log.Printf("install hardware sensor helper failed: %v", err)
				os.Exit(1)
			}
			return
		case "uninstall-hardware-helper":
			if err := uninstallHardwareSensorHelper(); err != nil {
				log.Printf("uninstall hardware sensor helper failed: %v", err)
				os.Exit(1)
			}
			return
		}
	}
	ApplyHeadlessMemoryTuning()
	defer closeWindowsHardwareWorker()

	defaultConnection := agentConnectionConfig{
		ServerURL: env("DSC_SERVER_URL", "http://127.0.0.1:38472"),
		Secret:    env("DSC_AGENT_SECRET", "replace-me-agent-secret"),
		DeviceID:  env("DSC_DEVICE_ID", ""),
		Hostname:  env("DSC_HOSTNAME", ""),
	}
	if defaultConnection.DeviceID == "" {
		name, _ := os.Hostname()
		defaultConnection.DeviceID = name
	}

	baseIdentity, err := buildIdentity(defaultConnection.DeviceID, defaultConnection.Hostname)
	if err != nil {
		log.Fatalf("build identity: %v", err)
	}

	state := &agentState{
		asyncSlow:    true,
		baseIdentity: baseIdentity,
		configPath:   env("DSC_AGENT_CONFIG_FILE", ""),
		client:       newAgentHTTPClient(),
		hubSession:   newHubSessionState(),
	}
	pending := newPendingStore(state.configPath)
	runContext, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	defaultConfig := newDefaultRuntimeConfig(defaultConnection)
	var stateMu sync.Mutex
	startLiveClient(runContext, state, &stateMu, defaultConfig, filepath.Dir(pending.path))
	log.Printf("go agent v%s started for %s -> %s", BuildVersion, baseIdentity.DeviceID, defaultConnection.ServerURL)

	for {
		cycleStartedAt := time.Now()
		stateMu.Lock()
		cfg := state.loadRuntimeConfig(defaultConfig)
		stateMu.Unlock()
		if !cfg.DataRecordingEnabled {
			log.Printf("data recording is disabled; collector remains unregistered")
			if !waitForNextCycle(runContext.Done(), time.Duration(cfg.currentUploadIntervalSeconds())*time.Second) {
				pending.close()
				return
			}
			continue
		}
		if !cfg.CloudSyncEnabled {
			log.Printf("cloud sync is disabled; collector upload loop is paused")
			if !waitForNextCycle(runContext.Done(), time.Duration(cfg.currentUploadIntervalSeconds())*time.Second) {
				pending.close()
				return
			}
			continue
		}
		stateMu.Lock()
		payload, sampleErr := freezeMetricsPayload(state.collectPayload(cfg))
		stateMu.Unlock()
		if sampleErr != nil {
			logCategoryf(logCategoryUpload, "sample serialization failed; skipping invalid sample")
			if !waitForNextCycle(runContext.Done(), time.Duration(cfg.currentUploadIntervalSeconds())*time.Second) {
				pending.close()
				return
			}
			continue
		}
		if err := pending.drain(runContext, state.client, cfg.Connection.ServerURL, cfg.Connection.Secret); err != nil {
			logCategoryf(logCategoryUpload, "pending upload drain stopped: %v", err)
		}
		if err := postMetricsWithSession(runContext, state.client, state.hubSession, cfg.Connection.ServerURL, cfg.Connection.Secret, payload); err != nil {
			pending.lastUploadErr = err.Error()
			if enqueueErr := pending.enqueue(pendingSample{
				ID:        payload.SampleID,
				ServerURL: cfg.Connection.ServerURL,
				SampledAt: payload.Timestamp,
				Payload:   payload,
			}); enqueueErr != nil {
				logCategoryf(logCategoryUpload, "upload failed and pending spool write failed: %v", enqueueErr)
			} else {
				logCategoryf(logCategoryUpload, "upload failed; sample persisted for replay: %v", err)
			}
		} else {
			pending.recordHealthyUpload()
			log.Printf("uploaded metrics at %s", payload.Timestamp)
		}

		nextCycleAt := cycleStartedAt.Add(time.Duration(cfg.currentUploadIntervalSeconds()) * time.Second)
		if sleepDuration := time.Until(nextCycleAt); sleepDuration > 0 && !waitForNextCycle(runContext.Done(), sleepDuration) {
			pending.close()
			return
		}
	}
}

func waitForNextCycle(stop <-chan struct{}, duration time.Duration) bool {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-stop:
		log.Printf("shutdown requested; stopping new samples")
		return false
	}
}

func newPendingStore(configPath string) *pendingStore {
	return newPendingStoreWithExplicitPath(configPath, "")
}

func newPendingStoreWithExplicitPath(configPath, explicitPendingPath string) *pendingStore {
	pendingPath := strings.TrimSpace(explicitPendingPath)
	if pendingPath == "" {
		pendingPath = strings.TrimSpace(env("DSC_AGENT_PENDING_FILE", ""))
	}
	if pendingPath == "" && strings.TrimSpace(configPath) != "" {
		pendingPath = configPath + ".pending.jsonl"
	}
	if pendingPath == "" {
		dataRoot, err := os.UserConfigDir()
		if err != nil || strings.TrimSpace(dataRoot) == "" {
			dataRoot = "."
		}
		pendingPath = filepath.Join(dataRoot, "device-state-console", "agent-pending.jsonl")
	}
	if !filepath.IsAbs(pendingPath) && strings.TrimSpace(configPath) != "" {
		pendingPath = filepath.Join(filepath.Dir(configPath), pendingPath)
	}
	maxBytes := parsePositiveInt64Env("DSC_AGENT_PENDING_MAX_BYTES", defaultPendingMaxBytes)
	maxAgeHours := parsePositiveInt64Env("DSC_AGENT_PENDING_MAX_AGE_HOURS", defaultPendingMaxAgeHours)
	store := &pendingStore{
		path:      pendingPath,
		statePath: pendingPath + ".state.json",
		maxBytes:  maxBytes,
		maxAge:    time.Duration(maxAgeHours) * time.Hour,
	}
	store.writeState()
	return store
}

func parsePositiveInt64Env(key string, fallback int64) int64 {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed <= 0 {
		return fallback
	}
	return parsed
}

func (s *pendingStore) close() {
	if !s.stateSynced || !s.knownEmpty || s.lastWrittenErr != s.lastUploadErr {
		s.writeState()
	}
}

func (s *pendingStore) recordHealthyUpload() {
	s.lastUploadErr = ""
	if !s.stateSynced || !s.knownEmpty || s.lastWrittenErr != "" {
		s.writeState()
	}
}

func (s *pendingStore) enqueue(sample pendingSample) error {
	if sample.ID == "" {
		sample.ID = sampleID(sample.Payload)
	}
	if sample.SampledAt == "" {
		sample.SampledAt = sample.Payload.Timestamp
	}
	entries, err := s.readEntries()
	if err != nil {
		return err
	}
	entries = s.prune(entries, time.Now().UTC())
	for _, existing := range entries {
		if existing.ID == sample.ID {
			if err := s.writeEntries(entries); err != nil {
				return err
			}
			s.writeState()
			return nil
		}
	}
	entries = append(entries, sample)
	s.sortEntries(entries)
	entries = s.fit(entries)
	if err := s.writeEntries(entries); err != nil {
		return err
	}
	s.writeState()
	return nil
}

func (s *pendingStore) drain(ctx context.Context, client *http.Client, currentServerURL, secret string) error {
	if s.knownEmpty {
		if _, statErr := os.Stat(s.path); os.IsNotExist(statErr) {
			return nil
		}
	}
	entries, err := s.readEntries()
	if err != nil {
		return err
	}
	if len(entries) == 0 {
		s.knownEmpty = true
		if _, statErr := os.Stat(s.path); statErr == nil {
			_ = os.Remove(s.path)
			s.writeState()
		}
		return nil
	}
	entries = s.prune(entries, time.Now().UTC())
	s.sortEntries(entries)
	replayURL := strings.TrimSpace(currentServerURL)
	for index, entry := range entries {
		serverURL := replayURL
		if serverURL == "" {
			serverURL = strings.TrimSpace(entry.ServerURL)
		}
		if serverURL == "" {
			return fmt.Errorf("pending sample %s has no server URL", entry.ID)
		}
		// A queued sample may have been created before the user changed the
		// Hub address. Replay it against the current endpoint instead of
		// permanently blocking the queue on the retired endpoint.
		entries[index].ServerURL = serverURL
		if err := postMetricsContext(ctx, client, serverURL, secret, entry.Payload); err != nil {
			if isPermanentPayloadError(err) {
				logCategoryf(logCategoryUpload, "dropping permanently invalid pending sample %s: %v", entry.ID, err)
				continue
			}
			s.lastUploadErr = err.Error()
			remaining := append([]pendingSample(nil), entries[index:]...)
			if writeErr := s.writeEntries(remaining); writeErr != nil {
				return fmt.Errorf("replay failed: %w; spool rewrite failed: %v", err, writeErr)
			}
			s.writeState()
			return err
		}
	}
	s.lastUploadErr = ""
	if err := s.writeEntries(nil); err != nil {
		return err
	}
	s.writeState()
	return nil
}

func (s *pendingStore) readEntries() ([]pendingSample, error) {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	entries := make([]pendingSample, 0)
	for _, line := range bytes.Split(raw, []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		var entry pendingSample
		if err := json.Unmarshal(line, &entry); err != nil {
			logCategoryf(logCategoryUpload, "ignoring malformed pending sample: %v", err)
			continue
		}
		if entry.Payload.SampleID == "" {
			entry.Payload.SampleID = entry.ID
		}
		entry.Payload = sanitizePendingPayload(entry.Payload)
		if entry.ID == "" {
			entry.ID = sampleID(entry.Payload)
		}
		if entry.SampledAt == "" {
			entry.SampledAt = entry.Payload.Timestamp
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

// Normalize hardware sensor identifiers and clear invalid readings before a
// sample is sent or replayed so one malformed sensor cannot reject telemetry.
func sanitizePendingPayload(payload metricsPayload) metricsPayload {
	for index := range payload.TemperatureSensors {
		sensor := &payload.TemperatureSensors[index]
		sensor.ID = limitTelemetryIdentifier(sensor.ID)
		if sensor.CurrentC == nil {
			continue
		}
		value := *sensor.CurrentC
		if !isValidHardwareTemperature(value) ||
			(sensor.Status == "invalid" && isLikelyUnwiredTemperature(sensor.HardwareType, sensor.RawName, value)) {
			sensor.CurrentC = nil
		}
	}
	return payload
}

const maxTelemetryIdentifierLength = 128

// Keep hardware-derived IDs within the Hub's identifier limit without losing
// stable uniqueness when a device path or hardware instance name is long.
func limitTelemetryIdentifier(value string) string {
	value = strings.ToValidUTF8(value, "-")
	if len(value) <= maxTelemetryIdentifierLength {
		return value
	}

	digest := sha256.Sum256([]byte(value))
	suffix := "-" + hex.EncodeToString(digest[:12])
	prefixLength := maxTelemetryIdentifierLength - len(suffix)
	for prefixLength > 0 && !utf8.ValidString(value[:prefixLength]) {
		prefixLength--
	}
	return value[:prefixLength] + suffix
}

func (s *pendingStore) prune(entries []pendingSample, now time.Time) []pendingSample {
	seen := map[string]struct{}{}
	result := make([]pendingSample, 0, len(entries))
	for _, entry := range entries {
		if entry.ID == "" {
			entry.ID = sampleID(entry.Payload)
		}
		if _, exists := seen[entry.ID]; exists {
			continue
		}
		seen[entry.ID] = struct{}{}
		if sampledAt, err := time.Parse(time.RFC3339, entry.SampledAt); err == nil && now.Sub(sampledAt) > s.maxAge {
			continue
		}
		result = append(result, entry)
	}
	return result
}

func (s *pendingStore) fit(entries []pendingSample) []pendingSample {
	if s.maxBytes <= 0 {
		return entries
	}
	for len(entries) > 0 {
		raw, err := json.Marshal(entries)
		if err == nil && int64(len(raw)) <= s.maxBytes {
			return entries
		}
		entries = entries[1:]
	}
	return nil
}

func (s *pendingStore) sortEntries(entries []pendingSample) {
	sort.SliceStable(entries, func(i, j int) bool {
		left, leftErr := time.Parse(time.RFC3339, entries[i].SampledAt)
		right, rightErr := time.Parse(time.RFC3339, entries[j].SampledAt)
		if leftErr != nil || rightErr != nil {
			return entries[i].SampledAt < entries[j].SampledAt
		}
		return left.Before(right)
	})
}

func (s *pendingStore) writeEntries(entries []pendingSample) error {
	if len(entries) == 0 {
		s.knownEmpty = true
		if err := os.Remove(s.path); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	s.knownEmpty = false
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	temporary := s.path + ".tmp"
	file, err := os.OpenFile(temporary, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	encoder := json.NewEncoder(file)
	for _, entry := range entries {
		if err := encoder.Encode(entry); err != nil {
			_ = file.Close()
			return err
		}
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(temporary, s.path)
}

func (s *pendingStore) writeState() {
	entries, err := s.readEntries()
	if err != nil {
		return
	}
	entries = s.prune(entries, time.Now().UTC())
	s.sortEntries(entries)
	var pendingBytes int64
	if len(entries) > 0 {
		bytesUsed, _ := json.Marshal(entries)
		pendingBytes = int64(len(bytesUsed))
	}
	state := pendingStateFile{
		PendingCount:    len(entries),
		PendingBytes:    pendingBytes,
		UpdatedAt:       time.Now().UTC().Format(time.RFC3339),
		LastUploadError: s.lastUploadErr,
	}
	if len(entries) > 0 {
		state.OldestSampledAt = entries[0].SampledAt
	}
	// Record the spool fingerprint so the backend can report pending counts from
	// the cache file without re-reading and JSON-parsing the whole spool on every
	// /api/state request. Written after the spool is consistent.
	if info, statErr := os.Stat(s.path); statErr == nil {
		state.SpoolSize = info.Size()
		state.SpoolModTime = info.ModTime().UnixNano()
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(s.statePath), 0o700); err != nil {
		return
	}
	if err := os.WriteFile(s.statePath, raw, 0o600); err == nil {
		s.stateSynced = true
		s.knownEmpty = len(entries) == 0
		s.lastWrittenErr = s.lastUploadErr
	}
}

// windowsKernelSensorProbingSupported reports whether the low-level kernel
// sensor stack (PawnIO driver, LibreHardwareMonitorLib.dll, the PowerShell/.NET
// probes and the SYSTEM scheduled helper) can run end-to-end on the given
// platform.
//
// PawnIO's official 2.2.0 installer does embed a WHCP-signed ARM64 driver (it is
// verified and pinned separately in this repository), but end-to-end LHM ARM64
// kernel sensor support is not functional: LibreHardwareMonitor's official
// GitHub Release assets are x64-only and its ARM64 CPU/opcode support is
// unmerged (issue #1162 open, PR #1945 closed unmerged; v0.9.6 still executes
// x86 cpuid/rdtsc). The PawnIO ARM64 driver is therefore not shipped, installed
// or used on ARM64. Only windows/amd64 is supported; Windows ARM64 still builds,
// installs and reports standard OS/hardware metrics. The helper is pure on
// (goos, goarch) so tests on any host can cover both branches without mutating
// runtime.GOOS/GOARCH.
func windowsKernelSensorProbingSupported(goos, goarch string) bool {
	return agentconfig.WindowsKernelSensorProbingSupported(goos, goarch)
}

// windowsKernelSensorProbingDegraded reports whether the platform is Windows
// without functional end-to-end kernel sensor probing (Windows ARM64 and any
// other non-amd64 Windows architecture).
func windowsKernelSensorProbingDegraded(goos, goarch string) bool {
	return strings.EqualFold(strings.TrimSpace(goos), "windows") &&
		!windowsKernelSensorProbingSupported(goos, goarch)
}

// WindowsKernelSensorProbingDegraded reports whether the running host is a
// Windows platform without functional end-to-end kernel sensor probing (Windows
// ARM64). Callers use it to skip the LHM/PawnIO sensor probes and return a
// degraded backend status while standard metrics keep flowing.
func WindowsKernelSensorProbingDegraded() bool {
	return windowsKernelSensorProbingDegraded(runtime.GOOS, runtime.GOARCH)
}

func hostWindowsKernelSensorProbingSupported() bool {
	return windowsKernelSensorProbingSupported(runtime.GOOS, runtime.GOARCH)
}

// errWindowsKernelSensorProbingUnsupported is returned by the x64-only LHM
// worker/probe entrypoints when invoked on a platform without the kernel
// sensor stack (Windows ARM64).
var errWindowsKernelSensorProbingUnsupported = errors.New("low-level kernel sensor probing (PawnIO/LibreHardwareMonitor) is unsupported on Windows ARM64; standard OS/hardware metrics remain available")

// degradedWindowsKernelSensorBackend explains why LibreHardwareMonitor kernel
// sensors are not active on Windows ARM64 and what still works. Kept in one
// place so every helper/probe entrypoint reports the same status.
//
// The blocker is LibreHardwareMonitor, not PawnIO: the PawnIO 2.2.0 installer
// embeds a WHCP-signed ARM64 driver (verified/pinned separately), but LHM's
// GitHub Release assets are x64-only and its ARM64 CPU/opcode support is
// unmerged (issue #1162 / PR #1945), and the PawnIO ARM64 driver is not
// shipped/installed/used on ARM64. See docs/WINDOWS_ARM64.md §3.
func degradedWindowsKernelSensorBackend() sensorBackendStatus {
	return sensorBackendStatus{
		ID:     "librehardwaremonitor",
		Label:  "LibreHardwareMonitor",
		OK:     false,
		Detail: "Windows ARM64 暂不支持 LibreHardwareMonitor 内核传感器采集：LHM 官方 Release 资产仅提供 x64，ARM64 CPU/opcode 支持尚未合入（上游 issue #1162 / PR #1945），PawnIO ARM64 签名驱动虽存在但未随 ARM64 分发或安装，无法端到端取数；已跳过 LHM/PawnIO 低级内核传感器探测，标准系统/硬件指标（gopsutil、WMI/CIM、GPU 性能计数器、nvidia-smi、smartctl、磁盘 SMART、任务管理器）继续正常采集",
	}
}

// degradedWindowsKernelSensorMetrics is the empty sensor snapshot reported on
// Windows ARM64: no LHM/PawnIO probes run, and the LHM backend is reported as
// degraded so dashboards explain the missing CPU/board/fan sensors.
func degradedWindowsKernelSensorMetrics() hardwareSensorMetrics {
	return hardwareSensorMetrics{
		gpus:               []gpuDeviceStats{},
		fans:               []fanSensorStats{},
		diskSensorMetadata: map[string]diskSensorMetadata{},
		temperatureSensors: []temperatureSensorReading{},
		sensorBackends:     []sensorBackendStatus{degradedWindowsKernelSensorBackend()},
	}
}

// HardwareSensorProbeDegradedResponse is the hardware-sensor-probe response on
// platforms without the kernel sensor stack (Windows ARM64). It mirrors the
// empty sensor set and degraded LibreHardwareMonitor backend of
// degradedWindowsKernelSensorMetrics without spawning any probe process.
func HardwareSensorProbeDegradedResponse() HardwareSensorProbeResponse {
	return HardwareSensorProbeResponse{
		TemperatureSensors: []temperatureSensorReading{},
		SensorBackends:     []sensorBackendStatus{degradedWindowsKernelSensorBackend()},
		Fans:               []fanSensorStats{},
	}
}

// hardwareSensorProbe is the one-shot sensor discovery called by the
// hardware-sensor-probe CLI. It is a variable so tests can assert that Windows
// ARM64 returns the degraded response without invoking the probe pipeline.
var hardwareSensorProbe = ProbeHardwareSensors

func runHardwareSensorProbe() error {
	return runHardwareSensorProbeTo(os.Stdout)
}

func runHardwareSensorProbeTo(output io.Writer) error {
	return runHardwareSensorProbeToFor(runtime.GOOS, runtime.GOARCH, output)
}

func runHardwareSensorProbeToFor(goos, goarch string, output io.Writer) error {
	defer closeWindowsHardwareWorker()
	response := hardwareSensorProbeResponseFor(goos, goarch)
	return json.NewEncoder(output).Encode(response)
}

// hardwareSensorProbeResponseFor selects the one-shot probe response for a
// platform. Windows ARM64 returns the empty degraded response without invoking
// the collector's probe pipeline; all other platforms keep the existing
// ProbeHardwareSensors behaviour.
func hardwareSensorProbeResponseFor(goos, goarch string) HardwareSensorProbeResponse {
	if windowsKernelSensorProbingDegraded(goos, goarch) {
		return HardwareSensorProbeDegradedResponse()
	}
	return hardwareSensorProbe()
}

func sampleID(payload metricsPayload) string {
	return computeSampleID(payload)
}

func buildIdentity(deviceID, hostnameOverride string) (agentIdentity, error) {
	infoCtx, infoCancel := context.WithTimeout(context.Background(), identityQueryTimeout)
	defer infoCancel()
	info, err := host.InfoWithContext(infoCtx)
	if err != nil {
		return agentIdentity{}, err
	}
	cpuCtx, cpuCancel := context.WithTimeout(context.Background(), identityQueryTimeout)
	defer cpuCancel()
	cpuInfo, _ := cpu.InfoWithContext(cpuCtx)
	hostname := strings.TrimSpace(hostnameOverride)
	if hostname == "" {
		hostname = info.Hostname
	}
	if hostname == "" {
		hostname = deviceID
	}
	identity := agentIdentity{
		DeviceID: deviceID,
		Hostname: hostname,
		OS:       normalizeOS(runtime.GOOS),
		Platform: info.Platform,
		Arch:     runtime.GOARCH,
		Version:  BuildVersion,
		Channel:  BuildChannel,
	}
	if len(cpuInfo) > 0 {
		identity.CPUModel = cpuInfo[0].ModelName
	}
	return identity, nil
}

func newDefaultRuntimeConfig(connection agentConnectionConfig) agentRuntimeConfig {
	return newDefaultRuntimeConfigForPlatform(connection, runtime.GOOS, runtime.GOARCH)
}

// newDefaultRuntimeConfigForPlatform is newDefaultRuntimeConfig parameterized by
// platform so tests on any host can verify the Windows ARM64 fan default.
func newDefaultRuntimeConfigForPlatform(connection agentConnectionConfig, goos, goarch string) agentRuntimeConfig {
	fanSelection := defaultFanProbeSelection(goos, goarch)
	return agentRuntimeConfig{
		Connection: connection,
		Sampling: agentSamplingConfig{
			NormalIntervalSeconds: 30,
			SlowIntervalSeconds:   defaultSlowIntervalSeconds,
		},
		EnabledMetrics:       append([]string{}, allMetricKeys...),
		EnabledDeviceIDs:     map[string][]string{},
		InstanceMetricConfig: map[string][]string{},
		ProbeSelections: []agentProbeSelection{
			{Target: "cpu", Provider: "builtin", Enabled: true},
			{Target: "memory", Provider: "builtin", Enabled: true},
			{Target: "disk", Provider: "builtin", Enabled: true},
			{Target: "network", Provider: "builtin", Enabled: true},
			{Target: "gpu", Provider: "disabled", Enabled: false},
			fanSelection,
		},
		CloudSyncEnabled:     true,
		DataRecordingEnabled: true,
	}
}

// defaultFanProbeSelection returns the default fan probe provider for a
// platform. Windows x64 uses LibreHardwareMonitor (the only platform where the
// PawnIO driver + x64 LHM assets are installed and used end-to-end); Windows
// ARM64 has no functional LHM kernel sensor support (x64-only Release assets,
// unmerged ARM64 CPU/opcode support), so its default is explicitly disabled
// instead of advertising a provider that cannot run there.
func defaultFanProbeSelection(goos, goarch string) agentProbeSelection {
	switch strings.ToLower(strings.TrimSpace(goos)) {
	case "linux":
		return agentProbeSelection{Target: "fan", Provider: "hwmon", Enabled: true}
	case "windows":
		if !windowsKernelSensorProbingSupported(goos, goarch) {
			return agentProbeSelection{Target: "fan", Provider: "disabled", Enabled: false}
		}
		return agentProbeSelection{Target: "fan", Provider: "librehardwaremonitor", Enabled: true}
	case "darwin":
		return agentProbeSelection{Target: "fan", Provider: "darwin", Enabled: true}
	default:
		return agentProbeSelection{Target: "fan", Provider: "disabled", Enabled: false}
	}
}

func (s *agentState) loadRuntimeConfig(defaults agentRuntimeConfig) agentRuntimeConfig {
	if s.config == nil || s.config.path != s.configPath {
		s.config = newConfigSource(s.configPath)
	}
	cfg := s.config.load(defaults)
	s.currentCfg = cfg
	s.hasConfig = true
	return cfg
}

func trimUTF8BOM(raw []byte) []byte {
	return bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
}

func mergeConfig(defaults agentRuntimeConfig, fileCfg agentConfigFile) agentRuntimeConfig {
	cfg := cloneRuntimeConfig(defaults)
	if strings.TrimSpace(fileCfg.Connection.ServerURL) != "" {
		cfg.Connection.ServerURL = strings.TrimSpace(fileCfg.Connection.ServerURL)
	}
	if strings.TrimSpace(fileCfg.Connection.Secret) != "" {
		cfg.Connection.Secret = strings.TrimSpace(fileCfg.Connection.Secret)
	}
	if strings.TrimSpace(fileCfg.Connection.DeviceID) != "" {
		cfg.Connection.DeviceID = strings.TrimSpace(fileCfg.Connection.DeviceID)
	}
	if strings.TrimSpace(fileCfg.Connection.Hostname) != "" {
		cfg.Connection.Hostname = strings.TrimSpace(fileCfg.Connection.Hostname)
	}
	if fileCfg.Sampling.NormalIntervalSeconds > 0 && fileCfg.Sampling.NormalIntervalSeconds <= maxSamplingIntervalSeconds {
		cfg.Sampling.NormalIntervalSeconds = fileCfg.Sampling.NormalIntervalSeconds
	}
	if fileCfg.Sampling.SlowIntervalSeconds > 0 && fileCfg.Sampling.SlowIntervalSeconds <= maxSamplingIntervalSeconds {
		cfg.Sampling.SlowIntervalSeconds = fileCfg.Sampling.SlowIntervalSeconds
	}
	if fileCfg.EnabledMetrics != nil {
		cfg.EnabledMetrics = normalizeMetricKeys(*fileCfg.EnabledMetrics)
	}
	if fileCfg.EnabledDeviceIDs != nil {
		cfg.EnabledDeviceIDs = sanitizeStringMap(fileCfg.EnabledDeviceIDs)
	}
	if fileCfg.InstanceMetricConfig != nil {
		cfg.InstanceMetricConfig = sanitizeStringMap(fileCfg.InstanceMetricConfig)
	}
	if len(fileCfg.ProbeSelections) > 0 {
		cfg.ProbeSelections = append([]agentProbeSelection(nil), fileCfg.ProbeSelections...)
	}
	if fileCfg.CloudSyncEnabled != nil {
		cfg.CloudSyncEnabled = *fileCfg.CloudSyncEnabled
	}
	if fileCfg.DataRecordingEnabled != nil {
		cfg.DataRecordingEnabled = *fileCfg.DataRecordingEnabled
	}
	return cfg
}

func (c agentRuntimeConfig) normalIntervalSeconds() int {
	if c.Sampling.NormalIntervalSeconds > 0 {
		return c.Sampling.NormalIntervalSeconds
	}
	return defaultNormalIntervalSeconds
}

func (c agentRuntimeConfig) slowIntervalSeconds() int {
	if c.Sampling.SlowIntervalSeconds > 0 {
		return c.Sampling.SlowIntervalSeconds
	}
	return defaultSlowIntervalSeconds
}

func (c agentRuntimeConfig) currentUploadIntervalSeconds() int {
	return c.normalIntervalSeconds()
}

func (s *agentState) currentIdentity(cfg agentRuntimeConfig) agentIdentity {
	identity := s.baseIdentity
	if strings.TrimSpace(cfg.Connection.DeviceID) != "" {
		identity.DeviceID = strings.TrimSpace(cfg.Connection.DeviceID)
	}
	if strings.TrimSpace(cfg.Connection.Hostname) != "" {
		identity.Hostname = strings.TrimSpace(cfg.Connection.Hostname)
	}
	return identity
}

// collectorStatsPayload snapshots the cumulative counters for the metrics payload.
func (s *agentState) collectorStatsPayload() *collectorStatsReport {
	if s.slowStats.runs == 0 {
		return nil
	}
	return &collectorStatsReport{
		SlowRuns:       s.slowStats.runs,
		SlowOverruns:   s.slowStats.overruns,
		LastSlowMillis: s.slowStats.lastMillis,
	}
}

func (s *agentState) collectPayload(cfg agentRuntimeConfig) metricsPayload {
	now := time.Now().UTC()
	plan := resolveCollectionPlan(cfg)
	identity := s.currentIdentity(cfg)
	cpuUsagePercent, cpuRuntime := s.sampleCPURuntime(plan)
	memory := sampleMemory()
	diskRate, networkRate := s.sampleFastRates(now, cfg.currentUploadIntervalSeconds())

	if s.asyncSlow {
		s.refreshSlowAsync(cfg, plan, now)
	} else if !s.hasSlow || now.Sub(s.lastSlow.collectedAt) >= time.Duration(cfg.slowIntervalSeconds())*time.Second {
		outcome := collectSlowMetricsBudgeted(s.assets, plan, slowMetricsGlobalBudget)
		s.assets = outcome.assets
		s.slowStats.runs++
		if outcome.overtime {
			s.slowStats.overruns++
		}
		s.slowStats.lastMillis = outcome.duration.Milliseconds()
		slow := outcome.metrics
		if !s.hasSlow {
			s.lastSlow = slow
			s.hasSlow = true
		} else {
			s.lastSlow = mergeSlowMetrics(s.lastSlow, slow)
		}
	}

	slow := s.lastSlow
	if !s.hasSlow {
		slow = emptySlowMetrics()
	}
	memory.SpeedMHz = slow.memorySpeedMHz
	memory.SlotCount = slow.memorySlotCount
	memory.FormFactor = slow.memoryFormFactor
	memory.MemoryType = slow.memoryType
	cpuFrequencyMHz := slow.cpuFrequencyMHz
	if cpuRuntime.aggregateFrequencyMHz != nil {
		cpuFrequencyMHz = cpuRuntime.aggregateFrequencyMHz
	}
	cpuTemperatureC := slow.cpuTemperatureC
	hardwareSampledAt := ""
	if !slow.hardwareSampledAt.IsZero() {
		hardwareSampledAt = slow.hardwareSampledAt.Format(time.RFC3339Nano)
	}
	cpuTemperatureSampledAt := slow.cpuTemperatureSampledAt
	if cpuTemperatureSampledAt == "" {
		cpuTemperatureSampledAt = hardwareSampledAt
	}
	if cpuRuntime.aggregateTemperatureC != nil {
		cpuTemperatureC = cpuRuntime.aggregateTemperatureC
		cpuTemperatureSampledAt = now.Format(time.RFC3339Nano)
	}
	cpuPackages := applyCPUPackageRuntimeMetrics(slow.cpuPackages, cpuRuntime)
	for index := range slow.disks {
		if metadata, ok := slow.diskMetadata[slow.disks[index].SourceKey]; ok {
			if slow.disks[index].InterfaceType == "" {
				slow.disks[index].InterfaceType = metadata.InterfaceType
			}
			if slow.disks[index].Model == "" {
				slow.disks[index].Model = metadata.Model
			}
			if slow.disks[index].Vendor == "" {
				slow.disks[index].Vendor = metadata.Vendor
			}
		}
		if metadata, ok := lookupDiskSensorMetadata(slow.diskSensorMetadata, slow.disks[index].SourceKey, slow.disks[index].Name, slow.disks[index].Model, slow.disks[index].MountPoint); ok {
			if slow.disks[index].TemperatureC == nil {
				slow.disks[index].TemperatureC = metadata.TemperatureC
			}
			if slow.disks[index].HealthStatus == "" {
				slow.disks[index].HealthStatus = metadata.HealthStatus
			}
			if slow.disks[index].HealthReason == "" {
				slow.disks[index].HealthReason = metadata.HealthReason
			}
			if slow.disks[index].HealthPercent == nil {
				slow.disks[index].HealthPercent = metadata.HealthPercent
			}
			if len(slow.disks[index].SmartAttributes) == 0 {
				slow.disks[index].SmartAttributes = metadata.SmartAttributes
			}
		}
		if rate, ok := lookupDiskRate(diskRate.Instances, slow.disks[index].SourceKey, slow.disks[index].Name, slow.disks[index].MountPoint); ok {
			active := rate.ActivePercent
			response := rate.AverageResponseMs
			slow.disks[index].ActivePercent = &active
			slow.disks[index].AverageResponseMs = &response
			if runtime.GOOS == "darwin" {
				// No busy-time counter on Darwin; response time is kept.
				slow.disks[index].ActivePercent = nil
			}
			if diskRate.Instances == nil {
				diskRate.Instances = map[string]rateStats{}
			}
			// A mounted Linux partition is usually named /dev/sda2 while
			// gopsutil exposes the IO counter as sda. Preserve aliases so the
			// backend can attach the rate to both the partition and instance.
			diskRate.Instances[slow.disks[index].SourceKey] = rate
			diskRate.Instances[slow.disks[index].ID] = rate
		}
	}
	for index := range slow.networkInterfaces {
		if rate, ok := networkRate.Instances[slow.networkInterfaces[index].Name]; ok {
			slow.networkInterfaces[index].RxBytesPerSec = rate.RxBytesPerSec
			slow.networkInterfaces[index].TxBytesPerSec = rate.TxBytesPerSec
			slow.networkInterfaces[index].TotalRxBytes = rate.TotalRxBytes
			slow.networkInterfaces[index].TotalTxBytes = rate.TotalTxBytes
		}
		if metadata, ok := slow.networkMetadata[slow.networkInterfaces[index].Name]; ok {
			if slow.networkInterfaces[index].Model == "" {
				slow.networkInterfaces[index].Model = metadata.Model
			}
			slow.networkInterfaces[index].LinkSpeedMbps = metadata.LinkSpeedMbps
			slow.networkInterfaces[index].ConnectionType = metadata.ConnectionType
			slow.networkInterfaces[index].SignalStrengthPercent = metadata.SignalStrengthPercent
			slow.networkInterfaces[index].RSSIdBm = metadata.RSSIdBm
			slow.networkInterfaces[index].NoiseDbm = metadata.NoiseDbm
		}
	}
	for index := range slow.gpus {
		for name, driver := range slow.gpuDrivers {
			if strings.EqualFold(name, slow.gpus[index].Name) {
				slow.gpus[index].DriverVersion = driver
			}
		}
	}

	system := s.currentSystemStats(cfg, plan, now)
	payload := metricsPayload{
		Identity:                identity,
		Timestamp:               now.Format(time.RFC3339Nano),
		HeartbeatAt:             now.Format(time.RFC3339Nano),
		HardwareSampledAt:       hardwareSampledAt,
		CPUTemperatureSampledAt: cpuTemperatureSampledAt,
		CollectorStats:          s.collectorStatsPayload(),
		System:                  system,
		CPUUsagePercent:         cpuUsagePercent,
		CPUFrequencyMHz:         cpuFrequencyMHz,
		CPUFrequencySource:      slow.cpuFrequencySource,
		CPUBaseFrequencyMHz:     slow.cpuNominalFrequencyMHz,
		CPUTemperatureC:         cpuTemperatureC,
		CPUPackages:             ensureCPUPackages(cpuPackages),
		Memory:                  memory,
		DiskUsage:               slow.diskUsage,
		Disks:                   slow.disks,
		StoragePools:            slow.storagePools,
		DiskRate:                diskRate,
		NetworkRate:             networkRate,
		NetworkIfaces:           slow.networkInterfaces,
		GPUs:                    ensureGPUs(slow.gpus),
		Fans:                    ensureFans(slow.fans),
		Machine:                 slow.machine,
		TemperatureSensors:      append([]temperatureSensorReading{}, slow.temperatureSensors...),
		SensorBackends:          slow.sensorBackends,
		Power:                   slow.power,
		Battery:                 slow.battery,
		Thermal:                 slow.thermal,
	}

	if runtime.GOOS == "darwin" {
		if !s.cpuUsageObserved {
			payload.UnavailableMetrics = append(payload.UnavailableMetrics, "cpuUsage")
		}
		if !s.diskCountersObserved {
			payload.UnavailableMetrics = append(payload.UnavailableMetrics, "diskRead", "diskWrite")
		}
		if !s.networkCountersObserved {
			payload.UnavailableMetrics = append(payload.UnavailableMetrics, "networkTraffic")
		}
		if !s.networkRatesObserved {
			payload.UnavailableMetrics = append(payload.UnavailableMetrics, "networkRxRate", "networkTxRate")
		}
		applyDarwinMetricQuality(&payload, time.Duration(cfg.slowIntervalSeconds()*2+10)*time.Second)
	}
	applyRuntimeConfig(&payload, cfg)
	if s.asyncSlow {
		if !s.cpuUsageObserved {
			payload.UnavailableMetrics = append(payload.UnavailableMetrics, "cpuUsage")
		}
		if !s.diskCountersObserved {
			payload.UnavailableMetrics = append(payload.UnavailableMetrics, "diskRead", "diskWrite")
		}
		if !s.networkRatesObserved {
			payload.UnavailableMetrics = append(payload.UnavailableMetrics, "networkRxRate", "networkTxRate")
		}
		payload.UnavailableMetrics = uniqueStrings(payload.UnavailableMetrics)
	}
	// Take the spawn counters before sanitizing so the sample id is computed from
	// telemetry alone; the probe counters are diagnostic and must not make an
	// otherwise identical sample look new to the pending-spool dedupe.
	payload.ProbeSpawns = takeProbeSpawnCounts()
	payload = sanitizePendingPayload(payload)
	payload.SampleID = sampleID(payload)
	return payload
}

// sampleCPURuntime collects the per-cycle CPU counters. The Linux sysfs
// frequency/temperature sweep is skipped when the configuration disables both
// metrics (and has no instance override), because applyRuntimeConfig would
// discard the values anyway.
func (s *agentState) sampleCPURuntime(plan collectionPlan) (float64, cpuRuntimeMetrics) {
	cpuUsagePercent := s.sampleCPUUsage()
	runtimeMetrics := cpuRuntimeMetrics{packages: map[string]cpuPackageRuntimeMetrics{}}
	for id, usage := range s.currentCPUUsage {
		runtimeMetrics.packages[id] = cpuPackageRuntimeMetrics{usagePercent: usage}
	}

	if runtime.GOOS == "linux" && plan.linuxCPUFast {
		infoCtx, cancel := context.WithTimeout(context.Background(), cpuPackagesTimeout)
		info, _, _ := cachedCPUTopology(infoCtx)
		cancel()
		frequencies := collectLinuxCPUPackageFrequencies(info)
		temperatures := collectLinuxCPUPackageTemperatures()
		runtimeMetrics.linuxDynamic = true
		for id, frequency := range frequencies {
			entry := runtimeMetrics.packages[id]
			entry.frequencyMHz = frequency
			runtimeMetrics.packages[id] = entry
		}
		for id, temperature := range temperatures {
			entry := runtimeMetrics.packages[id]
			entry.temperatureC = temperature
			runtimeMetrics.packages[id] = entry
		}
		runtimeMetrics.aggregateFrequencyMHz = averagePointerMap(frequencies)
		runtimeMetrics.aggregateTemperatureC = averagePointerMap(temperatures)
	}

	return cpuUsagePercent, runtimeMetrics
}

func (s *agentState) sampleCPUUsage() float64 {
	s.cpuUsageObserved = false
	sample, err := collectCPUTimesSample()
	if err != nil || len(sample.packages) == 0 {
		s.currentCPUUsage = map[string]*float64{}
		return 0
	}

	if !s.hasLastCPU {
		s.lastCPU = sample.aggregate
		s.lastCPUByPackage = sample.packages
		s.hasLastCPU = true
		s.currentCPUUsage = map[string]*float64{}
		return 0
	}

	currentUsage := map[string]*float64{}
	for id, current := range sample.packages {
		previous, exists := s.lastCPUByPackage[id]
		if !exists {
			continue
		}
		if usage, ok := cpuUsagePercentBetween(previous, current); ok {
			value := usage
			currentUsage[id] = &value
		}
	}
	aggregateUsage, aggregateOK := cpuUsagePercentBetween(s.lastCPU, sample.aggregate)
	s.cpuUsageObserved = aggregateOK
	s.lastCPU = sample.aggregate
	s.lastCPUByPackage = sample.packages
	s.currentCPUUsage = currentUsage
	if !aggregateOK {
		return 0
	}
	return aggregateUsage
}

func collectCPUTimesSample() (cpuTimesSample, error) {
	ctx, cancel := context.WithTimeout(context.Background(), cpuPackagesTimeout)
	defer cancel()
	times, err := cpu.TimesWithContext(ctx, true)
	if err != nil {
		return cpuTimesSample{}, err
	}
	if len(times) == 0 {
		return cpuTimesSample{}, errors.New("no per-CPU time counters reported")
	}

	info, packageIDs, err := cachedCPUTopology(ctx)
	if err != nil {
		return cpuTimesSample{}, err
	}
	sample := cpuTimesSample{packages: map[string]cpuSnapshot{}}
	for index, timesStat := range times {
		current := cpuSnapshotFromTimes(timesStat)
		sample.aggregate.idle += current.idle
		sample.aggregate.total += current.total
		packageID := cpuPackageIDForTimes(index, timesStat, info, packageIDs)
		packageSnapshot := sample.packages[packageID]
		packageSnapshot.idle += current.idle
		packageSnapshot.total += current.total
		sample.packages[packageID] = packageSnapshot
	}
	return sample, nil
}

func cpuSnapshotFromTimes(times cpu.TimesStat) cpuSnapshot {
	return cpuSnapshot{
		idle:  times.Idle,
		total: times.User + times.System + times.Idle + times.Nice + times.Iowait + times.Irq + times.Softirq + times.Steal,
	}
}

func cpuUsagePercentBetween(previous, current cpuSnapshot) (float64, bool) {
	idleDiff := current.idle - previous.idle
	totalDiff := current.total - previous.total
	if idleDiff < 0 || totalDiff <= 0 {
		return 0, false
	}
	busyDiff := totalDiff - idleDiff
	if busyDiff < 0 {
		busyDiff = 0
	}
	value := round((busyDiff / totalDiff) * 100)
	if value < 0 {
		value = 0
	}
	if value > 100 {
		value = 100
	}
	return value, true
}

func applyCPUPackageRuntimeMetrics(packages []cpuPackageStats, runtimeMetrics cpuRuntimeMetrics) []cpuPackageStats {
	if len(packages) == 0 {
		return []cpuPackageStats{}
	}
	result := append([]cpuPackageStats(nil), packages...)
	for index := range result {
		current, exists := runtimeMetrics.packages[result[index].ID]
		if !exists {
			result[index].UsagePercent = nil
			if runtimeMetrics.linuxDynamic {
				result[index].FrequencyMHz = nil
				result[index].TemperatureC = nil
			}
			continue
		}
		result[index].UsagePercent = cloneFloat64(current.usagePercent)
		if runtimeMetrics.linuxDynamic {
			result[index].FrequencyMHz = cloneFloat64(current.frequencyMHz)
			result[index].TemperatureC = cloneFloat64(current.temperatureC)
		}
	}
	return result
}

func cloneFloat64(value *float64) *float64 {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

func cpuPackageIDs(info []cpu.InfoStat) map[int]string {
	result := map[int]string{}
	if runtime.GOOS == "linux" {
		for _, cpuPath := range globFiles("/sys/devices/system/cpu/cpu[0-9]*") {
			cpuIndex, ok := linuxCPUIndex(cpuPath)
			if !ok {
				continue
			}
			physicalID := readTrimmedFile(filepath.Join(cpuPath, "topology", "physical_package_id"))
			if physicalID != "" {
				result[cpuIndex] = cpuPackageIDFromPhysicalID(physicalID)
			}
		}
	}
	for index, entry := range info {
		packageID := cpuPackageIDFromPhysicalID(entry.PhysicalID)
		if packageID == "" {
			packageID = "cpu-0"
		}
		cpuIndex := int(entry.CPU)
		if cpuIndex < 0 {
			cpuIndex = index
		}
		if _, exists := result[cpuIndex]; !exists {
			result[cpuIndex] = packageID
		}
		if _, exists := result[index]; !exists {
			result[index] = result[cpuIndex]
		}
	}
	return result
}

func cpuPackageIDForInfoIndex(index int, info []cpu.InfoStat, packageIDs map[int]string) string {
	if index < len(info) {
		cpuIndex := int(info[index].CPU)
		if packageID := packageIDs[cpuIndex]; packageID != "" {
			return packageID
		}
	}
	if packageID := packageIDs[index]; packageID != "" {
		return packageID
	}
	return "cpu-0"
}

func cpuPackageIDForTimes(index int, times cpu.TimesStat, info []cpu.InfoStat, packageIDs map[int]string) string {
	if cpuIndex, ok := linuxCPUIndex(strings.TrimSpace(times.CPU)); ok {
		if packageID := packageIDs[cpuIndex]; packageID != "" {
			return packageID
		}
	}
	return cpuPackageIDForInfoIndex(index, info, packageIDs)
}

func cpuPackageIDFromPhysicalID(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	return "cpu-" + sanitizeKey(value)
}

func linuxCPUIndex(path string) (int, bool) {
	base := filepath.Base(path)
	if !strings.HasPrefix(base, "cpu") {
		return 0, false
	}
	value, err := strconv.Atoi(strings.TrimPrefix(base, "cpu"))
	return value, err == nil && value >= 0
}

func collectLinuxCPUPackageFrequencies(info []cpu.InfoStat) map[string]*float64 {
	result := map[string]*float64{}
	if runtime.GOOS != "linux" {
		return result
	}
	packageIDs := cpuPackageIDs(info)
	values := map[string][]float64{}
	for _, cpuPath := range globFiles("/sys/devices/system/cpu/cpu[0-9]*") {
		cpuIndex, ok := linuxCPUIndex(cpuPath)
		if !ok || readTrimmedFile(filepath.Join(cpuPath, "online")) == "0" {
			continue
		}
		var frequencyMHz float64
		for _, name := range []string{"scaling_cur_freq", "cpuinfo_cur_freq"} {
			value, valueOK := readLinuxRawSensorValue(filepath.Join(cpuPath, "cpufreq", name), 1000)
			if valueOK && isFinitePositive(value) {
				frequencyMHz = value
				break
			}
		}
		if !isFinitePositive(frequencyMHz) {
			continue
		}
		packageID := packageIDs[cpuIndex]
		if packageID == "" {
			packageID = "cpu-0"
		}
		values[packageID] = append(values[packageID], frequencyMHz)
	}
	for packageID, packageValues := range values {
		result[packageID] = averagePointer(packageValues)
	}
	return result
}

func collectLinuxCPUPackageTemperatures() map[string]*float64 {
	result := map[string]*float64{}
	if runtime.GOOS != "linux" {
		return result
	}
	values := map[string]float64{}
	priorities := map[string]int{}
	record := func(packageID string, value float64, priority int) {
		if packageID == "" || !isValidHardwareTemperature(value) {
			return
		}
		currentPriority, exists := priorities[packageID]
		if exists && (priority < currentPriority || (priority == currentPriority && value <= values[packageID])) {
			return
		}
		values[packageID] = value
		priorities[packageID] = priority
	}

	for _, hwmonPath := range globFiles("/sys/class/hwmon/hwmon*") {
		hwmonName := readTrimmedFile(filepath.Join(hwmonPath, "name"))
		hwmonIdentity := linuxHwmonIdentity(hwmonPath, hwmonName)
		for _, temperaturePath := range globFiles(filepath.Join(hwmonPath, "temp*_input")) {
			value, ok := readLinuxRawSensorValue(temperaturePath, 1000)
			if !ok {
				continue
			}
			baseName := strings.TrimSuffix(filepath.Base(temperaturePath), "_input")
			label := readTrimmedFile(filepath.Join(hwmonPath, baseName+"_label"))
			if label == "" {
				label = baseName
			}
			role := linuxTemperatureRole(hwmonName, label)
			packageID := linuxCPUPackageID(hwmonName, label, hwmonIdentity)
			switch role {
			case "cpu_package":
				record(packageID, value, cpuPackageTemperaturePriority(label))
			case "peci":
				record(packageID, value, 2)
			case "cpu_core":
				record(packageID, value, 1)
			}
		}
	}

	for _, temperaturePath := range globFiles("/sys/class/thermal/thermal_zone*/temp") {
		value, ok := readLinuxRawSensorValue(temperaturePath, 1000)
		if !ok {
			continue
		}
		zonePath := filepath.Dir(temperaturePath)
		zoneType := readTrimmedFile(filepath.Join(zonePath, "type"))
		if linuxThermalZoneRole(zoneType) != "cpu_package" {
			continue
		}
		packageID := linuxCPUPackageID("x86_pkg_temp", zoneType, filepath.Base(zonePath))
		record(packageID, value, 3)
	}

	for packageID, value := range values {
		current := value
		result[packageID] = &current
	}
	return result
}

func linuxCPUPackageID(_ string, label, identity string) string {
	lowerLabel := strings.ToLower(strings.TrimSpace(label))
	for _, phrase := range []string{"package id", "peci agent"} {
		if value, ok := numberAfterPhrase(lowerLabel, phrase); ok {
			return fmt.Sprintf("cpu-%d", value)
		}
	}
	for _, marker := range []string{"coretemp.", "k10temp.", "zenpower."} {
		if value, ok := numberAfterMarker(identity, marker); ok {
			return fmt.Sprintf("cpu-%d", value)
		}
	}
	if value, ok := numberAfterMarker(identity, "thermal_zone"); ok {
		return fmt.Sprintf("cpu-%d", value)
	}
	return ""
}

// Tctl can be an offset control value on AMD CPUs. Prefer a physical package
// or die reading and never mix CCD/core channels into the package average.
func cpuPackageTemperaturePriority(name string) int {
	lower := strings.ToLower(strings.TrimSpace(name))
	switch {
	case strings.Contains(lower, "package"):
		return 5
	case strings.Contains(lower, "tdie") || strings.Contains(lower, "die"):
		return 4
	case strings.Contains(lower, "tctl"):
		return 3
	case strings.Contains(lower, "ccd"):
		return 2
	default:
		return 1
	}
}

func numberAfterPhrase(value, phrase string) (int, bool) {
	index := strings.Index(value, phrase)
	if index < 0 {
		return 0, false
	}
	rest := strings.TrimSpace(value[index+len(phrase):])
	fields := strings.Fields(rest)
	if len(fields) == 0 {
		return 0, false
	}
	parsed, err := strconv.Atoi(strings.Trim(fields[0], ":#"))
	return parsed, err == nil && parsed >= 0
}

func numberAfterMarker(value, marker string) (int, bool) {
	index := strings.LastIndex(strings.ToLower(value), strings.ToLower(marker))
	if index < 0 {
		return 0, false
	}
	rest := value[index+len(marker):]
	end := 0
	for end < len(rest) && rest[end] >= '0' && rest[end] <= '9' {
		end++
	}
	if end == 0 {
		return 0, false
	}
	parsed, err := strconv.Atoi(rest[:end])
	return parsed, err == nil && parsed >= 0
}

func averagePointerMap(values map[string]*float64) *float64 {
	items := make([]float64, 0, len(values))
	for _, value := range values {
		if value != nil {
			items = append(items, *value)
		}
	}
	return averagePointer(items)
}

func sampleMemory() memoryStats {
	if runtime.GOOS == "darwin" {
		value, err := macos.ReadMemory()
		if err != nil {
			return memoryStats{}
		}
		return memoryStats{TotalBytes: value.Total, UsedBytes: value.Used, AvailableBytes: value.Available, CachedBytes: value.Cached, SwapTotalBytes: value.SwapTotal, SwapUsedBytes: value.SwapUsed, CompressedBytes: value.Compressed, PressureLevel: value.Pressure}
	}
	virtualMemory, err := mem.VirtualMemory()
	if err != nil {
		return memoryStats{}
	}
	swapMemory, _ := mem.SwapMemory()
	if swapMemory == nil {
		swapMemory = &mem.SwapMemoryStat{}
	}
	committedBytes := virtualMemory.CommittedAS
	commitLimitBytes := uint64(0)
	if runtime.GOOS == "windows" {
		if current, limit, ok := collectWindowsCommitMemory(); ok {
			committedBytes = current
			commitLimitBytes = limit
		}
	}
	if commitLimitBytes == 0 {
		commitLimitBytes = virtualMemory.Total + swapMemory.Total
	}
	return memoryStats{
		TotalBytes:       virtualMemory.Total,
		UsedBytes:        virtualMemory.Used,
		AvailableBytes:   virtualMemory.Available,
		CachedBytes:      virtualMemory.Cached,
		CommittedBytes:   committedBytes,
		CommitLimitBytes: commitLimitBytes,
		SwapTotalBytes:   swapMemory.Total,
		SwapUsedBytes:    swapMemory.Used,
	}
}

func collectSystemStats() systemStats {
	uptimeSeconds, _ := host.Uptime()
	if runtime.GOOS == "windows" {
		if result, ok := collectWindowsSystemStats(); ok {
			result.UptimeSeconds = uptimeSeconds
			return result
		}
	}
	if runtime.GOOS == "darwin" {
		if result, ok := collectDarwinSystemStats(uptimeSeconds); ok {
			return result
		}
	}

	items, err := gprocess.Processes()
	if err != nil {
		return systemStats{UptimeSeconds: uptimeSeconds}
	}

	result := systemStats{ProcessCount: len(items), UptimeSeconds: uptimeSeconds}
	for _, item := range items {
		if item == nil {
			continue
		}
		if threads, err := item.NumThreads(); err == nil && threads > 0 {
			result.ThreadCount += int(threads)
		}
		if handles, err := item.NumFDs(); err == nil && handles > 0 {
			result.HandleCount += uint64(handles)
		}
	}
	return result
}

// systemStatsCollector is the process/thread/fd enumeration. It is a variable
// so a test can prove the fast path no longer walks every process on Linux.
var systemStatsCollector = collectSystemStats

// currentSystemStats refreshes the system overview counters on the slow
// cadence. Walking every process and its file descriptors is the most
// expensive fast-path step on Linux, and these overview counts change slowly
// enough for a monitor that the slow interval is the right freshness. Windows
// reads the same numbers from a single syscall, so it keeps the per-cycle
// refresh.
func (s *agentState) currentSystemStats(cfg agentRuntimeConfig, plan collectionPlan, now time.Time) systemStats {
	if !plan.systemStats {
		return systemStats{}
	}
	if s.asyncSlow && runtime.GOOS != "windows" {
		return s.lastSystem
	}
	if runtime.GOOS == "windows" {
		return systemStatsCollector()
	}
	interval := time.Duration(cfg.slowIntervalSeconds()) * time.Second
	if !s.lastSystemAt.IsZero() && now.Sub(s.lastSystemAt) < interval {
		return s.lastSystem
	}
	stats := systemStatsCollector()
	s.lastSystem = stats
	s.lastSystemAt = now
	return stats
}

func (s *agentState) sampleFastRates(now time.Time, fallbackSeconds int) (rateStats, networkTrafficStats) {
	diskCounters, diskErr := disk.IOCounters()
	netCounters, netErr := gnet.IOCounters(true)
	s.diskCountersObserved = diskErr == nil && len(diskCounters) > 0 && s.lastDiskIO != nil
	s.networkCountersObserved = netErr == nil && len(netCounters) > 0
	s.networkRatesObserved = s.networkCountersObserved && s.lastNetIO != nil
	if diskErr != nil {
		logCategoryf(logCategoryDiskFast, "disk counters failed: %v", diskErr)
	}
	if netErr != nil {
		logCategoryf(logCategoryNetworkFast, "network counters failed: %v", netErr)
	}

	current := snapshotIO(diskCounters, netCounters, now)
	if runtime.GOOS == "darwin" {
		s.diskCountersObserved = s.diskCountersObserved && darwinDiskCounterWindowReady(s.lastDiskIO, current)
		s.networkRatesObserved = s.networkRatesObserved && darwinNetworkCounterWindowReady(s.lastNetIO, current)
	}
	var diskRate rateStats
	if diskErr == nil {
		diskRate, _ = computeRates(s.lastDiskIO, current, fallbackSeconds)
		s.lastDiskIO = current
		if runtime.GOOS == "darwin" {
			diskRate = darwinDiskRates(diskRate)
		}
	}
	var networkRate networkTrafficStats
	if netErr == nil {
		_, networkRate = computeRates(s.lastNetIO, current, fallbackSeconds)
		s.lastNetIO = current
	} else if s.lastNetIO != nil {
		networkRate.TotalRxBytes = s.lastNetIO.rx
		networkRate.TotalTxBytes = s.lastNetIO.tx
	}
	return diskRate, networkRate
}

func emptySlowMetrics() slowMetrics {
	return slowMetrics{
		cpuPackages:        []cpuPackageStats{},
		disks:              []diskDeviceStats{},
		storagePools:       []storagePoolStats{},
		networkInterfaces:  []networkInterfaceStats{},
		gpus:               []gpuDeviceStats{},
		gpuDrivers:         map[string]string{},
		networkMetadata:    map[string]networkHardwareMetadata{},
		diskInterfaces:     map[string]string{},
		diskMetadata:       map[string]diskHardwareMetadata{},
		diskSensorMetadata: map[string]diskSensorMetadata{},
		fans:               []fanSensorStats{},
		sensorBackends:     []sensorBackendStatus{},
		temperatureSensors: []temperatureSensorReading{},
	}
}

func logSlowMetricsError(defaultCategory string, err error) {
	if err == nil {
		return
	}
	var issueErr *collectorIssueError
	if errors.As(err, &issueErr) {
		logCategoryf(issueErr.category, "slow metrics collector failed: %v", issueErr.err)
		return
	}
	logCategoryf(defaultCategory, "slow metrics collector failed: %v", err)
}

func mergeSlowMetrics(previous slowMetrics, next slowMetrics) slowMetrics {
	merged := previous
	if !next.collectedAt.IsZero() {
		merged.collectedAt = next.collectedAt
	}
	if next.cpuCollected {
		merged.cpuCollected = true
		merged.cpuPackages = next.cpuPackages
		if next.cpuFrequencyMHz != nil {
			merged.cpuFrequencyMHz = next.cpuFrequencyMHz
		}
		if runtime.GOOS == "darwin" {
			merged.cpuFrequencyMHz = next.cpuFrequencyMHz
		}
	}
	if next.diskCollected {
		merged.diskCollected = true
		merged.diskUsage = next.diskUsage
		merged.disks = next.disks
	}
	if next.storagePoolCollected {
		merged.storagePoolCollected = true
		merged.storagePools = next.storagePools
	}
	if next.networkCollected {
		merged.networkCollected = true
		merged.networkInterfaces = next.networkInterfaces
	}
	if next.hardwareCollected {
		merged.hardwareCollected = true
		merged.hardwareSampledAt = next.hardwareSampledAt
		merged.cpuTemperatureC = next.cpuTemperatureC
		merged.cpuTemperatureSampledAt = next.cpuTemperatureSampledAt
		if !next.cpuCollected {
			for index := range merged.cpuPackages {
				merged.cpuPackages[index].TemperatureC = nil
			}
			if len(merged.cpuPackages) == 1 {
				merged.cpuPackages[0].TemperatureC = next.cpuTemperatureC
			}
		}
		merged.memorySpeedMHz = next.memorySpeedMHz
		merged.memorySlotCount = next.memorySlotCount
		merged.memoryFormFactor = next.memoryFormFactor
		merged.memoryType = next.memoryType
		// A hardware scan is the current observation: a battery that is
		// removed or a source that stops reporting disappears with it.
		merged.power = next.power
		merged.battery = next.battery
		merged.thermal = next.thermal
		merged.gpus = mergeMissingGPUMemory(previous.gpus, next.gpus)
		if runtime.GOOS == "darwin" {
			merged.gpus = next.gpus
		}
		if merged.cpuTemperatureC != nil && runtime.GOOS != "darwin" {
			// The historical-memory merge may bring back a previous GPU
			// temperature. Integrated GPUs have no independent sensor, so
			// restore the invariant after merging: their temperature always
			// follows the current CPU Package value.
			applyIntegratedGPUTemperature(merged.gpus, *merged.cpuTemperatureC)
		}
		merged.gpuDrivers = next.gpuDrivers
		merged.networkMetadata = next.networkMetadata
		merged.diskInterfaces = next.diskInterfaces
		merged.diskMetadata = next.diskMetadata
		merged.diskSensorMetadata = next.diskSensorMetadata
		merged.fans = next.fans
		merged.sensorBackends = next.sensorBackends
		// A successful hardware scan is the complete current sensor set. Keeping
		// missing channels would turn an unplugged sensor into a flat live line.
		merged.temperatureSensors = append([]temperatureSensorReading{}, next.temperatureSensors...)
		if next.cpuFrequencyMHz != nil {
			merged.cpuFrequencyMHz = next.cpuFrequencyMHz
		}
	}
	return merged
}

// slowCollectionOutcome carries a finished slow collection plus the wall-clock
// accounting a caller needs to report its cost.
type slowCollectionOutcome struct {
	system   *systemStats
	metrics  slowMetrics
	assets   hardwareAssetCache
	duration time.Duration
	overtime bool
}

// collectSlowMetricsBudgeted runs one slow collection under a global wall-clock
// budget. The per-probe timeouts bound each step but the steps run in sequence,
// so without this a set of individually slow probes could run past the sampling
// interval and make the collector sample back-to-back. Abandoning the cycle
// keeps the previous merged values, which mergeSlowMetrics already tolerates.
//
// The hardware cache travels in and out by value, so an abandoned attempt can
// never mutate the cache the next cycle reads.
var slowBudgetInFlight sync.WaitGroup

func collectSlowMetricsBudgeted(assets hardwareAssetCache, plan collectionPlan, budget time.Duration) slowCollectionOutcome {
	started := time.Now()
	type result struct {
		metrics slowMetrics
		assets  hardwareAssetCache
	}
	done := make(chan result, 1)
	slowBudgetInFlight.Add(1)
	go func() {
		defer slowBudgetInFlight.Done()
		defer func() {
			if recovered := recover(); recovered != nil {
				logCategoryf(logCategoryConfigRead, "slow metrics collector panicked: %v", recovered)
				done <- result{metrics: emptySlowMetrics(), assets: assets}
			}
		}()
		metrics, nextAssets := collectSlowMetrics(assets, plan)
		done <- result{metrics: metrics, assets: nextAssets}
	}()
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case finished := <-done:
		return slowCollectionOutcome{metrics: finished.metrics, assets: finished.assets, duration: time.Since(started)}
	case <-timer.C:
		logCategoryf(logCategoryConfigRead, "slow metrics collection overran its %s budget; retaining the previous sample", budget)
		return slowCollectionOutcome{metrics: emptySlowMetrics(), assets: assets, duration: time.Since(started), overtime: true}
	}
}

// collectSlowMetrics gathers the slow-changing half of a sample. Slow-changing
// hardware inventory (memory modules, NIC models and link speeds, disk
// model/vendor, CPU topology) is cached for hardwareAssetCacheTTL and refreshed
// early when the device set changes, so a steady-state cycle does not re-run the
// same PowerShell inventory every time.
func collectSlowMetrics(assets hardwareAssetCache, plan collectionPlan) (slowMetrics, hardwareAssetCache) {
	result := emptySlowMetrics()
	result.collectedAt = time.Now().UTC()

	// Windows inventory is one PowerShell run per TTL and feeds the consumers
	// below (the LHM snapshot alignment, the disk/network metadata, the GPU
	// adapter projections and the CPU L3-cache fallback), so it is resolved
	// once, before them. Linux memory inventory is a root-only dmidecode run
	// whose result never changes while the machine is up, so it shares the same
	// TTL.
	refreshAssets := assets.expiredFor(hardwareAssetCacheTTL)
	if refreshAssets {
		switch runtime.GOOS {
		case "windows":
			metadata, adapters := collectWindowsInventory()
			assets.metadata = metadata
			assets.gpuAdapters = adapters
			if _, fallbackPackages, fallbackErr := windowsCPUFallbackProbe(); fallbackErr == nil {
				assets.windowsCPUFallback = fallbackPackages
			}
			assets.collectedAt = time.Now().UTC()
		case "linux":
			// Cache the attempt, not just a success. dmidecode needs root: on a
			// non-root collector run it fails every time, and recording only
			// successes made the collector spawn a process that could never
			// succeed once per cycle. A permission or presence problem does not
			// change while the process runs, so the TTL is the right bound for
			// retrying it too.
			memory, ok := collectLinuxMemoryMetadata()
			if ok {
				assets.linuxMemory = &memory
			}
			assets.collectedAt = time.Now().UTC()
		case "darwin":
			// One system_profiler run per TTL; a failure is cached the same
			// way as the Linux dmidecode attempt. The display inventory and the
			// graphics kext versions ride along: both are boot-stable and the
			// collector already pays for the inventory refresh here.
			if memory := collectDarwinMemoryMetadata(); memory != nil {
				assets.darwinMemory = memory
			}
			assets.darwinDisplays = collectDarwinDisplays()
			assets.darwinKexts = collectDarwinKextVersions()
			assets.collectedAt = time.Now().UTC()
		}
	}

	cpuFrequencyMHz, cpuPackages, cpuErr := collectCPUPackages(assets.windowsCPUFallback)
	if cpuErr != nil {
		logSlowMetricsError(logCategoryCPUSlow, cpuErr)
	} else {
		result.cpuCollected = true
		result.cpuFrequencyMHz = cpuFrequencyMHz
		result.cpuPackages = cpuPackages
	}

	// Disk temperatures/health have their own shorter TTL; resolve it before the
	// disk collection so the smartctl fallback can reuse the cache instead of
	// spawning per physical disk on every slow cycle.
	refreshDiskSensors := assets.diskSensorsExpired()
	refreshDiskTemperatures := refreshDiskSensors && plan.diskSensors
	disks, diskUsage, linuxDiskTemperatures, diskErr := collectDisks(assets.linuxDiskTemperatures, refreshDiskTemperatures)
	if diskErr != nil {
		logSlowMetricsError(logCategoryDiskSlow, diskErr)
	} else {
		result.diskCollected = true
		result.diskUsage = diskUsage
		result.disks = disks
		if runtime.GOOS == "linux" && refreshDiskTemperatures {
			assets.linuxDiskTemperatures = linuxDiskTemperatures
		}
	}

	if plan.storagePools {
		pools, poolErr := collectStoragePools()
		if poolErr != nil {
			// A partial result still counts: the Proxmox source may be down
			// while the OS view succeeded, and hiding the pools would be worse
			// than showing the ones that were observed.
			logSlowMetricsError(logCategoryStorageSlow, poolErr)
		}
		if len(pools) > 0 || poolErr == nil {
			result.storagePoolCollected = true
			result.storagePools = pools
		}
	}

	networkInterfaces, networkErr := collectNetworkInterfaces()
	if networkErr != nil {
		logSlowMetricsError(logCategoryNetworkSlow, networkErr)
	} else {
		result.networkCollected = true
		result.networkInterfaces = networkInterfaces
	}

	hardware := collectHardwareSensors(assets.gpuAdapters)
	result.hardwareSampledAt = time.Now().UTC()
	temperatureSensors := append([]temperatureSensorReading{}, hardware.temperatureSensors...)
	// Static inventory (memory modules, NIC models, disk model/vendor, CPU
	// frequency helper) is queried from PowerShell only; refresh it on a TTL and
	// keep the previous maps otherwise, so the per-cycle probe count drops without
	// losing hot-plug detection beyond the TTL.
	//
	// The per-cycle WiFi reading is overlaid here rather than stored in the cache:
	// it is an observation, not inventory.
	windowsMetadata := applyWindowsWifiSignals(assets.metadata)
	memorySpeedMHz := windowsMetadata.MemorySpeedMHz
	memorySlotCount := windowsMetadata.MemorySlotCount
	memoryFormFactor := windowsMetadata.MemoryFormFactor
	if runtime.GOOS == "linux" && assets.linuxMemory != nil {
		memorySpeedMHz = assets.linuxMemory.speedMHz
		memorySlotCount = assets.linuxMemory.slotCount
		memoryFormFactor = assets.linuxMemory.formFactor
	}
	memoryType := ""
	if runtime.GOOS == "darwin" && assets.darwinMemory != nil {
		memorySpeedMHz = assets.darwinMemory.speedMHz
		memorySlotCount = assets.darwinMemory.slotCount
		memoryFormFactor = assets.darwinMemory.formFactor
		memoryType = assets.darwinMemory.memoryType
	}
	switch {
	case !plan.diskSensors:
		// The disk block or every disk-sensor metric is disabled; the runtime
		// filter would discard these values, so skip the smartctl /
		// Get-StorageReliabilityCounter probes entirely.
	case !refreshDiskSensors:
		// Disk temperature/health was read recently; reuse it and skip the
		// smartctl / Get-StorageReliabilityCounter probes for this cycle.
		diskSensors := assets.diskSensors
		if runtime.GOOS == "windows" {
			for index := range result.disks {
				disk := &result.disks[index]
				metadata := windowsMetadata.DiskMetadata[disk.SourceKey]
				if metadata.PhysicalDevice != "" {
					disk.PhysicalDevice = metadata.PhysicalDevice
				}
				if sensor, ok := diskSensors[metadata.PhysicalDevice]; ok {
					applyDiskSensorMetadata(disk, sensor)
					temperatureSensors = append(temperatureSensors, sensor.TemperatureSensors...)
				}
			}
		} else {
			for index := range result.disks {
				disk := &result.disks[index]
				if sensor, ok := lookupDiskSensorMetadata(diskSensors, disk.SourceKey, disk.Name, disk.Model, disk.MountPoint); ok {
					applyDiskSensorMetadata(disk, sensor)
					temperatureSensors = append(temperatureSensors, sensor.TemperatureSensors...)
				}
			}
		}
	case runtime.GOOS == "windows":
		windowsDiskSensors := collectWindowsDiskSensorMetadata(windowsMetadata.DiskMetadata)
		assets.diskSensors = windowsDiskSensors
		assets.diskSensorsCollectedAt = time.Now().UTC()
		for index := range result.disks {
			disk := &result.disks[index]
			metadata := windowsMetadata.DiskMetadata[disk.SourceKey]
			if metadata.PhysicalDevice != "" {
				disk.PhysicalDevice = metadata.PhysicalDevice
			}
			if sensor, ok := windowsDiskSensors[metadata.PhysicalDevice]; ok {
				applyDiskSensorMetadata(disk, sensor)
				temperatureSensors = append(temperatureSensors, sensor.TemperatureSensors...)
			}
		}
	case runtime.GOOS == "darwin":
		assets.diskSensors = collectDarwinDiskSensors(result.disks)
		assets.diskSensorsCollectedAt = time.Now().UTC()
		for index := range result.disks {
			if sensor, ok := assets.diskSensors[result.disks[index].SourceKey]; ok {
				applyDiskSensorMetadata(&result.disks[index], sensor)
				temperatureSensors = append(temperatureSensors, sensor.TemperatureSensors...)
			}
		}
	default:
		linuxDiskSensors := collectLinuxDiskSensorMetadata(result.disks)
		assets.diskSensors = linuxDiskSensors
		assets.diskSensorsCollectedAt = time.Now().UTC()
		for index := range result.disks {
			if sensor, ok := lookupDiskSensorMetadata(linuxDiskSensors, result.disks[index].SourceKey, result.disks[index].Name, result.disks[index].Model, result.disks[index].MountPoint); ok {
				applyDiskSensorMetadata(&result.disks[index], sensor)
				temperatureSensors = append(temperatureSensors, sensor.TemperatureSensors...)
			}
		}
	}
	// Record the fresh inventory, then decide whether the device set changed.
	// When it did, clear the timestamps so the next collection re-queries instead
	// of reporting a stale set for up to a full TTL. The comparison uses the
	// count carried in from the previous cycle, before it is overwritten.
	//
	// The change can only bring the next refresh forward, never delay it, and it
	// is rate-limited: a fingerprint that oscillates (a dock, a flaky virtual
	// NIC) must not turn every collection into a refresh, which would undo the
	// cache. hardwareAssetMinRefreshInterval bounds how often a change can force
	// a re-query.
	currentDeviceCount := deviceReferenceCount(result)
	previousDeviceCount := assets.referenceDeviceCount
	if previousDeviceCount != 0 && previousDeviceCount != currentDeviceCount {
		// The disk sensors are keyed by physical device, so a changed device set
		// must invalidate them as well: a new disk must not inherit a cached
		// temperature from a different device.
		assets.diskSensorsCollectedAt = time.Time{}
		if time.Since(assets.collectedAt) >= hardwareAssetMinRefreshInterval {
			assets.collectedAt = time.Time{}
		}
	}
	assets.referenceDeviceCount = currentDeviceCount

	var gpus []gpuDeviceStats
	if runtime.GOOS == "windows" {
		baseAdapters := windowsGPUAdaptersFromRecords(assets.gpuAdapters)
		var perfGpus []gpuDeviceStats
		var nvidiaGpus []gpuDeviceStats
		if plan.gpu {
			perfGpus = collectWindowsGPUPerformance(assets.gpuAdapters)
			nvidiaGpus = collectNvidiaGPUs()
		}
		lhmGpus := hardware.gpus
		appendGPUTemperatureSensors(&temperatureSensors, nvidiaGpus, "nvidia-smi")
		// GPU performance counters are useful as a fallback, but may report a
		// virtual or aggregated engine value instead of the physical adapter's
		// readings. Apply them first so LHM and nvidia-smi can provide
		// authoritative values.
		gpus = mergeGPUStats(baseAdapters, perfGpus, lhmGpus, nvidiaGpus)
		if len(gpus) == 0 {
			gpus = mergeGPUStats(perfGpus, lhmGpus, nvidiaGpus)
		}
	} else if runtime.GOOS == "darwin" {
		gpus = hardware.gpus
		applyDarwinGPUInventory(gpus, assets.darwinDisplays, assets.darwinKexts)
		// The GPU's own IOKit temperature is a real sensor; without this the
		// sensor list stays empty on machines whose SMC exposes no T keys.
		appendGPUTemperatureSensors(&temperatureSensors, gpus, "darwin-iokit")
		hardware.fans = appendDarwinGPUFans(hardware.fans, gpus)
	} else {
		var nvidiaGpus []gpuDeviceStats
		if plan.gpu {
			nvidiaGpus = collectNvidiaGPUs()
		}
		appendGPUTemperatureSensors(&temperatureSensors, nvidiaGpus, "nvidia-smi")
		gpus = mergeGPUStats(hardware.gpus, nvidiaGpus)
	}
	if hardware.cpuTemperatureC != nil && runtime.GOOS != "darwin" {
		applyIntegratedGPUTemperature(gpus, *hardware.cpuTemperatureC)
		appendIntegratedGPUTemperatureSensors(&temperatureSensors, gpus, *hardware.cpuTemperatureC)
	}
	hardware.gpus = gpus
	if hardware.cpuFrequencyMHz == nil {
		hardware.cpuFrequencyMHz = collectWindowsCPUFrequency(cpuFrequencyMHz)
	}
	if hardware.cpuFrequencyMHz == nil && runtime.GOOS == "darwin" && hardware.machine != nil && !hardware.machine.VirtualMachine {
		// Live Intel clocks have no unprivileged source. The agent already runs
		// as root, so it may ask powermetrics, rate-limited and failure-capped.
		if frequency := collectDarwinRealtimeCPUFrequency(); frequency != nil {
			hardware.cpuFrequencyMHz = frequency
			hardware.cpuFrequencySource = "powermetrics"
		}
	}
	if hardware.cpuFrequencyMHz != nil {
		result.cpuFrequencyMHz = hardware.cpuFrequencyMHz
		result.cpuFrequencySource = hardware.cpuFrequencySource
		if len(result.cpuPackages) == 1 {
			result.cpuPackages[0].FrequencyMHz = hardware.cpuFrequencyMHz
		}
	}
	// The rated clock is a hardware fact independent of whether a live reading
	// exists; it must survive on machines that never publish a realtime value.
	result.cpuNominalFrequencyMHz = hardware.cpuNominalFrequencyMHz
	applyCPUPackageTemperatures(result.cpuPackages, hardware.cpuPackageTemperatures)
	applyCPUPackageTemperature(result.cpuPackages, hardware.cpuTemperatureC)
	if runtime.GOOS == "darwin" {
		applyDarwinCPUTopology(result.cpuPackages, hardware)
	}
	sensorBackends := append([]sensorBackendStatus{}, hardware.sensorBackends...)
	sensorBackends = append(sensorBackends, collectPlatformSensorBackends()...)

	result.hardwareCollected = true
	result.machine = hardware.machine
	result.cpuTemperatureC = hardware.cpuTemperatureC
	result.cpuTemperatureSampledAt = hardware.cpuTemperatureSampledAt
	result.memorySpeedMHz = memorySpeedMHz
	result.memorySlotCount = memorySlotCount
	result.memoryFormFactor = memoryFormFactor
	result.memoryType = memoryType
	result.power = hardware.power
	result.battery = hardware.battery
	result.thermal = hardware.thermal
	result.gpus = hardware.gpus
	result.gpuDrivers = windowsMetadata.GpuDrivers
	result.networkMetadata = windowsMetadata.Networks
	result.diskInterfaces = windowsMetadata.DiskInterfaces
	result.diskMetadata = windowsMetadata.DiskMetadata
	if runtime.GOOS == "darwin" {
		// IOKit inventory without SMART: device characteristics and link
		// state are cheap registry reads, unlike the SMART queries above.
		result.diskMetadata = darwinDiskMetadata(result.disks, readDarwinStorageInventory(false))
		result.networkMetadata = collectDarwinNetworkMetadata()
	}
	result.diskSensorMetadata = hardware.diskSensorMetadata
	result.fans = hardware.fans
	result.sensorBackends = sensorBackends
	result.temperatureSensors = mergeTemperatureSensors(nil, temperatureSensors)
	return result, assets
}

func normalizeGPUName(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return ""
	}
	replacements := []string{
		"(r)", "",
		"(tm)", "",
		"corporation", "",
		"with max-q design", "",
		"with max-q", "",
		"with max-p", "",
		"laptop gpu", "",
		"mobile", "",
		"graphics", "",
		"series", "",
		"family", "",
	}
	replacer := strings.NewReplacer(replacements...)
	cleaned := replacer.Replace(lower)
	var b strings.Builder
	for _, r := range cleaned {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		} else {
			b.WriteRune(' ')
		}
	}
	return strings.Join(strings.Fields(b.String()), " ")
}

func matchGPUName(a, b string) bool {
	aTrim := strings.TrimSpace(a)
	bTrim := strings.TrimSpace(b)
	if aTrim == "" || bTrim == "" {
		return false
	}
	if strings.EqualFold(aTrim, bTrim) {
		return true
	}
	normA := normalizeGPUName(aTrim)
	normB := normalizeGPUName(bTrim)
	if normA == "" || normB == "" {
		return false
	}
	if normA == normB {
		return true
	}
	if len(normA) >= 4 && len(normB) >= 4 {
		if strings.Contains(normA, normB) || strings.Contains(normB, normA) {
			return true
		}
	}
	return false
}

func isVirtualGPUAdapter(name, pnpDeviceID string) bool {
	lowerName := strings.ToLower(strings.TrimSpace(name))
	upperPNP := strings.ToUpper(strings.TrimSpace(pnpDeviceID))
	if strings.Contains(lowerName, "virtual display") ||
		strings.Contains(lowerName, "remote display") ||
		strings.Contains(lowerName, "indirect display") ||
		strings.Contains(lowerName, "parsec") ||
		strings.Contains(lowerName, "gameviewer") ||
		strings.Contains(lowerName, "spacedesk") ||
		strings.Contains(lowerName, "sunshine") ||
		strings.Contains(lowerName, "virtual desktop") ||
		strings.Contains(lowerName, "rdpidd") ||
		strings.Contains(lowerName, "citrix") ||
		strings.Contains(lowerName, "idesk") {
		return true
	}
	if strings.HasPrefix(upperPNP, "ROOT\\") ||
		strings.HasPrefix(upperPNP, "SWD\\REMOTEDISPLAY") ||
		strings.Contains(upperPNP, "INDIRECTDISPLAY") {
		return true
	}
	return false
}

func isNvidiaGPUNameOrID(name, id string) bool {
	combined := strings.ToLower(name + " " + id)
	return strings.Contains(combined, "nvidia") ||
		strings.Contains(combined, "geforce") ||
		strings.Contains(combined, "quadro") ||
		strings.Contains(combined, "tesla") ||
		strings.Contains(combined, "rtx") ||
		strings.Contains(combined, "gtx") ||
		strings.Contains(combined, "cmp") ||
		strings.Contains(combined, "ven_10de") ||
		strings.Contains(combined, "ven-10de")
}

func isAmdGPUNameOrID(name, id string) bool {
	combined := strings.ToLower(name + " " + id)
	return strings.Contains(combined, "amd") ||
		strings.Contains(combined, "radeon") ||
		strings.Contains(combined, "advanced micro devices") ||
		strings.Contains(combined, "ven_1002") ||
		strings.Contains(combined, "ven-1002")
}

func isIntelGPUNameOrID(name, id string) bool {
	combined := strings.ToLower(name + " " + id)
	return strings.Contains(combined, "intel") ||
		strings.Contains(combined, "arc") ||
		strings.Contains(combined, "iris") ||
		strings.Contains(combined, "uhd") ||
		strings.Contains(combined, "hd graphics") ||
		strings.Contains(combined, "ven_8086") ||
		strings.Contains(combined, "ven-8086")
}

func gpuVendorFamily(name, id string) string {
	if isNvidiaGPUNameOrID(name, id) {
		return "nvidia"
	}
	if isAmdGPUNameOrID(name, id) {
		return "amd"
	}
	if isIntelGPUNameOrID(name, id) {
		return "intel"
	}
	return ""
}

func mergeGPUStats(base []gpuDeviceStats, overlays ...[]gpuDeviceStats) []gpuDeviceStats {
	return mergeGPUStatsWithOptions(false, base, overlays...)
}

func mergeGPUStatsWithOptions(preserveObservedMemory bool, base []gpuDeviceStats, overlays ...[]gpuDeviceStats) []gpuDeviceStats {
	result := coalesceGPUStats(base)

	for _, overlay := range overlays {
		if len(overlay) == 0 {
			continue
		}
		overlay = coalesceGPUStats(overlay)
		matchedOverlay := make([]bool, len(overlay))
		for index := range result {
			matchIndex := -1
			// 1. Direct ID or Name match
			for overlayIndex, candidate := range overlay {
				if matchedOverlay[overlayIndex] {
					continue
				}
				if (candidate.ID != "" && strings.EqualFold(result[index].ID, candidate.ID)) ||
					matchGPUName(result[index].Name, candidate.Name) {
					matchIndex = overlayIndex
					break
				}
			}

			// 2. Vendor-based ordinal fallback matching
			if matchIndex < 0 {
				targetVendor := gpuVendorFamily(result[index].Name, result[index].ID)
				if targetVendor != "" {
					targetOrdinal := 0
					for i := 0; i < index; i++ {
						if gpuVendorFamily(result[i].Name, result[i].ID) == targetVendor {
							targetOrdinal++
						}
					}
					candidateOrdinal := 0
					for overlayIndex, candidate := range overlay {
						if matchedOverlay[overlayIndex] {
							continue
						}
						if gpuVendorFamily(candidate.Name, candidate.ID) == targetVendor {
							if candidateOrdinal == targetOrdinal {
								matchIndex = overlayIndex
								break
							}
							candidateOrdinal++
						}
					}
				}
			}

			if matchIndex < 0 {
				continue
			}
			matchedOverlay[matchIndex] = true
			candidate := overlay[matchIndex]
			mergeGPUStatsRecord(&result[index], candidate, preserveObservedMemory)
		}

		for overlayIndex, candidate := range overlay {
			if !matchedOverlay[overlayIndex] {
				if resultIndex := findGPUStatsIdentity(result, candidate); resultIndex >= 0 {
					mergeGPUStatsRecord(&result[resultIndex], candidate, preserveObservedMemory)
					continue
				}
				result = append(result, candidate)
			}
		}
	}
	return result
}

// coalesceGPUStats collapses duplicate observations produced by different
// hardware APIs before they reach the dashboard. Windows can expose the same
// physical adapter once through a root LHM node and again through a child or
// performance-counter node, all carrying the same PNP-derived ID.
func coalesceGPUStats(items []gpuDeviceStats) []gpuDeviceStats {
	result := make([]gpuDeviceStats, 0, len(items))
	for _, candidate := range items {
		if index := findGPUStatsIdentity(result, candidate); index >= 0 {
			mergeGPUStatsRecord(&result[index], candidate, false)
			continue
		}
		result = append(result, candidate)
	}
	return result
}

func findGPUStatsIdentity(items []gpuDeviceStats, candidate gpuDeviceStats) int {
	if strings.TrimSpace(candidate.ID) != "" {
		for index := range items {
			if strings.TrimSpace(items[index].ID) != "" && strings.EqualFold(items[index].ID, candidate.ID) {
				return index
			}
		}
	}
	for index := range items {
		if strings.TrimSpace(items[index].ID) == "" || strings.TrimSpace(candidate.ID) == "" {
			if matchGPUName(items[index].Name, candidate.Name) {
				return index
			}
		}
	}
	return -1
}

func mergeGPUStatsRecord(target *gpuDeviceStats, candidate gpuDeviceStats, preserveObservedMemory bool) {
	if candidate.utilizationObserved || candidate.UtilizationPercent > 0 {
		target.UtilizationPercent = candidate.UtilizationPercent
		target.utilizationObserved = true
	}
	if candidate.EncodeUtilizationPercent != nil {
		target.EncodeUtilizationPercent = candidate.EncodeUtilizationPercent
	}
	if candidate.DecodeUtilizationPercent != nil {
		target.DecodeUtilizationPercent = candidate.DecodeUtilizationPercent
	}
	if candidate.FrequencyMHz != nil {
		target.FrequencyMHz = candidate.FrequencyMHz
	}
	if candidate.Integrated {
		target.Integrated = true
	}
	if target.MemoryKind == "" || target.MemoryKind == "unknown" {
		if candidate.MemoryKind != "" {
			target.MemoryKind = candidate.MemoryKind
		}
	}
	if candidate.TemperatureC != nil {
		target.TemperatureC = candidate.TemperatureC
		target.TemperatureSource = candidate.TemperatureSource
	}
	if !preserveObservedMemory || !target.memoryObserved {
		mergeGPUMemoryStats(target, candidate)
	}
	if target.DriverVersion == "" && candidate.DriverVersion != "" {
		target.DriverVersion = candidate.DriverVersion
	}
}

func mergeMissingGPUMemory(previous, next []gpuDeviceStats) []gpuDeviceStats {
	if len(next) == 0 {
		return []gpuDeviceStats{}
	}
	if len(previous) == 0 {
		return next
	}

	// The current slow sample owns utilization, frequency, and temperature.
	// Only carry memory observations forward when a provider temporarily omits
	// them; merging the complete previous GPU record would resurrect stale
	// telemetry (including a previous non-zero utilization) over the current
	// sample.
	result := coalesceGPUStats(next)
	previous = coalesceGPUStats(previous)
	for index := range result {
		previousIndex := findGPUStatsIdentity(previous, result[index])
		if previousIndex < 0 {
			continue
		}
		mergeGPUMemoryStats(&result[index], previous[previousIndex])
	}
	return result
}

func mergeWindowsGPUFallback(primary, fallback []gpuDeviceStats) []gpuDeviceStats {
	return mergeGPUStats(primary, fallback)
}

func applyIntegratedGPUTemperature(gpus []gpuDeviceStats, cpuTemperature float64) {
	if !isValidHardwareTemperature(cpuTemperature) {
		return
	}
	for index := range gpus {
		if !gpus[index].Integrated && !isIntegratedGPUName(gpus[index].Name) {
			continue
		}
		value := cpuTemperature
		gpus[index].TemperatureC = &value
		gpus[index].TemperatureSource = "cpuPackageShared"
		gpus[index].Integrated = true
	}
}

func appendIntegratedGPUTemperatureSensors(sensors *[]temperatureSensorReading, gpus []gpuDeviceStats, cpuTemperature float64) {
	if sensors == nil || !isValidHardwareTemperature(cpuTemperature) {
		return
	}
	for _, gpu := range gpus {
		if !gpu.Integrated && !isIntegratedGPUName(gpu.Name) {
			continue
		}
		value := cpuTemperature
		reading := newTemperatureSensorReading(
			"temperature-derived-gpu-"+sanitizeKey(gpu.ID),
			"cpu-package-shared",
			"derived",
			gpu.Name,
			"gpu",
			gpu.ID,
			"CPU Package shared temperature",
			&value,
			nil,
			nil,
			nil,
			"derived",
			"Integrated GPU has no independent temperature sensor",
		)
		*sensors = append(*sensors, reading)
	}
}

func appendGPUTemperatureSensors(sensors *[]temperatureSensorReading, gpus []gpuDeviceStats, source string) {
	if sensors == nil {
		return
	}
	for _, gpu := range gpus {
		if gpu.TemperatureC == nil {
			continue
		}
		value := *gpu.TemperatureC
		*sensors = append(*sensors, newTemperatureSensorReading(
			"temperature-"+sanitizeKey(source)+"-"+sanitizeKey(gpu.ID),
			source,
			source,
			gpu.Name,
			"gpu",
			gpu.ID,
			"GPU Temperature",
			&value,
			nil,
			nil,
			nil,
			"gpu_core",
			"Alternate GPU temperature source",
		))
	}
}

// A machine with one CPU package has no ambiguity when the hardware probe only
// exposes an aggregate Package/Core temperature. Preserve that value on the
// package record as well as the top-level metric so the server and per-CPU
// charts use the same source. Do not copy an aggregate across multiple
// packages, where it could falsely look like a per-package reading.
func applyCPUPackageTemperature(packages []cpuPackageStats, temperature *float64) {
	if len(packages) != 1 || temperature == nil || !isValidHardwareTemperature(*temperature) {
		return
	}
	if packages[0].TemperatureC == nil {
		value := *temperature
		packages[0].TemperatureC = &value
	}
}

func applyCPUPackageTemperatures(packages []cpuPackageStats, temperatures map[string]*float64) {
	for index := range packages {
		if temperature, ok := temperatures[packages[index].ID]; ok {
			packages[index].TemperatureC = cloneFloat64(temperature)
		}
	}
}

func isIntegratedGPUName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return false
	}
	if strings.Contains(lower, "arc") || strings.Contains(lower, "rx ") || strings.Contains(lower, "firepro") {
		return false
	}
	return (strings.Contains(lower, "intel") && (strings.Contains(lower, "uhd") || strings.Contains(lower, "iris") || strings.Contains(lower, "hd graphics"))) ||
		(strings.Contains(lower, "amd") && strings.Contains(lower, "radeon") && strings.Contains(lower, "graphics")) ||
		strings.Contains(lower, "integrated") || strings.Contains(lower, "apu")
}

func gpuMemoryKindForAdapter(name string, adapterRAM uint64) string {
	if isIntegratedGPUName(name) {
		return "shared"
	}
	if adapterRAM > 0 {
		return "dedicated"
	}
	return "unknown"
}

func gpuMemoryTotalForAdapter(name string, adapterRAM uint64) uint64 {
	if isIntegratedGPUName(name) {
		return 0
	}
	return adapterRAM
}

func mergeGPUMemoryStats(target *gpuDeviceStats, candidate gpuDeviceStats) {
	candidateKind := normalizeGPUMemoryKind(candidate.MemoryKind)
	targetKind := normalizeGPUMemoryKind(target.MemoryKind)
	if targetKind != "" && targetKind != "unknown" && candidateKind != "" && candidateKind != "unknown" && targetKind != candidateKind {
		return
	}
	if targetKind != "" && targetKind != "unknown" && candidateKind == "unknown" {
		return
	}
	if targetKind == "" || targetKind == "unknown" {
		if candidateKind != "" {
			target.MemoryKind = candidateKind
		}
	}
	candidateObserved := candidate.memoryObserved || candidate.MemoryTotalBytes > 0 || candidate.MemoryUsedBytes > 0
	if !candidateObserved {
		return
	}
	if candidate.MemoryTotalBytes > target.MemoryTotalBytes {
		// Multiple Windows providers may report the same adapter with different
		// scopes (for example a small child-node budget and a full shared-memory
		// view). Keep the observation with the larger known capacity.
		target.MemoryTotalBytes = candidate.MemoryTotalBytes
	}
	if candidate.memoryObserved || candidate.MemoryUsedBytes > 0 {
		if candidate.MemoryUsedBytes > target.MemoryUsedBytes {
			target.MemoryUsedBytes = candidate.MemoryUsedBytes
		}
	}
	target.memoryObserved = target.memoryObserved || candidate.memoryObserved
	if target.MemoryTotalBytes > 0 && target.MemoryTotalBytes < target.MemoryUsedBytes {
		target.MemoryTotalBytes = target.MemoryUsedBytes
	}
}

func normalizeGPUMemoryKind(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "dedicated":
		return "dedicated"
	case "shared":
		return "shared"
	case "unified":
		return "unified"
	case "unknown":
		return "unknown"
	default:
		return ""
	}
}

// collectLinuxMemoryMetadata reads the static memory inventory from dmidecode.
// It is a root-only helper; a missing binary or an unreadable SMBIOS table is a
// normal, silent "no data" result.
func collectLinuxMemoryMetadata() (linuxMemoryMetadata, bool) {
	if runtime.GOOS != "linux" {
		return linuxMemoryMetadata{}, false
	}
	if _, err := exec.LookPath("dmidecode"); err != nil {
		return linuxMemoryMetadata{}, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	output, err := probeRunner(ctx, "dmidecode", "--type", "memory")
	if err != nil {
		return linuxMemoryMetadata{}, false
	}
	return parseDmidecodeMemory(output)
}

// parseDmidecodeMemory turns `dmidecode --type memory` output into the static
// memory inventory. It is pure so the parsing can be tested without dmidecode.
// A document with no populated modules returns ok=false.
func parseDmidecodeMemory(output []byte) (linuxMemoryMetadata, bool) {
	type module struct {
		populated          bool
		speedMHz           float64
		configuredSpeedMHz float64
		formFactor         string
	}
	modules := []module{}
	current := module{}
	flush := func() {
		if current.populated {
			modules = append(modules, current)
		}
		current = module{}
	}
	for _, rawLine := range strings.Split(string(output), "\n") {
		line := strings.TrimSpace(rawLine)
		switch {
		case strings.HasPrefix(line, "Memory Device"):
			flush()
		case strings.HasPrefix(line, "Size:"):
			current.populated = !strings.Contains(strings.ToLower(line), "no module installed") && !strings.Contains(strings.ToLower(line), "unknown")
		case strings.HasPrefix(line, "Speed:"):
			current.speedMHz = parseMemorySpeedMHz(line)
		case strings.HasPrefix(line, "Configured Memory Speed:"):
			current.configuredSpeedMHz = parseMemorySpeedMHz(line)
		case strings.HasPrefix(line, "Form Factor:"):
			current.formFactor = strings.TrimSpace(strings.TrimPrefix(line, "Form Factor:"))
		}
	}
	flush()
	if len(modules) == 0 {
		return linuxMemoryMetadata{}, false
	}
	speeds := []float64{}
	formFactor := ""
	for _, item := range modules {
		speed := item.configuredSpeedMHz
		if speed <= 0 {
			speed = item.speedMHz
		}
		if speed > 0 {
			speeds = append(speeds, speed)
		}
		if formFactor == "" {
			formFactor = item.formFactor
		}
	}
	return linuxMemoryMetadata{
		speedMHz:   averagePointer(speeds),
		slotCount:  intPointer(len(modules)),
		formFactor: formFactor,
	}, true
}

func parseMemorySpeedMHz(line string) float64 {
	colon := strings.Index(line, ":")
	if colon < 0 {
		return 0
	}
	for _, field := range strings.Fields(line[colon+1:]) {
		value, err := strconv.ParseFloat(strings.TrimSpace(field), 64)
		if err == nil && value > 0 {
			return value
		}
	}
	return 0
}

func intPointer(value int) *int {
	return &value
}

func collectPlatformSensorBackends() []sensorBackendStatus {
	if runtime.GOOS == "darwin" {
		return []sensorBackendStatus{
			{ID: "darwin-mach", Label: "Darwin Mach / sysctl", OK: true, Detail: "CPU 时间、内存及系统枚举；单项可用性以 metricQuality 为准"},
			optionalCommandBackend("smartmontools", "smartctl", "smartctl", "磁盘温度与健康，按设备/权限暴露"),
		}
	}
	if runtime.GOOS == "linux" {
		return []sensorBackendStatus{
			{ID: "linux-procfs-gopsutil", Label: "Linux procfs / gopsutil", OK: true, Detail: "CPU、内存、进程、磁盘 IO 和网络计数可用"},
			{ID: "linux-sysfs", Label: "Linux sysfs", OK: true, Detail: "网卡链路速度和磁盘型号按系统暴露情况读取"},
			optionalCommandBackend("lm-sensors", "lm-sensors", "sensors", "CPU 温度和风扇传感器"),
			optionalCommandBackend("smartmontools", "smartctl", "smartctl", "磁盘温度和健康信息"),
			optionalCommandBackend("nvidia-smi", "NVIDIA SMI", "nvidia-smi", "NVIDIA GPU 指标"),
		}
	}
	return []sensorBackendStatus{
		{ID: "windows-wmi", Label: "Windows WMI", OK: true, Detail: "系统、内存、网卡和磁盘元数据可用；温度/风扇数值需硬件驱动暴露"},
		{ID: "windows-performance-counters", Label: "Windows 性能计数器", OK: true, Detail: "CPU、磁盘、网络和 GPU Engine/Adapter Memory 计数器可用"},
		optionalCommandBackend("smartmontools", "smartctl", "smartctl.exe", "磁盘温度和健康信息"),
		optionalCommandBackend("nvidia-smi", "NVIDIA SMI", "nvidia-smi.exe", "NVIDIA GPU 指标"),
	}
}

func optionalCommandBackend(id, label, command, capability string) sensorBackendStatus {
	if _, err := exec.LookPath(command); err == nil {
		return sensorBackendStatus{ID: id, Label: label, OK: true, Detail: capability + "组件可执行"}
	}
	return sensorBackendStatus{ID: id, Label: label, OK: false, Detail: "未安装或不可执行；" + capability + "不可用"}
}

func encodePowerShellCommand(script string) string {
	encoded := utf16.Encode([]rune(script))
	bytesValue := make([]byte, len(encoded)*2)
	for index, value := range encoded {
		binary.LittleEndian.PutUint16(bytesValue[index*2:], value)
	}
	return base64.StdEncoding.EncodeToString(bytesValue)
}

// probeCommandRunner runs one probe command and returns its combined output.
// The production implementation records the spawn and delegates to
// exec.CommandContext; tests substitute a runner to assert that a warmed cache
// skips the probe entirely.
type probeCommandRunner func(ctx context.Context, name string, args ...string) ([]byte, error)

// startCountedProbe starts command and records the spawn only after the OS
// confirmed that the process exists. A missing binary or an already-cancelled
// context never creates a probe process, so counting before Start reported
// probes that never ran and inflated the audit counters.
func startCountedProbe(command *exec.Cmd, name string) ([]byte, error) {
	configureBackgroundCommand(command)
	var stdout bytes.Buffer
	command.Stdout = &stdout
	if err := command.Start(); err != nil {
		return nil, err
	}
	recordProbeSpawn(name)
	if err := command.Wait(); err != nil {
		return stdout.Bytes(), err
	}
	return stdout.Bytes(), nil
}

func execProbeCommand(ctx context.Context, name string, args ...string) ([]byte, error) {
	return startCountedProbe(exec.CommandContext(ctx, name, args...), name)
}

// probeRunner is the runner used by the collector and the sensor helper. It is
// a variable so a test can prove the cache path removed a real process spawn.
var probeRunner probeCommandRunner = execProbeCommand

var defaultProbeRunnerPtr = reflect.ValueOf(execProbeCommand).Pointer()

func isDefaultProbeRunner() bool {
	if probeRunner == nil {
		return false
	}
	return reflect.ValueOf(probeRunner).Pointer() == defaultProbeRunnerPtr
}

// windowsCPUFallbackProbe is the Win32_Processor projection that fills L3
// cache sizes gopsutil cannot read. It is a variable so a test can prove the
// inventory TTL removed the per-cycle PowerShell spawn.
var windowsCPUFallbackProbe = collectWindowsCPUPackagesFallback

func runWindowsPowerShell(ctx context.Context, script string, environment ...string) ([]byte, error) {
	normalizedScript := strings.Join([]string{
		"[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
		"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
		"$OutputEncoding = [System.Text.Encoding]::UTF8",
		"$ProgressPreference = 'SilentlyContinue'",
		script,
	}, "; ")
	command := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePowerShellCommand(normalizedScript))
	if len(environment) > 0 {
		command.Env = append(os.Environ(), environment...)
	}
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := startCountedProbe(command, "powershell")
	if err == nil {
		return output, nil
	}
	if detail := strings.TrimSpace(stderr.String()); detail != "" {
		return output, fmt.Errorf("%w；PowerShell stderr: %s", err, detail)
	}
	return output, err
}

func collectCPUPackages(cachedFallback []cpuPackageStats) (*float64, []cpuPackageStats, error) {
	infoCtx, infoCancel := context.WithTimeout(context.Background(), cpuPackagesTimeout)
	defer infoCancel()
	info, err := cpu.InfoWithContext(infoCtx)
	if err != nil {
		if runtime.GOOS == "windows" {
			if frequency, packages, fallbackErr := windowsCPUFallbackProbe(); fallbackErr == nil {
				return frequency, packages, nil
			}
		}
		return nil, nil, newCollectorIssueError(logCategoryCPUSlow, err)
	}
	countsCtx, countsCancel := context.WithTimeout(context.Background(), cpuPackagesTimeout)
	defer countsCancel()
	logicalCount, _ := cpu.CountsWithContext(countsCtx, true)
	physicalCount, _ := cpu.CountsWithContext(countsCtx, false)
	packageIDs := cpuPackageIDs(info)

	type packageAccumulator struct {
		id           string
		name         string
		model        string
		coreCount    int
		logicalCount int
		l3CacheBytes uint64
		frequencies  []float64
	}

	packages := map[string]*packageAccumulator{}
	order := []string{}
	allFrequencies := []float64{}

	for index, entry := range info {
		key := cpuPackageIDForInfoIndex(index, info, packageIDs)
		if _, exists := packages[key]; !exists {
			name := entry.ModelName
			if name == "" {
				name = fmt.Sprintf("CPU %d", len(packages)+1)
			}
			packages[key] = &packageAccumulator{
				id:    key,
				name:  name,
				model: entry.ModelName,
			}
			order = append(order, key)
		}
		current := packages[key]
		current.coreCount += int(entry.Cores)
		if entry.Mhz > 0 && runtime.GOOS != "darwin" {
			current.frequencies = append(current.frequencies, entry.Mhz)
			allFrequencies = append(allFrequencies, entry.Mhz)
		}
		if entry.CacheSize > 0 {
			cacheBytes := uint64(entry.CacheSize) * 1024
			if cacheBytes > current.l3CacheBytes {
				current.l3CacheBytes = cacheBytes
			}
		}
		if len(packages) == 1 && len(info) == 1 {
			current.logicalCount = logicalCount
			if physicalCount > 0 {
				current.coreCount = physicalCount
			}
		}
		if current.name == "" {
			current.name = fmt.Sprintf("CPU %d", index+1)
		}
	}

	if len(packages) == 0 {
		if runtime.GOOS == "windows" {
			if frequency, fallbackPackages, fallbackErr := windowsCPUFallbackProbe(); fallbackErr == nil {
				return frequency, fallbackPackages, nil
			}
		}
		return nil, []cpuPackageStats{}, nil
	}

	// gopsutil maps Win32_Processor.NumberOfLogicalProcessors to InfoStat.Cores.
	// Use the separate topology query for a single Windows socket so the UI does
	// not report logical processors as physical cores.
	if runtime.GOOS == "windows" && len(packages) == 1 {
		for _, entry := range packages {
			if physicalCount > 0 {
				entry.coreCount = physicalCount
			}
			if logicalCount > 0 {
				entry.logicalCount = logicalCount
			}
		}
	}

	fallbackLogical := 0
	if len(packages) > 0 && logicalCount > 0 {
		fallbackLogical = int(math.Max(1, math.Round(float64(logicalCount)/float64(len(packages)))))
	}

	result := make([]cpuPackageStats, 0, len(order))
	for _, key := range order {
		entry := packages[key]
		freq := averagePointer(entry.frequencies)
		logical := entry.logicalCount
		if logical == 0 {
			logical = fallbackLogical
		}
		socketIndex := len(result)
		if parsed, parseErr := strconv.Atoi(strings.TrimPrefix(key, "cpu-")); parseErr == nil && parsed >= 0 {
			socketIndex = parsed
		}
		result = append(result, cpuPackageStats{
			ID:           entry.id,
			Name:         entry.name,
			SocketIndex:  socketIndex,
			Model:        entry.model,
			CoreCount:    entry.coreCount,
			LogicalCount: logical,
			L3CacheBytes: entry.l3CacheBytes,
			FrequencyMHz: freq,
		})
	}

	// L3 cache sizes come from the Win32_Processor fallback that the Windows
	// inventory refresh runs once per TTL. A failed or missing refresh simply
	// leaves the field at zero until the next one, instead of spawning
	// PowerShell on every slow cycle for a value that never changes.
	if runtime.GOOS == "windows" && len(cachedFallback) > 0 {
		for index := range result {
			if result[index].L3CacheBytes == 0 && index < len(cachedFallback) {
				result[index].L3CacheBytes = cachedFallback[index].L3CacheBytes
			}
		}
	}

	sort.Slice(result, func(i, j int) bool {
		return result[i].ID < result[j].ID
	})

	return averagePointer(allFrequencies), result, nil
}

type windowsCPUPackageRecord struct {
	ID              string  `json:"id"`
	Name            string  `json:"name"`
	Model           string  `json:"model"`
	CoreCount       int     `json:"coreCount"`
	LogicalCount    int     `json:"logicalCount"`
	FrequencyMHz    float64 `json:"frequencyMHz"`
	MaxFrequencyMHz float64 `json:"maxFrequencyMHz"`
	L3CacheKB       uint64  `json:"l3CacheKB"`
}

func collectWindowsCPUPackagesFallback() (*float64, []cpuPackageStats, error) {
	if runtime.GOOS != "windows" {
		return nil, nil, errors.New("Windows CPU package fallback is only available on Windows")
	}
	if freq, pkgs, ok := nativeWindowsCPUPackagesFallback(); ok {
		return freq, pkgs, nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), cpuPackagesTimeout)
	defer cancel()
	commandText := `$ErrorActionPreference='Stop'; $rows=@(Get-CimInstance Win32_Processor | ForEach-Object { [pscustomobject]@{ id=[string]$_.DeviceID; name=[string]$_.Name; model=[string]$_.Name; coreCount=[int]$_.NumberOfCores; logicalCount=[int]$_.NumberOfLogicalProcessors; frequencyMHz=[double]$_.CurrentClockSpeed; maxFrequencyMHz=[double]$_.MaxClockSpeed; l3CacheKB=[UInt64]$_.L3CacheSize } }); @($rows) | ConvertTo-Json -Depth 4 -Compress`
	output, err := runWindowsPowerShell(ctx, commandText)
	if err != nil {
		return nil, nil, err
	}
	records, err := decodeJSONList[windowsCPUPackageRecord](bytes.TrimSpace(output))
	if err != nil {
		return nil, nil, err
	}

	packages := make([]cpuPackageStats, 0, len(records))
	frequencies := make([]float64, 0, len(records))
	for index, record := range records {
		id := strings.TrimSpace(record.ID)
		if id == "" {
			id = fmt.Sprintf("CPU%d", index)
		}
		name := strings.TrimSpace(record.Name)
		if name == "" {
			name = fmt.Sprintf("CPU %d", index+1)
		}
		model := strings.TrimSpace(record.Model)
		frequency := record.FrequencyMHz
		if frequency <= 0 {
			frequency = record.MaxFrequencyMHz
		}
		if frequency > 0 {
			frequencies = append(frequencies, frequency)
		}
		var frequencyPointer *float64
		if frequency > 0 {
			value := frequency
			frequencyPointer = &value
		}
		packages = append(packages, cpuPackageStats{
			ID:           "cpu-" + sanitizeKey(id),
			Name:         name,
			SocketIndex:  index,
			Model:        model,
			CoreCount:    record.CoreCount,
			LogicalCount: record.LogicalCount,
			L3CacheBytes: record.L3CacheKB * 1024,
			FrequencyMHz: frequencyPointer,
		})
	}
	return averagePointer(frequencies), packages, nil
}

type hardwareSensorSnapshot struct {
	HardwareType    string                   `json:"hardwareType"`
	Name            string                   `json:"name"`
	InstanceID      string                   `json:"instanceId"`
	TemperatureC    *float64                 `json:"temperatureC"`
	HealthPercent   *float64                 `json:"healthPercent"`
	HealthStatus    string                   `json:"healthStatus"`
	HealthReason    string                   `json:"healthReason"`
	SmartAttributes []hardwareSmartAttribute `json:"smartAttributes"`
	Sensors         []hardwareSensor         `json:"sensors"`
}

type hardwareSensorCache struct {
	UpdatedAt string                   `json:"updatedAt"`
	Snapshots []hardwareSensorSnapshot `json:"snapshots"`
}

type hardwarePawnIOStatus struct {
	Available bool   `json:"available"`
	Installed *bool  `json:"installed"`
	Loaded    *bool  `json:"loaded"`
	Version   string `json:"version"`
	Error     string `json:"error"`
}

type hardwareSensorProbeResult struct {
	Snapshots []hardwareSensorSnapshot `json:"snapshots"`
	PawnIO    hardwarePawnIOStatus     `json:"pawnIo"`
}

type hardwareSensor struct {
	SensorType string   `json:"sensorType"`
	Name       string   `json:"name"`
	Identifier string   `json:"identifier,omitempty"`
	Value      *float64 `json:"value"`
}

type hardwareSmartAttribute struct {
	ID        int     `json:"id"`
	Name      string  `json:"name"`
	Value     float64 `json:"value"`
	Threshold float64 `json:"threshold"`
}

type hardwareSensorMetrics struct {
	machine                 *machineProfile
	power                   *powerStats
	battery                 *batteryStats
	thermal                 *thermalStats
	cpuClusters             []cpuClusterStats
	cpuL2CacheBytes         uint64
	cpuL3CacheBytes         uint64
	cpuFrequencyMHz         *float64
	cpuFrequencySource      string
	cpuNominalFrequencyMHz  *float64
	cpuTemperatureC         *float64
	cpuPackageTemperatures  map[string]*float64
	cpuTemperatureSource    string
	cpuTemperatureSampledAt string
	gpus                    []gpuDeviceStats
	fans                    []fanSensorStats
	diskSensorMetadata      map[string]diskSensorMetadata
	sensorBackends          []sensorBackendStatus
	temperatureSensors      []temperatureSensorReading
}

// hardwareMonitorDLLPathResolver resolves the bundled/installed
// LibreHardwareMonitorLib.dll path. It is a variable so tests can prove the
// Windows ARM64 path returns before touching the x64-only library assets.
var hardwareMonitorDLLPathResolver = resolveHardwareMonitorPath

// windowsLHMProbeRunner runs the PowerShell LibreHardwareMonitor probe when no
// fresh SYSTEM helper cache exists. It is a variable so tests can prove the
// Windows x64 path invokes the LHM probe while Windows ARM64 never does.
var windowsLHMProbeRunner = collectWindowsHardwareSnapshotsWithPowerShell

// LibreHardwareMonitor exposes live clocks, including CPU boost clocks, where WMI often reports a nominal value.
//
// `gpuAdapters` is the shared inventory's adapter list, used to stamp the LHM
// snapshots with PNP ids without a second Win32_VideoController query.
func collectHardwareSensors(gpuAdapters []windowsGPUAdapterRecord) hardwareSensorMetrics {
	return collectHardwareSensorsForPlatform(runtime.GOOS, runtime.GOARCH, gpuAdapters)
}

// collectHardwareSensorsForPlatform is collectHardwareSensors parameterized by
// platform so tests on any host can cover the Windows x64 and Windows ARM64
// contracts without mutating runtime.GOOS/GOARCH.
func collectHardwareSensorsForPlatform(goos, goarch string, gpuAdapters []windowsGPUAdapterRecord) hardwareSensorMetrics {
	goos = strings.ToLower(strings.TrimSpace(goos))
	if goos == "darwin" {
		return collectDarwinHardwareSensors()
	}
	if goos == "linux" {
		return collectLinuxHardwareSensors()
	}
	if goos != "windows" {
		return hardwareSensorMetrics{
			gpus:               []gpuDeviceStats{},
			fans:               []fanSensorStats{},
			diskSensorMetadata: map[string]diskSensorMetadata{},
			sensorBackends:     []sensorBackendStatus{},
		}
	}
	// Windows ARM64 has no functional end-to-end LHM kernel sensor stack:
	// LibreHardwareMonitor's official Release assets are x64-only and its ARM64
	// CPU/opcode support is unmerged (issue #1162, PR #1945). PawnIO's ARM64
	// signed driver exists upstream but is not shipped, installed or used on
	// ARM64. Return before resolving the library, reading the SYSTEM cache,
	// looking for a FanControl install or spawning PowerShell/.NET/LHM worker
	// processes: even if x64-only assets are present they must never be invoked.
	// Standard WMI/CIM, performance-counter, nvidia-smi, smartctl and disk-SMART
	// paths are collected outside this function and keep working on ARM64.
	if windowsKernelSensorProbingDegraded(goos, goarch) {
		return degradedWindowsKernelSensorMetrics()
	}

	dllPath := hardwareMonitorDLLPathResolver()
	if dllPath == "" {
		return hardwareSensorMetrics{
			gpus:               []gpuDeviceStats{},
			fans:               []fanSensorStats{},
			diskSensorMetadata: map[string]diskSensorMetadata{},
			sensorBackends: []sensorBackendStatus{{
				ID:     "librehardwaremonitor",
				Label:  "LibreHardwareMonitor",
				OK:     false,
				Detail: "未找到 LibreHardwareMonitorLib.dll；将尝试使用 Windows 标准 GPU 性能计数器",
			}},
		}
	}

	// Prefer the recent SYSTEM helper snapshot when one exists.
	//
	// The machine-scope install registers a scheduled task that runs the exact
	// same PowerShell LHM probe every hardwareSensorHelperInterval and writes
	// this cache. Running our own probe on top of that meant the LHM sensor path
	// executed several times per minute while only the newest result was read.
	// A fresh cache is the same data from the same probe, read from disk instead
	// of spawned again; an absent or stale cache falls through to the live probe.
	if snapshots, updatedAt, ok := cachedHardwareSnapshots(hardwareSensorCachePath()); ok {
		aligned := alignWindowsHardwareGPUIdentifiers(snapshots, gpuAdapters)
		metrics := mapHardwareSensors(aligned)
		metrics.sensorBackends = []sensorBackendStatus{{
			ID:     "librehardwaremonitor",
			Label:  "LibreHardwareMonitor",
			OK:     true,
			Detail: hardwareSensorDetail(metrics, "SYSTEM 硬件传感器缓存", dllPath) + "；采样时间 " + updatedAt,
		}}
		return metrics
	}

	// The bundled LibreHardwareMonitor library is the Windows-compatible
	// build used by the existing PowerShell integration. Its mutex setup uses
	// the .NET Framework constructor, which is not callable from the .NET 10
	// probe. Keep PowerShell as the primary path so CPU/PawnIO sensors are not
	// lost to an incompatible optional probe, while retaining the .NET probe as
	// a fallback for future compatible monitor libraries.
	powerShellSnapshots, powerShellErr := windowsLHMProbeRunner(dllPath)
	if powerShellErr == nil {
		powerShellSnapshots = alignWindowsHardwareGPUIdentifiers(powerShellSnapshots, gpuAdapters)
		metrics := applyPrivilegedHardwareTemperature(mapHardwareSensors(powerShellSnapshots))
		metrics.sensorBackends = []sensorBackendStatus{{
			ID:     "librehardwaremonitor",
			Label:  "LibreHardwareMonitor",
			OK:     true,
			Detail: hardwareSensorDetail(metrics, "PowerShell 传感器探针", dllPath),
		}}
		return metrics
	}

	probeDetail := hardwareMonitorLibraryDetail(dllPath) + "；PowerShell 传感器探针读取失败：" + powerShellErr.Error()
	if probePath := resolveHardwareMonitorProbePath(); probePath != "" {
		if snapshots, pawnIO, probeErr := collectWindowsHardwareSnapshotsWithDotnetProbe(probePath, dllPath); probeErr == nil {
			snapshots = alignWindowsHardwareGPUIdentifiers(snapshots, gpuAdapters)
			metrics := applyPrivilegedHardwareTemperature(mapHardwareSensors(snapshots))
			metrics.sensorBackends = []sensorBackendStatus{{
				ID:     "librehardwaremonitor",
				Label:  "LibreHardwareMonitor",
				OK:     true,
				Detail: hardwareSensorDetail(metrics, ".NET 传感器探针", dllPath) + formatHardwarePawnIOStatus(pawnIO) + probeDetail,
			}}
			return metrics
		} else {
			probeDetail += "；.NET 传感器探针读取失败：" + probeErr.Error()
		}
	}

	metrics := applyPrivilegedHardwareTemperature(hardwareSensorMetrics{
		gpus:               []gpuDeviceStats{},
		fans:               []fanSensorStats{},
		diskSensorMetadata: map[string]diskSensorMetadata{},
		sensorBackends: []sensorBackendStatus{{
			ID:     "librehardwaremonitor",
			Label:  "LibreHardwareMonitor",
			OK:     false,
			Detail: "读取失败：" + probeDetail,
		}},
	})
	return metrics
}

// cachedHardwareSnapshots returns the SYSTEM helper's fresh sensor snapshots, if
// any. On non-Windows platforms the privileged helper does not exist, so this is
// always false there.
func cachedHardwareSnapshots(path string) (snapshots []hardwareSensorSnapshot, updatedAt string, ok bool) {
	cache, err := readHardwareSensorCache(path)
	if err != nil || len(cache.Snapshots) == 0 {
		return nil, "", false
	}
	return cache.Snapshots, cache.UpdatedAt, true
}

// hardwareSensorHelperCollectionEnabled reports whether the machine currently
// wants collection. The helper reads the same configuration document the
// collector does and pauses when recording or upload is switched off.
func hardwareSensorHelperCollectionEnabled() bool {
	configPath := strings.TrimSpace(os.Getenv("DSC_AGENT_CONFIG_FILE"))
	if configPath == "" {
		configPath = agentconfig.ConfigPath(agentconfig.ResolveDir(""))
	}
	config, _, err := agentconfig.Load(configPath)
	if err != nil {
		// An unreadable document must not silence the sensors; keep probing.
		return true
	}
	return config.DataRecordingEnabled && config.CloudSyncEnabled
}

// lowerCurrentProcessPriority is implemented per platform (priority_windows.go
// lowers the priority; other platforms treat it as a no-op).

func hardwareSensorCachePath() string {
	if configured := strings.TrimSpace(os.Getenv("DSC_HARDWARE_SENSOR_CACHE")); configured != "" {
		return configured
	}
	return defaultHardwareSensorCachePath
}

func applyPrivilegedHardwareTemperature(metrics hardwareSensorMetrics) hardwareSensorMetrics {
	// Never read the SYSTEM sensor cache on Windows ARM64: that cache can only
	// come from the LHM helper, which runs on x64 only, and must not be surfaced
	// on a platform where end-to-end kernel sensor probing is unsupported.
	if runtime.GOOS != "windows" || !hostWindowsKernelSensorProbingSupported() {
		return metrics
	}

	cache, err := readHardwareSensorCache(hardwareSensorCachePath())
	if err != nil {
		return metrics
	}
	cachedMetrics := mapHardwareSensors(cache.Snapshots)
	if cachedMetrics.cpuTemperatureC == nil && len(cachedMetrics.temperatureSensors) == 0 {
		return metrics
	}
	if metrics.cpuTemperatureC == nil && cachedMetrics.cpuTemperatureC != nil {
		metrics.cpuTemperatureC = cachedMetrics.cpuTemperatureC
		metrics.cpuTemperatureSource = "SYSTEM 硬件传感器缓存"
		metrics.cpuTemperatureSampledAt = cache.UpdatedAt
		for _, reading := range cachedMetrics.temperatureSensors {
			if reading.Role != "cpu_package" && reading.Role != "cpu_core" {
				continue
			}
			reading.Note = strings.TrimSpace(reading.Note + "；缓存采样时间 " + cache.UpdatedAt)
			reading.ObservedAt = cache.UpdatedAt
			metrics.temperatureSensors = mergeTemperatureSensors(metrics.temperatureSensors, []temperatureSensorReading{reading})
		}
		metrics.sensorBackends = append(metrics.sensorBackends, sensorBackendStatus{
			ID: "privileged-hardware-cache", Label: "SYSTEM 硬件传感器缓存", OK: true,
			Detail: "最近采样时间 " + cache.UpdatedAt,
		})
	}
	return metrics
}

func mergeTemperatureSensors(previous, next []temperatureSensorReading) []temperatureSensorReading {
	if len(previous) == 0 {
		return append([]temperatureSensorReading{}, next...)
	}
	if len(next) == 0 {
		return append([]temperatureSensorReading{}, previous...)
	}
	merged := make(map[string]temperatureSensorReading, len(previous)+len(next))
	order := make([]string, 0, len(previous)+len(next))
	for _, reading := range append(append([]temperatureSensorReading{}, previous...), next...) {
		key := reading.ID
		if strings.TrimSpace(key) == "" {
			key = reading.Source + "-" + reading.Hardware + "-" + reading.RawName
		}
		if _, exists := merged[key]; !exists {
			order = append(order, key)
		}
		merged[key] = reading
	}
	result := make([]temperatureSensorReading, 0, len(order))
	for _, key := range order {
		result = append(result, merged[key])
	}
	return result
}

func readHardwareSensorCache(path string) (hardwareSensorCache, error) {
	var cache hardwareSensorCache
	raw, err := os.ReadFile(path)
	if err != nil {
		return cache, err
	}
	if err := json.Unmarshal(raw, &cache); err != nil {
		return cache, err
	}
	updatedAt, err := time.Parse(time.RFC3339, strings.TrimSpace(cache.UpdatedAt))
	if err != nil || time.Since(updatedAt) > hardwareSensorCacheMaxAge {
		return hardwareSensorCache{}, fmt.Errorf("hardware sensor cache is stale")
	}
	return cache, nil
}

func writeHardwareSensorCache(path string, snapshots []hardwareSensorSnapshot) error {
	cache := hardwareSensorCache{
		UpdatedAt: time.Now().UTC().Format(time.RFC3339),
		Snapshots: snapshots,
	}
	raw, err := json.Marshal(cache)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	temporary := path + ".tmp"
	if err := os.WriteFile(temporary, raw, 0o644); err != nil {
		return err
	}
	if err := os.Rename(temporary, path); err != nil {
		_ = os.Remove(path)
		if retryErr := os.Rename(temporary, path); retryErr != nil {
			_ = os.Remove(temporary)
			return err
		}
	}
	return nil
}

func runHardwareSensorHelper(args []string) error {
	return runHardwareSensorHelperForPlatform(runtime.GOOS, runtime.GOARCH, args)
}

// runHardwareSensorHelperForPlatform is runHardwareSensorHelper parameterized
// by platform. Windows ARM64 has no functional LHM kernel sensor stack
// (x64-only Release assets, unmerged ARM64 CPU/opcode support; the PawnIO ARM64
// driver is not shipped/installed/used), so the helper exits cleanly instead of
// running a PowerShell LHM probe loop; all other platforms keep the existing
// behaviour.
func runHardwareSensorHelperForPlatform(goos, goarch string, args []string) error {
	if !strings.EqualFold(strings.TrimSpace(goos), "windows") {
		return errors.New("hardware sensor helper is only available on Windows")
	}
	if windowsKernelSensorProbingDegraded(goos, goarch) {
		log.Printf("hardware sensor helper: not probing on Windows %s (no signed kernel sensor driver/library support); standard metrics are collected in-process", goarch)
		return nil
	}
	outputPath := commandArgument(args, "--output")
	if outputPath == "" {
		outputPath = hardwareSensorCachePath()
	}
	// The helper is a SYSTEM scheduled task and would otherwise keep spawning a
	// PowerShell LHM probe every interval even when the machine has collection
	// turned off. Lower its CPU scheduling priority: it keeps the SYSTEM token
	// needed for the sensors, but yields to interactive work.
	lowerCurrentProcessPriority()
	stopContext, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	defer closeWindowsHardwareWorker()

	for {
		if !hardwareSensorHelperCollectionEnabled() {
			closeWindowsHardwareWorker()
			// No collection is being asked for: stop probing entirely and wait
			// for the loop's own wake-up rather than writing a cache nobody reads.
			if !waitForNextCycle(stopContext.Done(), hardwareSensorHelperInterval) {
				return nil
			}
			continue
		}
		dllPath := resolveHardwareMonitorPath()
		if dllPath == "" {
			log.Printf("hardware sensor helper: LibreHardwareMonitorLib.dll not found")
		} else if snapshots, err := collectWindowsHardwareSnapshotsWithPowerShell(dllPath); err != nil {
			log.Printf("hardware sensor helper probe failed: %v", err)
		} else if err := writeHardwareSensorCache(outputPath, snapshots); err != nil {
			log.Printf("hardware sensor helper cache write failed: %v", err)
		}
		if !waitForNextCycle(stopContext.Done(), hardwareSensorHelperInterval) {
			return nil
		}
	}
}

func commandArgument(args []string, name string) string {
	for index := 0; index+1 < len(args); index++ {
		if args[index] == name {
			return strings.TrimSpace(args[index+1])
		}
	}
	return ""
}

func installHardwareSensorHelper() error {
	return installHardwareSensorHelperForPlatform(runtime.GOOS, runtime.GOARCH)
}

// installHardwareSensorHelperForPlatform is installHardwareSensorHelper
// parameterized by platform. Windows ARM64 never creates or runs the SYSTEM
// LHM-probing scheduled task: it only performs a best-effort cleanup of any
// stale legacy task and returns nil so installer/upgrade flows stay idempotent.
func installHardwareSensorHelperForPlatform(goos, goarch string) error {
	if !strings.EqualFold(strings.TrimSpace(goos), "windows") {
		return errors.New("hardware sensor helper is only available on Windows")
	}
	if windowsKernelSensorProbingDegraded(goos, goarch) {
		_ = cleanupLegacyHardwareSensorTask()
		log.Printf("hardware sensor helper: task not installed on Windows %s (no signed kernel sensor driver/library support)", goarch)
		return nil
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	outputPath := hardwareSensorCachePath()
	if err := os.MkdirAll(filepath.Dir(outputPath), 0o755); err != nil {
		return err
	}
	_ = runScheduledTaskCommand("/End", "/TN", hardwareSensorHelperTaskName)
	_ = runScheduledTaskCommand("/Delete", "/TN", hardwareSensorHelperTaskName, "/F")
	taskRun := fmt.Sprintf(`"%s" hardware-sensor-helper --output "%s"`, executable, outputPath)
	if err := runScheduledTaskCommand(
		"/Create",
		"/TN", hardwareSensorHelperTaskName,
		"/TR", taskRun,
		"/SC", "ONSTART",
		"/RU", "SYSTEM",
		"/RL", "HIGHEST",
		"/F",
	); err != nil {
		return err
	}
	return runScheduledTaskCommand("/Run", "/TN", hardwareSensorHelperTaskName)
}

func uninstallHardwareSensorHelper() error {
	return uninstallHardwareSensorHelperForPlatform(runtime.GOOS, runtime.GOARCH)
}

// uninstallHardwareSensorHelperForPlatform is
// uninstallHardwareSensorHelper parameterized by platform. Windows ARM64 only
// performs a best-effort cleanup of a stale legacy task and always returns nil
// because the LHM helper task (installed on x64 only) is not expected to exist
// there.
func uninstallHardwareSensorHelperForPlatform(goos, goarch string) error {
	if !strings.EqualFold(strings.TrimSpace(goos), "windows") {
		return nil
	}
	err := cleanupLegacyHardwareSensorTask()
	if err != nil && !windowsKernelSensorProbingDegraded(goos, goarch) {
		return err
	}
	return nil
}

// cleanupLegacyHardwareSensorTask stops and deletes the SYSTEM hardware sensor
// task, ignoring errors (for example when the task does not exist). It never
// creates or starts a task.
func cleanupLegacyHardwareSensorTask() error {
	_ = runScheduledTaskCommand("/End", "/TN", hardwareSensorHelperTaskName)
	return runScheduledTaskCommand("/Delete", "/TN", hardwareSensorHelperTaskName, "/F")
}

// runScheduledTaskCommand runs schtasks.exe for the hardware sensor helper. It
// is a variable so tests can assert that Windows ARM64 never creates or runs
// the LHM-probing task while Windows x64 keeps the existing task sequence.
var runScheduledTaskCommand = execScheduledTaskCommand

func execScheduledTaskCommand(args ...string) error {
	command := exec.Command("schtasks.exe", args...)
	configureBackgroundCommand(command)
	output, err := command.CombinedOutput()
	if err != nil {
		detail := strings.TrimSpace(string(output))
		if detail != "" {
			return fmt.Errorf("schtasks %v failed: %w: %s", args, err, detail)
		}
		return fmt.Errorf("schtasks %v failed: %w", args, err)
	}
	return nil
}

func collectWindowsHardwareSnapshotsWithPowerShell(dllPath string) ([]hardwareSensorSnapshot, error) {
	// Defense in depth: never start the LHM worker or a PowerShell LHM probe on
	// Windows ARM64, even if a caller bypassed collectHardwareSensors.
	if WindowsKernelSensorProbingDegraded() {
		return nil, errWindowsKernelSensorProbingUnsupported
	}
	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	if isDefaultProbeRunner() {
		if snapshots, err := defaultWindowsLHMWorker.Poll(ctx, dllPath); err == nil {
			return snapshots, nil
		}
	}
	commandText := `$ErrorActionPreference='Stop'; $dllDir=Split-Path -Parent $env:DSC_LHM_DLL; [System.IO.Directory]::SetCurrentDirectory($dllDir); Set-Location -LiteralPath $dllDir; $resolver=[System.ResolveEventHandler]{ param($s,$a); try { $n=(New-Object System.Reflection.AssemblyName($a.Name)).Name; $p=Join-Path $dllDir ($n+'.dll'); if(Test-Path -LiteralPath $p){ return [System.Reflection.Assembly]::LoadFrom($p) } } catch {}; return $null }; [System.AppDomain]::CurrentDomain.add_AssemblyResolve($resolver); Add-Type -Path $env:DSC_LHM_DLL; $gpuIds=@{}; Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object { if($_.Name -and $_.PNPDeviceID){ $gpuIds[[string]$_.Name]=[string]$_.PNPDeviceID } }; $computer=New-Object LibreHardwareMonitor.Hardware.Computer; $computer.IsCpuEnabled=$true; $computer.IsGpuEnabled=$true; $computer.IsMotherboardEnabled=$true; $computer.IsControllerEnabled=$true; $computer.IsStorageEnabled=$true; $computer.Open(); function Read-Hardware($hardware) { $hardware.Update(); $instanceId=''; $temperatureC=$null; $healthPercent=$null; $healthStatus=''; $healthReason=''; $smartAttributes=@(); if($gpuIds.ContainsKey([string]$hardware.Name)){ $instanceId=$gpuIds[[string]$hardware.Name] }; if([string]$hardware.HardwareType -eq 'Storage') { $storage=$hardware.Storage; $smart=$null; if($storage){ $smart=$storage.Smart }; if($smart){ if($smart.Temperature -ne $null){ $temperatureC=[double]$smart.Temperature }; if($smart.Life -ne $null){ $healthPercent=[double]$smart.Life }; $healthStatus=[string]$smart.DiskStatus; if($healthStatus -and $healthStatus -ne 'Unknown'){ $healthReason='SMART status from LibreHardwareMonitor' } }; $smartAttributes=@($hardware.Attributes | ForEach-Object { [pscustomobject]@{ id=[int]$_.Id; name=[string]$_.Name; value=[double]$_.Value; threshold=[double]$_.Threshold } }) }; $result=@([pscustomobject]@{ hardwareType=[string]$hardware.HardwareType; name=[string]$hardware.Name; instanceId=$instanceId; temperatureC=$temperatureC; healthPercent=$healthPercent; healthStatus=$healthStatus; healthReason=$healthReason; smartAttributes=$smartAttributes; sensors=@($hardware.Sensors | ForEach-Object { [pscustomobject]@{ sensorType=[string]$_.SensorType; name=[string]$_.Name; identifier=[string]$_.Identifier; value=$_.Value } }) }); foreach($sub in $hardware.SubHardware) { $result += Read-Hardware $sub }; return $result }; try { @($computer.Hardware | ForEach-Object { Read-Hardware $_ }) | ConvertTo-Json -Depth 7 -Compress } finally { $computer.Close() }`
	output, err := runWindowsPowerShell(ctx, commandText, "DSC_LHM_DLL="+dllPath)
	if err != nil {
		return nil, err
	}
	snapshots, err := decodeHardwareSnapshots(output)
	if err != nil {
		return nil, fmt.Errorf("传感器输出解析失败：%w", err)
	}
	return snapshots, nil
}

func collectLinuxHardwareSensors() hardwareSensorMetrics {
	metrics := hardwareSensorMetrics{
		gpus:               []gpuDeviceStats{},
		fans:               []fanSensorStats{},
		diskSensorMetadata: map[string]diskSensorMetadata{},
		temperatureSensors: []temperatureSensorReading{},
	}
	if runtime.GOOS != "linux" {
		return metrics
	}

	cpuTemperatures := []float64{}
	cpuPackageTemperatures := []float64{}
	cpuPackageByHardware := map[string]struct {
		value    float64
		priority int
	}{}
	linuxGPUs := map[string]*gpuDeviceStats{}
	hwmonPaths, _ := filepath.Glob("/sys/class/hwmon/hwmon*")
	hwmonSensorCount := 0
	hwmonFanCount := 0
	hwmonReadableFanCount := 0
	for _, hwmonPath := range hwmonPaths {
		hwmonName := readTrimmedFile(filepath.Join(hwmonPath, "name"))
		hwmonIdentity := linuxHwmonIdentity(hwmonPath, hwmonName)
		for _, temperaturePath := range globFiles(filepath.Join(hwmonPath, "temp*_input")) {
			value, ok := readLinuxRawSensorValue(temperaturePath, 1000)
			if !ok {
				continue
			}
			hwmonSensorCount++
			baseName := strings.TrimSuffix(filepath.Base(temperaturePath), "_input")
			label := readTrimmedFile(filepath.Join(hwmonPath, baseName+"_label"))
			if label == "" {
				label = baseName
			}
			role := linuxTemperatureRole(hwmonName, label)
			highC := readOptionalLinuxSensorValue(filepath.Join(hwmonPath, baseName+"_max"), 1000)
			criticalC := readOptionalLinuxSensorValue(filepath.Join(hwmonPath, baseName+"_crit"), 1000)
			emergencyC := readOptionalLinuxSensorValue(filepath.Join(hwmonPath, baseName+"_emergency"), 1000)
			reading := newTemperatureSensorReading(
				"temperature-linux-hwmon-"+sanitizeKey(hwmonIdentity+"-"+baseName+"-"+label),
				"linux-hwmon",
				"hwmon",
				hwmonName,
				"hwmon",
				hwmonIdentity,
				label,
				&value,
				highC,
				criticalC,
				emergencyC,
				role,
				"",
			)
			reading.Path = temperaturePath
			if alarm, exists := readOptionalLinuxAlarm(filepath.Join(hwmonPath, baseName+"_alarm")); exists {
				reading.Alarm = &alarm
			}
			metrics.temperatureSensors = append(metrics.temperatureSensors, reading)
			if reading.Status == "valid" && (role == "gpu_core" || role == "gpu_hotspot") {
				gpu := linuxGPUs[hwmonIdentity]
				if gpu == nil {
					gpuName := hwmonName
					if strings.EqualFold(gpuName, "nouveau") {
						gpuName = "NVIDIA GPU (nouveau)"
					}
					gpu = &gpuDeviceStats{
						ID:         "gpu-linux-" + sanitizeKey(hwmonIdentity),
						Name:       gpuName,
						MemoryKind: "unknown",
					}
					linuxGPUs[hwmonIdentity] = gpu
				}
				if role == "gpu_core" || gpu.TemperatureC == nil {
					value := value
					gpu.TemperatureC = &value
					gpu.TemperatureSource = "linux-hwmon"
				}
			}
			if reading.Status == "valid" {
				switch role {
				case "cpu_package":
					priority := cpuPackageTemperaturePriority(label)
					previous, exists := cpuPackageByHardware[hwmonIdentity]
					if !exists || priority > previous.priority || (priority == previous.priority && value > previous.value) {
						cpuPackageByHardware[hwmonIdentity] = struct {
							value    float64
							priority int
						}{value, priority}
					}
				case "cpu_core":
					cpuTemperatures = append(cpuTemperatures, value)
				}
			}
		}
		for _, fanPath := range globFiles(filepath.Join(hwmonPath, "fan*_input")) {
			value, ok := readLinuxSensorValue(fanPath, 1)
			hwmonFanCount++
			baseName := strings.TrimSuffix(filepath.Base(fanPath), "_input")
			label := readTrimmedFile(filepath.Join(hwmonPath, baseName+"_label"))
			if label == "" {
				label = baseName
			}
			fan := fanSensorStats{
				ID:        linuxFanSensorID(hwmonIdentity, baseName),
				Label:     label,
				Interface: hwmonName,
			}
			if ok && value >= 0 {
				hwmonSensorCount++
				hwmonReadableFanCount++
				fan.RPM = int(math.Round(value))
			} else {
				fan.RPMStatus = "unavailable"
				fan.ChannelState = "转速读数不可用"
			}
			pwmPath := filepath.Join(hwmonPath, strings.Replace(baseName, "fan", "pwm", 1))
			if pwmValue := readTrimmedFile(pwmPath + "_enable"); pwmValue != "" {
				switch pwmValue {
				case "1":
					fan.ControlMode = "手动"
				case "2":
					fan.ControlMode = "自动"
				default:
					fan.ChannelState = pwmValue
				}
			}
			if fan.ChannelState == "" {
				fan.ChannelState = "可用"
			}
			metrics.fans = append(metrics.fans, fan)
		}
	}
	for _, gpu := range linuxGPUs {
		metrics.gpus = append(metrics.gpus, *gpu)
	}

	useThermalForCPU := len(cpuTemperatures) == 0 && len(cpuPackageTemperatures) == 0
	thermalPaths, _ := filepath.Glob("/sys/class/thermal/thermal_zone*/temp")
	for _, thermalPath := range thermalPaths {
		zonePath := filepath.Dir(thermalPath)
		zoneType := readTrimmedFile(filepath.Join(zonePath, "type"))
		value, ok := readLinuxRawSensorValue(thermalPath, 1000)
		if !ok {
			continue
		}
		role := linuxThermalZoneRole(zoneType)
		reading := newTemperatureSensorReading(
			"temperature-linux-thermal-"+sanitizeKey(zoneType+"-"+filepath.Base(zonePath)),
			"linux-thermal",
			"thermal",
			zoneType,
			"thermal",
			filepath.Base(zonePath),
			zoneType,
			&value,
			nil,
			nil,
			nil,
			role,
			"",
		)
		reading.Path = thermalPath
		if role == "acpi_zone" && reading.Status == "valid" {
			reading.Confidence = "diagnostic"
		}
		metrics.temperatureSensors = append(metrics.temperatureSensors, reading)
		if useThermalForCPU && reading.Status == "valid" {
			if role == "cpu_package" {
				cpuPackageTemperatures = append(cpuPackageTemperatures, value)
			} else if role == "cpu_core" {
				cpuTemperatures = append(cpuTemperatures, value)
			}
		}
	}
	for _, candidate := range cpuPackageByHardware {
		cpuPackageTemperatures = append(cpuPackageTemperatures, candidate.value)
	}
	if len(cpuPackageTemperatures) > 0 {
		metrics.cpuTemperatureC = averagePointer(cpuPackageTemperatures)
	} else {
		metrics.cpuTemperatureC = averagePointer(cpuTemperatures)
	}
	metrics.cpuPackageTemperatures = collectLinuxCPUPackageTemperatures()
	if hwmonSensorCount > 0 || len(metrics.temperatureSensors) > 0 {
		detail := fmt.Sprintf("已读取 Linux hwmon/thermal：温度源 %d 个，风扇接口 %d 个（实测 %d 个）", len(metrics.temperatureSensors), hwmonFanCount, hwmonReadableFanCount)
		if hwmonFanCount == 0 {
			detail += "；未发现 fan*_input 节点"
		}
		metrics.sensorBackends = []sensorBackendStatus{{
			ID:     "linux-hwmon-thermal",
			Label:  "Linux hwmon / thermal",
			OK:     true,
			Detail: detail,
		}}
	} else {
		metrics.sensorBackends = []sensorBackendStatus{{
			ID:     "linux-hwmon-thermal",
			Label:  "Linux hwmon / thermal",
			OK:     false,
			Detail: fmt.Sprintf("系统没有可用的温度或风扇读数；发现风扇接口 %d 个", hwmonFanCount),
		}}
	}
	return metrics
}

func linuxHwmonIdentity(hwmonPath, hwmonName string) string {
	if target, err := filepath.EvalSymlinks(filepath.Join(hwmonPath, "device")); err == nil && strings.TrimSpace(target) != "" {
		return hwmonName + "-" + target
	}
	return hwmonName + "-" + filepath.Base(hwmonPath)
}

func linuxFanSensorID(hwmonIdentity, channel string) string {
	return "fan-linux-" + sanitizeKey(strings.TrimSpace(hwmonIdentity)+"-"+strings.TrimSpace(channel))
}

func linuxTemperatureRole(hwmonName, label string) string {
	lowerHardware := strings.ToLower(strings.TrimSpace(hwmonName))
	lowerLabel := strings.ToLower(strings.TrimSpace(label))
	switch {
	case strings.Contains(lowerLabel, "peci"):
		return "peci"
	case strings.Contains(lowerHardware, "coretemp") || strings.Contains(lowerHardware, "k10temp") || strings.Contains(lowerHardware, "zenpower") || strings.Contains(lowerHardware, "cpu"):
		if strings.Contains(lowerLabel, "package") || strings.Contains(lowerLabel, "tctl") || strings.Contains(lowerLabel, "tdie") || strings.Contains(lowerLabel, "die") {
			return "cpu_package"
		}
		return "cpu_core"
	case strings.Contains(lowerHardware, "nouveau") || strings.Contains(lowerHardware, "amdgpu") || strings.Contains(lowerHardware, "nvidia") || strings.Contains(lowerHardware, "gpu"):
		if strings.Contains(lowerLabel, "hot") || strings.Contains(lowerLabel, "junction") {
			return "gpu_hotspot"
		}
		return "gpu_core"
	case strings.Contains(lowerHardware, "nvme") || strings.Contains(lowerHardware, "storage"):
		if strings.Contains(lowerLabel, "composite") || lowerLabel == "temp1" || lowerLabel == "temperature" {
			return "storage_composite"
		}
		return "storage_sensor"
	case strings.Contains(lowerHardware, "nct") || strings.Contains(lowerHardware, "it8") || strings.Contains(lowerHardware, "superio") || strings.Contains(lowerHardware, "w836"):
		return "superio"
	default:
		return "motherboard"
	}
}

func linuxThermalZoneRole(zoneType string) string {
	lower := strings.ToLower(strings.TrimSpace(zoneType))
	if strings.Contains(lower, "x86_pkg") || strings.Contains(lower, "cpu") || strings.Contains(lower, "processor") {
		return "cpu_package"
	}
	return "acpi_zone"
}

func globFiles(pattern string) []string {
	files, _ := filepath.Glob(pattern)
	return files
}

func readLinuxSensorValue(path string, divisor float64) (float64, bool) {
	value, ok := readLinuxRawSensorValue(path, divisor)
	return value, ok && isFiniteNonNegative(value)
}

func readLinuxRawSensorValue(path string, divisor float64) (float64, bool) {
	if divisor <= 0 {
		return 0, false
	}
	raw := readTrimmedFile(path)
	value, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, false
	}
	return value / divisor, true
}

func readOptionalLinuxSensorValue(path string, divisor float64) *float64 {
	value, ok := readLinuxRawSensorValue(path, divisor)
	if !ok || value <= 0 || value > 150 {
		return nil
	}
	return &value
}

func readOptionalLinuxAlarm(path string) (bool, bool) {
	raw := strings.TrimSpace(readTrimmedFile(path))
	if raw == "" {
		return false, false
	}
	return raw == "1" || strings.EqualFold(raw, "true"), true
}

func hardwareSensorDetail(metrics hardwareSensorMetrics, source, dllPath string) string {
	detail := fmt.Sprintf("已通过 %s 读取硬件传感器；温度源 %d 个，风扇 %d 个，磁盘 SMART %d 个%s", source, len(metrics.temperatureSensors), len(metrics.fans), len(metrics.diskSensorMetadata), hardwareMonitorLibraryDetail(dllPath))
	if strings.TrimSpace(metrics.cpuTemperatureSource) != "" {
		detail += "；CPU 温度来源=" + metrics.cpuTemperatureSource
	}
	if metrics.cpuTemperatureC == nil {
		detail += "；未发现 CPU Package/Core 温度传感器，不使用 ACPI 热区值"
	}
	if len(metrics.fans) == 0 {
		detail += "；主板/EC 未暴露可用风扇转速传感器"
	}
	return detail
}

func hardwareMonitorLibraryDetail(dllPath string) string {
	if strings.TrimSpace(dllPath) == "" {
		return ""
	}
	return "；LibreHardwareMonitor 库=" + dllPath
}

func resolveHardwareMonitorProbePath() string {
	return resolveHardwareMonitorProbePathFor(runtime.GOOS, runtime.GOARCH)
}

func resolveHardwareMonitorProbePathFor(goos, goarch string) string {
	// Windows ARM64 never runs the .NET LHM probe: LHM's official Release assets
	// are x64-only and its ARM64 CPU/opcode support is unmerged (issue #1162, PR
	// #1945), so there is no supported ARM64 LHM stack to load.
	if windowsKernelSensorProbingDegraded(goos, goarch) {
		return ""
	}
	candidates := []string{}
	if bundleRoot := currentBundleRoot(); bundleRoot != "" {
		candidates = append(candidates,
			filepath.Join(bundleRoot, "hardware-sensor-probe", "HardwareSensorProbe.dll"),
			filepath.Join(bundleRoot, "windows-hardware", "hardware-sensor-probe", "HardwareSensorProbe.dll"),
		)
	}
	if executable, err := os.Executable(); err == nil {
		base := filepath.Dir(executable)
		candidates = append(candidates,
			filepath.Join(base, "hardware-sensor-probe", "HardwareSensorProbe.dll"),
			filepath.Join(base, "windows-hardware", "hardware-sensor-probe", "HardwareSensorProbe.dll"),
			filepath.Join(base, "..", "resources", "agent", "hardware-sensor-probe", "HardwareSensorProbe.dll"),
			filepath.Join(base, "..", "resources", "agent", "windows-hardware", "hardware-sensor-probe", "HardwareSensorProbe.dll"),
		)
	}
	if workingDirectory, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(workingDirectory, "hardware-sensor-probe", "HardwareSensorProbe.dll"),
			filepath.Join(workingDirectory, "windows-hardware", "hardware-sensor-probe", "HardwareSensorProbe.dll"),
		)
	}
	for _, candidate := range candidates {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return ""
}

func resolveDotnetPath() string {
	for _, command := range []string{"dotnet.exe", "dotnet"} {
		if path, err := exec.LookPath(command); err == nil {
			return path
		}
	}
	candidates := []string{`C:\Program Files\dotnet\dotnet.exe`, `C:\Program Files (x86)\dotnet\dotnet.exe`}
	for _, programFiles := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)")} {
		if strings.TrimSpace(programFiles) != "" {
			candidates = append(candidates, filepath.Join(programFiles, "dotnet", "dotnet.exe"))
		}
	}
	for _, candidate := range candidates {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return ""
}

func collectWindowsHardwareSnapshotsWithDotnetProbe(probePath, dllPath string) ([]hardwareSensorSnapshot, hardwarePawnIOStatus, error) {
	if runtime.GOOS != "windows" {
		return nil, hardwarePawnIOStatus{}, errors.New(".NET hardware sensor probe is only available on Windows")
	}
	// Windows ARM64 has no functional LHM kernel sensor stack to probe (x64-only
	// Release assets, unmerged ARM64 CPU/opcode support); never resolve dotnet
	// or spawn the .NET HardwareSensorProbe.
	if WindowsKernelSensorProbingDegraded() {
		return nil, hardwarePawnIOStatus{}, errWindowsKernelSensorProbingUnsupported
	}
	dotnetPath := resolveDotnetPath()
	if dotnetPath == "" {
		return nil, hardwarePawnIOStatus{}, errors.New("未找到可运行 .NET 传感器探针的 dotnet.exe")
	}
	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	recordProbeSpawn("dotnet")
	command := exec.CommandContext(ctx, dotnetPath, probePath, "--dll", dllPath)
	configureBackgroundCommand(command)
	command.Dir = filepath.Dir(probePath)
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail != "" {
			return nil, hardwarePawnIOStatus{}, fmt.Errorf("%w: %s", err, detail)
		}
		return nil, hardwarePawnIOStatus{}, err
	}
	return decodeHardwareProbeResult(output)
}

// alignWindowsHardwareGPUIdentifiers stamps each GPU sensor snapshot with the
// adapter's PNP device id, which is the stable identity the dashboard uses.
//
// `adapters` comes from the shared inventory cache so a steady-state cycle does
// not query Win32_VideoController again. A nil slice means the caller has no
// inventory (the one-shot detect path): the query is issued, because returning
// unaligned snapshots there would silently drop the hardware identity.
func alignWindowsHardwareGPUIdentifiers(snapshots []hardwareSensorSnapshot, adapters []windowsGPUAdapterRecord) []hardwareSensorSnapshot {
	if runtime.GOOS != "windows" || len(snapshots) == 0 {
		return snapshots
	}
	rows := adapters
	if rows == nil {
		ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
		defer cancel()
		commandText := `$ErrorActionPreference='Stop'; $rows=@(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ name=[string]$_.Name; pnpDeviceId=[string]$_.PNPDeviceID } }); @($rows) | ConvertTo-Json -Depth 3 -Compress`
		output, err := runWindowsPowerShell(ctx, commandText)
		if err != nil {
			return snapshots
		}
		decoded, err := decodeJSONList[windowsGPUAdapterRecord](bytes.TrimSpace(output))
		if err != nil {
			return snapshots
		}
		rows = decoded
	}
	for index := range snapshots {
		if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(snapshots[index].HardwareType)), "gpu") {
			continue
		}
		for _, row := range rows {
			if strings.TrimSpace(row.PNPDeviceID) != "" && matchGPUName(row.Name, snapshots[index].Name) {
				snapshots[index].InstanceID = row.PNPDeviceID
				break
			}
		}
	}
	return snapshots
}

func decodeHardwareSnapshots(raw []byte) ([]hardwareSensorSnapshot, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return []hardwareSensorSnapshot{}, nil
	}
	var snapshots []hardwareSensorSnapshot
	if err := json.Unmarshal(trimmed, &snapshots); err == nil {
		return snapshots, nil
	}
	var single hardwareSensorSnapshot
	if err := json.Unmarshal(trimmed, &single); err != nil {
		return nil, err
	}
	return []hardwareSensorSnapshot{single}, nil
}

func decodeHardwareProbeResult(raw []byte) ([]hardwareSensorSnapshot, hardwarePawnIOStatus, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return []hardwareSensorSnapshot{}, hardwarePawnIOStatus{}, nil
	}
	var result hardwareSensorProbeResult
	if err := json.Unmarshal(trimmed, &result); err == nil && result.Snapshots != nil {
		return result.Snapshots, result.PawnIO, nil
	}
	snapshots, err := decodeHardwareSnapshots(trimmed)
	return snapshots, hardwarePawnIOStatus{}, err
}

func formatHardwarePawnIOStatus(status hardwarePawnIOStatus) string {
	if !status.Available && status.Installed == nil && status.Loaded == nil && strings.TrimSpace(status.Error) == "" {
		return ""
	}
	installed := "unknown"
	if status.Installed != nil {
		installed = strconv.FormatBool(*status.Installed)
	}
	loaded := "unknown"
	if status.Loaded != nil {
		loaded = strconv.FormatBool(*status.Loaded)
	}
	detail := fmt.Sprintf("；PawnIO installed=%s, loaded=%s", installed, loaded)
	if version := strings.TrimSpace(status.Version); version != "" {
		detail += ", version=" + version
	}
	if status.Error != "" {
		detail += ", error=" + status.Error
	}
	return detail
}

func resolveHardwareMonitorPath() string {
	return resolveHardwareMonitorPathFor(runtime.GOOS, runtime.GOARCH)
}

func resolveHardwareMonitorPathFor(goos, goarch string) string {
	// Windows ARM64 must not resolve or load the x64-only LibreHardwareMonitor
	// library even when x64 assets or a FanControl install happen to be present.
	if windowsKernelSensorProbingDegraded(goos, goarch) {
		return ""
	}
	if bundleRoot := currentBundleRoot(); bundleRoot != "" {
		bundled := filepath.Join(bundleRoot, "windows-hardware", "librehardwaremonitor", "LibreHardwareMonitorLib.dll")
		if info, err := os.Stat(bundled); err == nil && !info.IsDir() {
			return bundled
		}
	}
	executablePath := ""
	if executable, err := os.Executable(); err == nil {
		executablePath = executable
	}
	workingDirectory, _ := os.Getwd()
	for _, candidate := range hardwareMonitorPathCandidates(
		executablePath,
		workingDirectory,
		os.Getenv("ProgramFiles(x86)"),
		os.Getenv("ProgramFiles"),
	) {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return ""
}

func hardwareMonitorPathCandidates(executablePath, workingDirectory, programFilesX86, programFiles string) []string {
	candidates := []string{}
	appendCandidate := func(candidate string) {
		if strings.TrimSpace(candidate) == "" {
			return
		}
		for _, existing := range candidates {
			if filepath.Clean(existing) == filepath.Clean(candidate) {
				return
			}
		}
		candidates = append(candidates, candidate)
	}
	// Prefer the library shipped with this Agent. An older FanControl copy can
	// be installed system-wide and may not expose the CPU/PawnIO sensors needed
	// by the current collector.
	execDir := filepath.Dir(executablePath)
	for _, base := range []string{
		execDir,
		filepath.Join(execDir, "..", "resources", "agent"),
		workingDirectory,
	} {
		if strings.TrimSpace(base) == "" || base == "." || strings.TrimSpace(executablePath) == "" && base != workingDirectory {
			continue
		}
		appendCandidate(filepath.Join(base, "windows-hardware", "librehardwaremonitor", "LibreHardwareMonitorLib.dll"))
	}
	for _, programFiles := range []string{programFilesX86, programFiles} {
		if strings.TrimSpace(programFiles) == "" {
			continue
		}
		appendCandidate(filepath.Join(programFiles, "FanControl", "LibreHardwareMonitorLib.dll"))
	}
	return candidates
}

func newTemperatureSensorReading(
	id, source, backend, hardware, hardwareType, instanceID, rawName string,
	currentC, highC, criticalC, emergencyC *float64,
	role, note string,
) temperatureSensorReading {
	reading := temperatureSensorReading{
		ID:           limitTelemetryIdentifier(id),
		Source:       source,
		Backend:      backend,
		Hardware:     hardware,
		HardwareType: hardwareType,
		InstanceID:   instanceID,
		RawName:      strings.TrimSpace(rawName),
		DisplayName:  strings.TrimSpace(strings.Trim(strings.Join([]string{hardware, rawName}, " · "), " ·")),
		Role:         role,
		CurrentC:     currentC,
		ObservedAt:   time.Now().UTC().Format(time.RFC3339Nano),
		HighC:        highC,
		CriticalC:    criticalC,
		EmergencyC:   emergencyC,
		Status:       "valid",
		Confidence:   "direct",
		Note:         strings.TrimSpace(note),
	}
	if reading.RawName == "" {
		reading.RawName = "Temperature"
	}
	if reading.DisplayName == "" {
		reading.DisplayName = reading.RawName
	}
	invalidCurrent := currentC != nil && (!isValidHardwareTemperature(*currentC) || isLikelyUnwiredTemperature(hardwareType, rawName, *currentC))
	if invalidCurrent {
		reading.CurrentC = nil
	}
	if role == "threshold" {
		reading.Status = "threshold"
		reading.Confidence = "diagnostic"
	} else if currentC == nil || invalidCurrent {
		reading.Status = "unavailable"
		reading.Confidence = "diagnostic"
		if currentC != nil {
			reading.Status = "invalid"
		}
	}
	if role == "derived" {
		reading.Confidence = "derived"
	}
	if role == "motherboard" || role == "superio" || role == "peci" || role == "unknown" {
		if reading.Status == "valid" {
			reading.Confidence = "unmapped"
		}
	}
	return reading
}

func hardwareTemperatureRole(hardwareType, hardwareName, sensorName string) string {
	lowerType := strings.ToLower(strings.TrimSpace(hardwareType))
	lowerHardware := strings.ToLower(strings.TrimSpace(hardwareName))
	lowerName := strings.ToLower(strings.TrimSpace(sensorName))
	switch {
	case strings.Contains(lowerName, "warning") || strings.Contains(lowerName, "critical") || strings.Contains(lowerName, "threshold"):
		return "threshold"
	case lowerType == "storage" || strings.Contains(lowerType, "storage"):
		if strings.Contains(lowerName, "composite") || lowerName == "temperature" {
			return "storage_composite"
		}
		return "storage_sensor"
	case lowerType == "cpu" || strings.HasPrefix(lowerType, "cpu"):
		if strings.Contains(lowerName, "package") || strings.Contains(lowerName, "die") || strings.Contains(lowerName, "tctl") || strings.Contains(lowerName, "tdie") || strings.Contains(lowerName, "ccd") {
			return "cpu_package"
		}
		return "cpu_core"
	case strings.HasPrefix(lowerType, "gpu") || strings.Contains(lowerType, "graphics"):
		if strings.Contains(lowerName, "hot spot") || strings.Contains(lowerName, "hotspot") || strings.Contains(lowerName, "junction") {
			return "gpu_hotspot"
		}
		return "gpu_core"
	case strings.Contains(lowerName, "peci"):
		return "peci"
	case strings.Contains(lowerType, "acpi") || strings.Contains(lowerHardware, "thermal zone"):
		return "acpi_zone"
	case strings.Contains(lowerType, "superio") || strings.Contains(lowerType, "motherboard") || strings.Contains(lowerType, "controller"):
		return "superio"
	default:
		return "motherboard"
	}
}

func hardwareTemperatureThresholds(sensors []hardwareSensor) (highC, criticalC *float64) {
	for _, sensor := range sensors {
		if sensor.Value == nil || !isFiniteNonNegative(*sensor.Value) || !strings.EqualFold(strings.TrimSpace(sensor.SensorType), "temperature") {
			continue
		}
		name := strings.ToLower(strings.TrimSpace(sensor.Name))
		value := *sensor.Value
		switch {
		case strings.Contains(name, "warning") || strings.Contains(name, "high"):
			if highC == nil {
				highC = &value
			}
		case strings.Contains(name, "critical") || strings.Contains(name, "crit"):
			if criticalC == nil {
				criticalC = &value
			}
		}
	}
	return highC, criticalC
}

func isLikelyUnwiredTemperature(hardwareType, sensorName string, value float64) bool {
	if value > 1 {
		return false
	}
	lowerType := strings.ToLower(strings.TrimSpace(hardwareType))
	lowerName := strings.ToLower(strings.TrimSpace(sensorName))
	return strings.Contains(lowerType, "superio") && strings.HasPrefix(lowerName, "temperature #")
}

func mapHardwareSensors(snapshots []hardwareSensorSnapshot) hardwareSensorMetrics {
	metrics := hardwareSensorMetrics{
		gpus:               []gpuDeviceStats{},
		fans:               []fanSensorStats{},
		diskSensorMetadata: map[string]diskSensorMetadata{},
		temperatureSensors: []temperatureSensorReading{},
	}
	cpuClocks := []float64{}
	cpuTemperatures := []float64{}
	cpuPackageTemperatures := []float64{}
	fanIDCounts := map[string]int{}
	temperatureIDCounts := map[string]int{}
	for _, snapshot := range snapshots {
		for _, sensor := range snapshot.Sensors {
			switch strings.ToLower(strings.TrimSpace(sensor.SensorType)) {
			case "fan":
				label := strings.TrimSpace(sensor.Name)
				if label == "" {
					label = "风扇"
				}
				fanIDCounts["fan-"+sanitizeKey(strings.TrimSpace(snapshot.Name)+"-"+label)]++
			case "temperature":
				temperatureIDCounts["temperature-windows-"+sanitizeKey(snapshot.HardwareType+"-"+snapshot.Name+"-"+sensor.Name)]++
			}
		}
	}

	for _, snapshot := range snapshots {
		hardwareType := strings.ToLower(snapshot.HardwareType)
		bestCPUPackagePriority := 0
		var bestCPUPackageTemperature *float64
		highC, criticalC := hardwareTemperatureThresholds(snapshot.Sensors)
		hasTemperatureSensor := false
		for sensorIndex, sensor := range snapshot.Sensors {
			if !strings.EqualFold(strings.TrimSpace(sensor.SensorType), "temperature") {
				continue
			}
			hasTemperatureSensor = true
			role := hardwareTemperatureRole(hardwareType, snapshot.Name, sensor.Name)
			readingHighC, readingCriticalC := highC, criticalC
			if role == "threshold" {
				readingHighC = nil
				readingCriticalC = nil
			}
			temperatureID := "temperature-windows-" + sanitizeKey(snapshot.HardwareType+"-"+snapshot.Name+"-"+sensor.Name)
			metrics.temperatureSensors = append(metrics.temperatureSensors, newTemperatureSensorReading(
				disambiguateHardwareSensorID(temperatureID, temperatureIDCounts[temperatureID], sensor.Identifier, sensorIndex),
				"librehardwaremonitor",
				"librehardwaremonitor",
				snapshot.Name,
				snapshot.HardwareType,
				snapshot.InstanceID,
				sensor.Name,
				sensor.Value,
				readingHighC,
				readingCriticalC,
				nil,
				role,
				"",
			))
		}
		if snapshot.TemperatureC != nil && !hasTemperatureSensor {
			aggregateRole := hardwareTemperatureRole(hardwareType, snapshot.Name, "Hardware aggregate")
			metrics.temperatureSensors = append(metrics.temperatureSensors, newTemperatureSensorReading(
				"temperature-windows-"+sanitizeKey(snapshot.HardwareType+"-"+snapshot.Name+"-aggregate"),
				"librehardwaremonitor",
				"librehardwaremonitor",
				snapshot.Name,
				snapshot.HardwareType,
				snapshot.InstanceID,
				"Hardware aggregate",
				snapshot.TemperatureC,
				highC,
				criticalC,
				nil,
				aggregateRole,
				"",
			))
			if isValidHardwareTemperature(*snapshot.TemperatureC) && (hardwareType == "cpu" || strings.HasPrefix(hardwareType, "cpu")) {
				value := *snapshot.TemperatureC
				bestCPUPackageTemperature = &value
				bestCPUPackagePriority = 1
			}
		}
		if hardwareType == "storage" {
			metadata := diskSensorMetadata{
				TemperatureC:  snapshot.TemperatureC,
				HealthPercent: snapshot.HealthPercent,
				HealthStatus:  normalizeDiskHealthStatus(snapshot.HealthStatus),
				HealthReason:  strings.TrimSpace(snapshot.HealthReason),
			}
			if len(snapshot.SmartAttributes) > 0 {
				metadata.SmartAttributes = make([]diskSmartAttribute, 0, len(snapshot.SmartAttributes))
				for _, attribute := range snapshot.SmartAttributes {
					metadata.SmartAttributes = append(metadata.SmartAttributes, diskSmartAttribute{
						ID:        attribute.ID,
						Name:      attribute.Name,
						Value:     attribute.Value,
						Threshold: attribute.Threshold,
					})
				}
			}
			for _, sensor := range snapshot.Sensors {
				if sensor.Value == nil || !isFiniteNonNegative(*sensor.Value) {
					continue
				}
				sensorType := strings.ToLower(strings.TrimSpace(sensor.SensorType))
				sensorName := strings.ToLower(strings.TrimSpace(sensor.Name))
				switch {
				case sensorType == "temperature" && *sensor.Value > 0 && *sensor.Value <= 150 && (metadata.TemperatureC == nil || sensorName == "temperature"):
					value := *sensor.Value
					metadata.TemperatureC = &value
				case sensorType == "level" && (strings.Contains(sensorName, "life") || strings.Contains(sensorName, "health")):
					value := *sensor.Value
					metadata.HealthPercent = &value
				}
			}
			if metadata.TemperatureC != nil || metadata.HealthStatus != "" || metadata.HealthReason != "" || metadata.HealthPercent != nil || len(metadata.SmartAttributes) > 0 {
				metrics.diskSensorMetadata[sanitizeKey(snapshot.Name)] = metadata
			}
			continue
		}
		if hardwareType == "cpu" || strings.HasPrefix(hardwareType, "cpu") {
			for _, sensor := range snapshot.Sensors {
				if sensor.Value == nil {
					continue
				}
				if strings.EqualFold(sensor.SensorType, "temperature") && !isValidHardwareTemperature(*sensor.Value) {
					continue
				}
				if !isFinitePositive(*sensor.Value) {
					continue
				}
				sensorType := strings.ToLower(sensor.SensorType)
				sensorName := strings.ToLower(strings.TrimSpace(sensor.Name))
				if sensorType == "clock" && !strings.Contains(sensorName, "bus") && !strings.Contains(sensorName, "base") {
					cpuClocks = append(cpuClocks, *sensor.Value)
				}
				if sensorType == "temperature" {
					switch {
					case strings.Contains(sensorName, "package") || strings.Contains(sensorName, "die") || strings.Contains(sensorName, "tctl") || strings.Contains(sensorName, "tdie") || strings.Contains(sensorName, "ccd"):
						priority := cpuPackageTemperaturePriority(sensor.Name)
						if priority > bestCPUPackagePriority || (priority == bestCPUPackagePriority && (bestCPUPackageTemperature == nil || *sensor.Value > *bestCPUPackageTemperature)) {
							value := *sensor.Value
							bestCPUPackageTemperature = &value
							bestCPUPackagePriority = priority
						}
					case strings.Contains(sensorName, "core") || strings.Contains(sensorName, "cpu") || strings.Contains(sensorName, "thermal"):
						cpuTemperatures = append(cpuTemperatures, *sensor.Value)
					case !strings.Contains(sensorName, "ambient") && !strings.Contains(sensorName, "motherboard") && !strings.Contains(sensorName, "vrm") && !strings.Contains(sensorName, "chipset"):
						// Some LibreHardwareMonitor versions expose the CPU sensor as
						// a generic name such as "Temperature #1". It is still safer
						// to use a temperature belonging to the CPU hardware node
						// than to fall back to an ACPI platform thermal zone.
						cpuTemperatures = append(cpuTemperatures, *sensor.Value)
					}
				}
			}
			if bestCPUPackageTemperature != nil {
				cpuPackageTemperatures = append(cpuPackageTemperatures, *bestCPUPackageTemperature)
			}
			continue
		}

		for sensorIndex, sensor := range snapshot.Sensors {
			if !strings.EqualFold(sensor.SensorType, "fan") {
				continue
			}

			label := strings.TrimSpace(sensor.Name)
			if label == "" {
				label = "风扇"
			}
			interfaceName := strings.TrimSpace(snapshot.Name)
			fanID := "fan-" + sanitizeKey(interfaceName+"-"+label)
			fan := fanSensorStats{
				ID:        disambiguateHardwareSensorID(fanID, fanIDCounts[fanID], sensor.Identifier, sensorIndex),
				Label:     label,
				Interface: interfaceName,
			}
			if sensor.Value != nil && isFiniteNonNegative(*sensor.Value) {
				fan.RPM = int(math.Round(*sensor.Value))
			} else {
				fan.RPMStatus = "unavailable"
				fan.ChannelState = "转速读数不可用"
			}
			// LHM reports controls and targets as independent sensors. Their
			// labels do not reliably identify a matching fan channel, so leave
			// per-fan metadata unknown instead of copying another channel's PWM.
			if fan.ChannelState == "" {
				if fan.RPM == 0 {
					fan.ChannelState = "无转速"
				} else {
					fan.ChannelState = "可用"
				}
			}
			metrics.fans = append(metrics.fans, fan)
		}

		if !strings.HasPrefix(hardwareType, "gpu") {
			continue
		}

		gpuID := snapshot.InstanceID
		if strings.TrimSpace(gpuID) == "" {
			gpuID = snapshot.Name
		}
		gpu := gpuDeviceStats{
			ID:         "gpu-" + sanitizeKey(gpuID),
			Name:       snapshot.Name,
			Integrated: isIntegratedGPUName(snapshot.Name),
		}
		if gpu.Integrated {
			gpu.MemoryKind = "shared"
		}
		var clock, load, temperature *float64
		if snapshot.TemperatureC != nil && isValidHardwareTemperature(*snapshot.TemperatureC) {
			value := *snapshot.TemperatureC
			temperature = &value
		}
		var dedicatedMemoryUsed, dedicatedMemoryTotal *float64
		var sharedMemoryUsed, sharedMemoryTotal *float64
		var genericMemoryUsed, genericMemoryTotal *float64
		for _, sensor := range snapshot.Sensors {
			if sensor.Value == nil || !isFinitePositive(*sensor.Value) {
				continue
			}
			sensorType := strings.ToLower(sensor.SensorType)
			sensorName := strings.ToLower(sensor.Name)
			switch {
			case sensorType == "clock" && (strings.Contains(sensorName, "core") || strings.Contains(sensorName, "gpu")):
				clock = maxSensorValue(clock, sensor.Value)
			case sensorType == "load" && (strings.Contains(sensorName, "core") || strings.Contains(sensorName, "gpu") || strings.Contains(sensorName, "d3d") || strings.Contains(sensorName, "3d")):
				load = maxSensorValue(load, sensor.Value)
			case sensorType == "temperature" && isValidHardwareTemperature(*sensor.Value) && isGPUTemperatureName(sensorName):
				temperature = maxSensorValue(temperature, sensor.Value)
			case sensorType == "data" || sensorType == "smalldata" || sensorType == "small data":
				isDedicated := strings.Contains(sensorName, "dedicated")
				isShared := strings.Contains(sensorName, "shared")
				isUsed := strings.Contains(sensorName, "used")
				isTotal := strings.Contains(sensorName, "total")

				if isDedicated && isUsed {
					dedicatedMemoryUsed = maxSensorValue(dedicatedMemoryUsed, sensor.Value)
				} else if isDedicated && isTotal {
					dedicatedMemoryTotal = maxSensorValue(dedicatedMemoryTotal, sensor.Value)
				} else if isShared && isUsed {
					sharedMemoryUsed = maxSensorValue(sharedMemoryUsed, sensor.Value)
				} else if isShared && isTotal {
					sharedMemoryTotal = maxSensorValue(sharedMemoryTotal, sensor.Value)
				} else if isUsed && strings.Contains(sensorName, "memory") {
					genericMemoryUsed = maxSensorValue(genericMemoryUsed, sensor.Value)
				} else if isTotal && strings.Contains(sensorName, "memory") {
					genericMemoryTotal = maxSensorValue(genericMemoryTotal, sensor.Value)
				}
			}
		}
		if clock == nil && load == nil && temperature == nil && dedicatedMemoryUsed == nil && sharedMemoryUsed == nil && genericMemoryUsed == nil {
			continue
		}
		gpu.FrequencyMHz = clock
		gpu.TemperatureC = temperature
		if temperature != nil {
			gpu.TemperatureSource = "device"
		}
		if load != nil {
			gpu.UtilizationPercent = *load
			gpu.utilizationObserved = true
		}
		var finalUsedMB, finalTotalMB float64
		switch {
		case gpu.Integrated:
			// UMA/iGPU adapters consume system memory. Dedicated memory exposed
			// by LHM on these adapters is a reserved aperture, not independent
			// VRAM, so never use it as an iGPU memory source.
			if sharedMemoryUsed != nil || sharedMemoryTotal != nil {
				if sharedMemoryUsed != nil {
					finalUsedMB = *sharedMemoryUsed
				}
				if sharedMemoryTotal != nil {
					finalTotalMB = *sharedMemoryTotal
				}
				gpu.memoryObserved = true
			} else if genericMemoryUsed != nil || genericMemoryTotal != nil {
				if genericMemoryUsed != nil {
					finalUsedMB = *genericMemoryUsed
				}
				if genericMemoryTotal != nil {
					finalTotalMB = *genericMemoryTotal
				}
				gpu.memoryObserved = true
			}
			gpu.MemoryKind = "shared"
		case dedicatedMemoryUsed != nil || dedicatedMemoryTotal != nil:
			// A discrete adapter's GPU-memory metric represents its local
			// dedicated VRAM. Shared system-memory spillover is intentionally
			// not mixed into this value.
			if dedicatedMemoryUsed != nil {
				finalUsedMB = *dedicatedMemoryUsed
			}
			if dedicatedMemoryTotal != nil {
				finalTotalMB = *dedicatedMemoryTotal
			}
			gpu.MemoryKind = "dedicated"
			gpu.memoryObserved = true
		case sharedMemoryUsed != nil || sharedMemoryTotal != nil:
			// If a platform exposes only shared memory for an otherwise
			// unclassified adapter, preserve the source semantics explicitly.
			if sharedMemoryUsed != nil {
				finalUsedMB = *sharedMemoryUsed
			}
			if sharedMemoryTotal != nil {
				finalTotalMB = *sharedMemoryTotal
			}
			gpu.MemoryKind = "shared"
			gpu.memoryObserved = true
		case genericMemoryUsed != nil || genericMemoryTotal != nil:
			if genericMemoryUsed != nil {
				finalUsedMB = *genericMemoryUsed
			}
			if genericMemoryTotal != nil {
				finalTotalMB = *genericMemoryTotal
			}
			gpu.memoryObserved = true
		}

		if finalUsedMB > 0 {
			gpu.MemoryUsedBytes = uint64(finalUsedMB * 1024 * 1024)
		}
		if finalTotalMB > 0 {
			gpu.MemoryTotalBytes = uint64(finalTotalMB * 1024 * 1024)
		}
		if gpu.MemoryTotalBytes > 0 && gpu.MemoryTotalBytes < gpu.MemoryUsedBytes {
			gpu.MemoryTotalBytes = gpu.MemoryUsedBytes
		}
		metrics.gpus = append(metrics.gpus, gpu)
	}

	metrics.cpuFrequencyMHz = averagePointer(cpuClocks)
	if len(cpuPackageTemperatures) > 0 {
		metrics.cpuTemperatureC = averagePointer(cpuPackageTemperatures)
	} else {
		metrics.cpuTemperatureC = averagePointer(cpuTemperatures)
	}
	sort.Slice(metrics.fans, func(i, j int) bool { return metrics.fans[i].ID < metrics.fans[j].ID })
	return metrics
}

func disambiguateHardwareSensorID(base string, count int, identifier string, index int) string {
	if count <= 1 {
		return base
	}
	if identifier != "" {
		return base + "-" + sanitizeKey(identifier)
	}
	return fmt.Sprintf("%s-channel-%d", base, index)
}

func normalizeDiskHealthStatus(value string) string {
	lower := strings.ToLower(strings.TrimSpace(value))
	if lower == "" {
		return ""
	}
	switch {
	case strings.Contains(lower, "good") || strings.Contains(lower, "ok") || strings.Contains(lower, "正常"):
		return "good"
	case strings.Contains(lower, "caution") || strings.Contains(lower, "warn") || strings.Contains(lower, "注意") || strings.Contains(lower, "警告"):
		return "caution"
	case strings.Contains(lower, "bad") || strings.Contains(lower, "fail") || strings.Contains(lower, "critical") || strings.Contains(lower, "失败"):
		return "bad"
	default:
		return lower
	}
}

// Processor Performance is a percentage of the nominal clock and can exceed 100 while Intel Turbo Boost is active.
func collectWindowsCPUFrequency(nominalMHz *float64) *float64 {
	if runtime.GOOS != "windows" || nominalMHz == nil || !isFinitePositive(*nominalMHz) {
		return nil
	}
	if perfPercent, ok := nativeWindowsCPUPerformancePercent(); ok && isFinitePositive(perfPercent) {
		frequency := *nominalMHz * perfPercent / 100
		if isFinitePositive(frequency) {
			return &frequency
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	commandText := `$ErrorActionPreference='Stop'; $samples=(Get-Counter '\Processor Information(*)\% Processor Performance').CounterSamples | Where-Object { $_.InstanceName -notmatch '_Total' }; if($samples.Count -eq 0){exit 1}; [Math]::Round((($samples | Measure-Object -Property CookedValue -Average).Average), 3)`
	output, err := probeRunner(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", commandText)
	if err != nil {
		return nil
	}
	performancePercent, err := strconv.ParseFloat(strings.TrimSpace(string(output)), 64)
	if err != nil || !isFinitePositive(performancePercent) {
		return nil
	}
	frequency := *nominalMHz * performancePercent / 100
	if !isFinitePositive(frequency) {
		return nil
	}
	return &frequency
}

func isValidHardwareTemperature(value float64) bool {
	return isFinitePositive(value) && value <= 150
}

func isGPUTemperatureName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" || strings.Contains(lower, "memory") || strings.Contains(lower, "ambient") {
		return false
	}
	return strings.Contains(lower, "core") || strings.Contains(lower, "gpu") || strings.Contains(lower, "die") || strings.Contains(lower, "junction") || strings.Contains(lower, "hot spot")
}

type windowsHardwareMetadataPayload struct {
	Memory []struct {
		SpeedMHz           float64 `json:"speedMHz"`
		ConfiguredClockMHz float64 `json:"configuredClockMHz"`
		FormFactor         string  `json:"formFactor"`
	} `json:"memory"`
	Adapters []struct {
		Name           string `json:"name"`
		Model          string `json:"model"`
		LinkSpeed      string `json:"linkSpeed"`
		ConnectionType string `json:"connectionType"`
	} `json:"adapters"`
	Disks []struct {
		Name           string `json:"name"`
		InterfaceType  string `json:"interfaceType"`
		Model          string `json:"model"`
		Vendor         string `json:"vendor"`
		PhysicalDevice string `json:"physicalDevice"`
		DiskNumber     int    `json:"diskNumber"`
	} `json:"disks"`
	GPUs []struct {
		Name          string `json:"name"`
		PNPDeviceID   string `json:"pnpDeviceId"`
		DriverVersion string `json:"driverVersion"`
		AdapterRAM    uint64 `json:"adapterRAM"`
	} `json:"gpus"`
}

// collectWindowsInventory gathers every piece of slow-changing Windows hardware
// inventory in a single PowerShell run: memory modules, network adapters (with
// their model), disks and GPU adapters (with PNP id, driver and adapter RAM).
//
// This replaced four separate PowerShell invocations that each queried an
// overlapping subset — `Win32_VideoController` alone was read by the metadata,
// the GPU adapter, the GPU performance and the snapshot-alignment queries, and
// `Get-NetAdapter` by both the metadata and the network-model queries. One run
// per TTL is what makes the inventory cache actually pay off.
//
// WiFi signal strength is deliberately not part of this document: it is a
// per-cycle observation, not inventory, and folding it into the TTL cache would
// freeze a live reading for up to the full TTL.
func collectWindowsInventory() (windowsHardwareMetadata, []windowsGPUAdapterRecord) {
	if runtime.GOOS != "windows" {
		return emptyWindowsHardwareMetadata(), []windowsGPUAdapterRecord{}
	}

	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	commandText := `$ErrorActionPreference='Stop'; $memory=@(Get-CimInstance Win32_PhysicalMemory -ErrorAction SilentlyContinue | ForEach-Object { $form=switch([int]$_.FormFactor){8{'DIMM'}12{'SODIMM'}default{[string]$_.FormFactor}}; [pscustomobject]@{speedMHz=[double]$_.Speed; configuredClockMHz=[double]$_.ConfiguredClockSpeed; formFactor=$form} }); $adapters=@(Get-NetAdapter -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{name=[string]$_.Name; model=[string]$_.InterfaceDescription; linkSpeed=[string]$_.LinkSpeed; connectionType=[string]$_.MediaType} }); $disks=@(Get-Partition -ErrorAction SilentlyContinue | ForEach-Object { $disk=Get-Disk -Number $_.DiskNumber -ErrorAction SilentlyContinue; $key=if ($_.DriveLetter) { [string]$_.DriveLetter + ':' } elseif ($_.AccessPaths) { [string]$_.AccessPaths[0] } else { '' }; if ($key -and $disk) { [pscustomobject]@{name=$key; interfaceType=(([string]$disk.BusType) + ' ' + ([string]$disk.MediaType)).Trim(); model=[string]$disk.FriendlyName; vendor=[string]$disk.Manufacturer; physicalDevice=('\\.\PhysicalDrive' + [string]$disk.Number); diskNumber=[int]$disk.Number} } }); $gpus=@(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{name=[string]$_.Name; pnpDeviceId=[string]$_.PNPDeviceID; driverVersion=[string]$_.DriverVersion; adapterRAM=[UInt64]([Math]::Max(0,[Int64]$_.AdapterRAM))} }); [pscustomobject]@{memory=@($memory); adapters=@($adapters); disks=@($disks); gpus=@($gpus)} | ConvertTo-Json -Depth 4 -Compress`
	output, err := probeRunner(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", commandText)
	if err != nil {
		return emptyWindowsHardwareMetadata(), []windowsGPUAdapterRecord{}
	}

	var payload windowsHardwareMetadataPayload
	if err := json.Unmarshal(output, &payload); err != nil {
		return emptyWindowsHardwareMetadata(), []windowsGPUAdapterRecord{}
	}
	return parseWindowsInventoryPayload(payload)
}

func emptyWindowsHardwareMetadata() windowsHardwareMetadata {
	return windowsHardwareMetadata{
		GpuDrivers:     map[string]string{},
		Networks:       map[string]networkHardwareMetadata{},
		DiskInterfaces: map[string]string{},
		DiskMetadata:   map[string]diskHardwareMetadata{},
	}
}

// parseWindowsInventoryPayload turns the merged inventory JSON into the metadata
// maps and the adapter records. It is pure so the payload shape can be tested
// without Windows.
func parseWindowsInventoryPayload(payload windowsHardwareMetadataPayload) (windowsHardwareMetadata, []windowsGPUAdapterRecord) {
	result := emptyWindowsHardwareMetadata()
	adapters := []windowsGPUAdapterRecord{}
	var speedTotal float64
	var speedCount int
	for _, module := range payload.Memory {
		speed := module.ConfiguredClockMHz
		if speed <= 0 {
			speed = module.SpeedMHz
		}
		if speed > 0 {
			speedTotal += speed
			speedCount++
		}
		if result.MemoryFormFactor == "" && module.FormFactor != "" {
			result.MemoryFormFactor = module.FormFactor
		}
	}
	if speedCount > 0 {
		speed := speedTotal / float64(speedCount)
		result.MemorySpeedMHz = &speed
	}
	if len(payload.Memory) > 0 {
		slots := len(payload.Memory)
		result.MemorySlotCount = &slots
	}
	for _, adapter := range payload.Adapters {
		if adapter.Name == "" {
			continue
		}
		result.Networks[adapter.Name] = networkHardwareMetadata{
			Model:          adapter.Model,
			LinkSpeedMbps:  parseLinkSpeedMbps(adapter.LinkSpeed),
			ConnectionType: adapter.ConnectionType,
		}
	}
	for _, disk := range payload.Disks {
		if disk.Name != "" && disk.InterfaceType != "" {
			result.DiskInterfaces[disk.Name] = disk.InterfaceType
		}
		if disk.Name != "" {
			result.DiskMetadata[disk.Name] = diskHardwareMetadata{
				Model:          disk.Model,
				Vendor:         disk.Vendor,
				InterfaceType:  disk.InterfaceType,
				PhysicalDevice: disk.PhysicalDevice,
				DiskNumber:     disk.DiskNumber,
			}
		}
	}
	for _, gpu := range payload.GPUs {
		if gpu.Name != "" && gpu.DriverVersion != "" {
			result.GpuDrivers[gpu.Name] = gpu.DriverVersion
		}
		adapters = append(adapters, windowsGPUAdapterRecord{
			Name:          gpu.Name,
			PNPDeviceID:   gpu.PNPDeviceID,
			DriverVersion: gpu.DriverVersion,
			AdapterRAM:    gpu.AdapterRAM,
		})
	}
	return result, adapters
}

// applyWindowsWifiSignals overlays the per-cycle WiFi signal reading onto the
// cached network metadata. It stays outside the inventory TTL on purpose.
//
// The map is copied first: the caller stores the result in the merged slow
// metrics, and the cache is reused by later cycles, so writing through the
// cached map would let one cycle's overlay leak into the next.
func applyWindowsWifiSignals(metadata windowsHardwareMetadata) windowsHardwareMetadata {
	if runtime.GOOS != "windows" {
		return metadata
	}
	signals := collectWindowsWifiSignals()
	if len(signals) == 0 {
		return metadata
	}
	networks := make(map[string]networkHardwareMetadata, len(metadata.Networks)+len(signals))
	for name, entry := range metadata.Networks {
		networks[name] = entry
	}
	for name, signal := range signals {
		entry := networks[name]
		entry.SignalStrengthPercent = signal
		networks[name] = entry
	}
	metadata.Networks = networks
	return metadata
}

func collectWindowsWifiSignals() map[string]*float64 {
	result := map[string]*float64{}
	if runtime.GOOS != "windows" {
		return result
	}
	if signals, ok := nativeWindowsWifiSignals(); ok {
		return signals
	}
	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	output, err := probeRunner(ctx, "netsh.exe", "wlan", "show", "interfaces")
	if err != nil {
		return result
	}
	currentName := ""
	for _, line := range strings.Split(string(output), "\n") {
		trimmed := strings.TrimSpace(line)
		lower := strings.ToLower(trimmed)
		if strings.HasPrefix(lower, "name") || strings.HasPrefix(trimmed, "名称") {
			if index := strings.IndexAny(trimmed, ":："); index >= 0 {
				currentName = strings.TrimSpace(trimmed[index+1:])
			}
			continue
		}
		if (strings.HasPrefix(lower, "signal") || strings.HasPrefix(trimmed, "信号")) && currentName != "" {
			if index := strings.IndexAny(trimmed, ":："); index >= 0 {
				value := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(trimmed[index+1:]), "%"))
				if parsed, parseErr := strconv.ParseFloat(value, 64); parseErr == nil && parsed >= 0 && parsed <= 100 {
					result[currentName] = &parsed
				}
			}
		}
	}
	return result
}

func collectWindowsDiskSensorMetadata(metadata map[string]diskHardwareMetadata) map[string]diskSensorMetadata {
	result := map[string]diskSensorMetadata{}
	if runtime.GOOS != "windows" || len(metadata) == 0 {
		return result
	}

	physicalDevices := map[string]struct{}{}
	for _, disk := range metadata {
		if disk.PhysicalDevice != "" {
			physicalDevices[disk.PhysicalDevice] = struct{}{}
		}
	}
	if smartctlPath := resolveSmartctlPath(); smartctlPath != "" {
		for devicePath := range physicalDevices {
			if sensor, ok := collectSmartctlDiskSensor(smartctlPath, devicePath); ok {
				result[devicePath] = sensor
			}
		}
	}

	reliability := collectWindowsStorageReliabilityMetadata()
	for _, disk := range metadata {
		if disk.PhysicalDevice == "" {
			continue
		}
		if sensor, ok := reliability[disk.DiskNumber]; ok {
			merged := result[disk.PhysicalDevice]
			mergeDiskSensorMetadata(&merged, sensor)
			result[disk.PhysicalDevice] = merged
		}
	}
	return result
}

func resolveSmartctlPath() string {
	if runtime.GOOS == "windows" {
		for _, command := range []string{"smartctl.exe", "smartctl"} {
			if path, err := exec.LookPath(command); err == nil {
				return path
			}
		}
		return ""
	}
	path, _ := exec.LookPath("smartctl")
	return path
}

func collectSmartctlDiskSensor(smartctlPath, devicePath string) (diskSensorMetadata, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	var output bytes.Buffer
	args := []string{"-a", "-j", "--device=auto"}
	if runtime.GOOS == "linux" {
		args = append(args, "-n", "standby")
	}
	args = append(args, devicePath)
	recordProbeSpawn("smartctl")
	command := exec.CommandContext(ctx, smartctlPath, args...)
	command.Stdout = &output
	command.Stderr = &bytes.Buffer{}
	_ = command.Run()
	if output.Len() == 0 {
		return diskSensorMetadata{}, false
	}
	metadata, ok := parseSmartctlJSON(output.Bytes())
	if ok && metadata.TemperatureC != nil {
		if len(metadata.TemperatureSensors) == 0 {
			value := *metadata.TemperatureC
			metadata.TemperatureSensors = []temperatureSensorReading{newTemperatureSensorReading(
				"temperature-smartctl-"+sanitizeKey(devicePath),
				"smartctl",
				"smartctl",
				filepath.Base(devicePath),
				"storage",
				devicePath,
				"SMART Temperature",
				&value,
				nil,
				nil,
				nil,
				"storage_composite",
				"SMART disk temperature; alternate source",
			)}
		}
		for index := range metadata.TemperatureSensors {
			sensor := &metadata.TemperatureSensors[index]
			sensor.ID = limitTelemetryIdentifier("temperature-smartctl-" + sanitizeKey(devicePath+"-"+sensor.RawName))
			sensor.Hardware = filepath.Base(devicePath)
			sensor.HardwareType = "storage"
			sensor.InstanceID = devicePath
			sensor.DisplayName = strings.TrimSpace(strings.Trim(strings.Join([]string{sensor.Hardware, sensor.RawName}, " · "), " ·"))
		}
	}
	return metadata, ok
}

func parseSmartctlJSON(raw []byte) (diskSensorMetadata, bool) {
	trimmed := bytes.TrimSpace(raw)
	start := bytes.IndexByte(trimmed, '{')
	end := bytes.LastIndexByte(trimmed, '}')
	if start < 0 || end < start {
		return diskSensorMetadata{}, false
	}
	var root map[string]any
	if err := json.Unmarshal(trimmed[start:end+1], &root); err != nil {
		return diskSensorMetadata{}, false
	}
	metadata := diskSensorMetadata{}
	if passed, ok := jsonBoolAt(root, "smart_status", "passed"); ok {
		if passed {
			metadata.HealthStatus = "good"
			metadata.HealthReason = "SMART status passed"
		} else {
			metadata.HealthStatus = "bad"
			metadata.HealthReason = "SMART status failed"
		}
	}
	for _, candidate := range []struct {
		name string
		path []string
	}{
		{name: "SMART Temperature", path: []string{"temperature", "current"}},
		{name: "NVMe Composite", path: []string{"nvme_smart_health_information_log", "temperature"}},
		{name: "NVMe Temperature Sensor 1", path: []string{"nvme_smart_health_information_log", "temperature_sensor_1"}},
	} {
		value, ok := jsonNumberAt(root, candidate.path...)
		if !ok || value <= 0 || value > 150 {
			continue
		}
		if metadata.TemperatureC == nil {
			valueCopy := value
			metadata.TemperatureC = &valueCopy
		}
		valueCopy := value
		metadata.TemperatureSensors = append(metadata.TemperatureSensors, newTemperatureSensorReading(
			"temperature-smartctl-"+sanitizeKey(strings.Join(candidate.path, "-")),
			"smartctl",
			"smartctl",
			"storage",
			"storage",
			"",
			candidate.name,
			&valueCopy,
			nil,
			nil,
			nil,
			"storage_composite",
			"SMART disk temperature; alternate source",
		))
	}
	if used, ok := jsonNumberAt(root, "nvme_smart_health_information_log", "percentage_used"); ok && used >= 0 && used <= 100 {
		value := 100 - used
		metadata.HealthPercent = &value
	}
	for _, item := range jsonObjectArrayAt(root, "ata_smart_data", "table") {
		id, _ := jsonNumberAt(item, "id")
		name, _ := jsonStringAt(item, "name")
		rawValue, _ := jsonNumberAt(item, "raw", "value")
		threshold, _ := jsonNumberAt(item, "thresh")
		if id > 0 || name != "" {
			metadata.SmartAttributes = append(metadata.SmartAttributes, diskSmartAttribute{
				ID:        int(id),
				Name:      name,
				Value:     rawValue,
				Threshold: threshold,
			})
		}
		lowerName := strings.ToLower(name)
		if metadata.TemperatureC == nil && strings.Contains(lowerName, "temperature") && rawValue > 0 && rawValue <= 150 {
			value := rawValue
			metadata.TemperatureC = &value
		}
		if metadata.HealthPercent == nil && (strings.Contains(lowerName, "percent used") || strings.Contains(lowerName, "percentage used")) && rawValue >= 0 && rawValue <= 100 {
			value := 100 - rawValue
			metadata.HealthPercent = &value
		}
		if metadata.HealthPercent == nil && (strings.Contains(lowerName, "life") || strings.Contains(lowerName, "remaining")) && rawValue >= 0 && rawValue <= 100 {
			value := rawValue
			metadata.HealthPercent = &value
		}
	}
	return metadata, metadata.TemperatureC != nil || metadata.HealthStatus != "" || metadata.HealthPercent != nil || len(metadata.SmartAttributes) > 0
}

func collectWindowsStorageReliabilityMetadata() map[int]diskSensorMetadata {
	result := map[int]diskSensorMetadata{}
	if runtime.GOOS != "windows" {
		return result
	}
	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	commandText := `$ErrorActionPreference='SilentlyContinue'; $rows=@(Get-Disk -ErrorAction SilentlyContinue | ForEach-Object { $disk=$_; $counter=Get-StorageReliabilityCounter -PhysicalDisk $disk -ErrorAction SilentlyContinue; if($counter){ [pscustomobject]@{diskNumber=[int]$disk.Number; temperature=[double]$counter.Temperature; wear=[double]$counter.Wear} } }); @($rows) | ConvertTo-Json -Depth 4 -Compress`
	output, err := probeRunner(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", commandText)
	if err != nil || len(bytes.TrimSpace(output)) == 0 {
		return result
	}
	var raw json.RawMessage = bytes.TrimSpace(output)
	records, err := decodeJSONList[windowsStorageReliabilityRecord](raw)
	if err != nil {
		return result
	}
	for _, record := range records {
		metadata := diskSensorMetadata{}
		if record.Temperature > 0 && record.Temperature <= 150 {
			value := record.Temperature
			metadata.TemperatureC = &value
		}
		if record.Wear >= 0 && record.Wear <= 100 {
			value := 100 - record.Wear
			metadata.HealthPercent = &value
		}
		if metadata.TemperatureC != nil || metadata.HealthPercent != nil {
			metadata.HealthReason = "Windows Storage Reliability Counter"
			if metadata.TemperatureC != nil {
				value := *metadata.TemperatureC
				metadata.TemperatureSensors = []temperatureSensorReading{newTemperatureSensorReading(
					fmt.Sprintf("temperature-windows-storage-reliability-%d", record.DiskNumber),
					"windows-storage-reliability",
					"storage-reliability",
					fmt.Sprintf("Disk %d", record.DiskNumber),
					"storage",
					"",
					"StorageReliabilityCounter Temperature",
					&value,
					nil,
					nil,
					nil,
					"storage_composite",
					"Windows Storage Reliability Counter; alternate source",
				)}
			}
			result[record.DiskNumber] = metadata
		}
	}
	return result
}

type windowsStorageReliabilityRecord struct {
	DiskNumber  int     `json:"diskNumber"`
	Temperature float64 `json:"temperature"`
	Wear        float64 `json:"wear"`
}

func collectLinuxDiskSensorMetadata(disks []diskDeviceStats) map[string]diskSensorMetadata {
	result := map[string]diskSensorMetadata{}
	if runtime.GOOS != "linux" {
		return result
	}
	// NVMe composite temperature is available from hwmon even on hosts without
	// smartctl. Associate the controller with its namespaces, not hwmonN (which
	// changes across boots).
	for _, hwmonPath := range globFiles("/sys/class/hwmon/hwmon*") {
		if readTrimmedFile(filepath.Join(hwmonPath, "name")) != "nvme" {
			continue
		}
		devicePath, err := filepath.EvalSymlinks(filepath.Join(hwmonPath, "device"))
		if err != nil {
			continue
		}
		controller := filepath.Base(devicePath)
		if !strings.HasPrefix(controller, "nvme") {
			continue
		}
		if _, err := strconv.Atoi(strings.TrimPrefix(controller, "nvme")); err != nil {
			continue
		}
		temperature, ok := readLinuxRawSensorValue(filepath.Join(hwmonPath, "temp1_input"), 1000)
		if !ok || !isValidHardwareTemperature(temperature) {
			continue
		}
		for _, disk := range disks {
			device := linuxBlockDeviceName(disk.SourceKey)
			if strings.HasPrefix(device, controller+"n") {
				value := temperature
				result[sanitizeKey(device)] = diskSensorMetadata{TemperatureC: &value}
			}
		}
	}
	smartctlPath := resolveSmartctlPath()
	if smartctlPath == "" {
		return result
	}
	seen := map[string]struct{}{}
	for _, disk := range disks {
		device := linuxBlockDeviceName(disk.SourceKey)
		if device == "" || !isSmartctlBlockDevice(device) {
			continue
		}
		if _, exists := seen[device]; exists {
			continue
		}
		seen[device] = struct{}{}
		devicePath := "/dev/" + device
		if sensor, ok := collectSmartctlDiskSensor(smartctlPath, devicePath); ok {
			key := sanitizeKey(device)
			mergeDiskSensorMetadata(&sensor, result[key])
			result[key] = sensor
		}
	}
	return result
}

func mergeDiskSensorMetadata(target *diskSensorMetadata, source diskSensorMetadata) {
	if target.TemperatureC == nil {
		target.TemperatureC = source.TemperatureC
	}
	if target.HealthStatus == "" {
		target.HealthStatus = source.HealthStatus
	}
	if target.HealthReason == "" {
		target.HealthReason = source.HealthReason
	}
	if target.HealthPercent == nil {
		target.HealthPercent = source.HealthPercent
	}
	if len(target.SmartAttributes) == 0 {
		target.SmartAttributes = source.SmartAttributes
	}
	if len(source.TemperatureSensors) > 0 {
		target.TemperatureSensors = mergeTemperatureSensors(target.TemperatureSensors, source.TemperatureSensors)
	}
}

func applyDiskSensorMetadata(target *diskDeviceStats, source diskSensorMetadata) {
	if target == nil {
		return
	}
	if target.TemperatureC == nil {
		target.TemperatureC = source.TemperatureC
	}
	if target.HealthStatus == "" {
		target.HealthStatus = source.HealthStatus
	}
	if target.HealthReason == "" {
		target.HealthReason = source.HealthReason
	}
	if target.HealthPercent == nil {
		target.HealthPercent = source.HealthPercent
	}
	if len(target.SmartAttributes) == 0 {
		target.SmartAttributes = source.SmartAttributes
	}
}

func jsonNumberAt(value any, path ...string) (float64, bool) {
	current := value
	for _, key := range path {
		object, ok := current.(map[string]any)
		if !ok {
			return 0, false
		}
		var next any
		found := false
		for actualKey, candidate := range object {
			if strings.EqualFold(actualKey, key) {
				next = candidate
				found = true
				break
			}
		}
		if !found {
			return 0, false
		}
		current = next
	}
	switch number := current.(type) {
	case float64:
		return number, true
	case json.Number:
		parsed, err := number.Float64()
		return parsed, err == nil
	default:
		return 0, false
	}
}

func jsonStringAt(value any, path ...string) (string, bool) {
	current := value
	for _, key := range path {
		object, ok := current.(map[string]any)
		if !ok {
			return "", false
		}
		var next any
		found := false
		for actualKey, candidate := range object {
			if strings.EqualFold(actualKey, key) {
				next = candidate
				found = true
				break
			}
		}
		if !found {
			return "", false
		}
		current = next
	}
	stringValue, ok := current.(string)
	return stringValue, ok
}

func jsonBoolAt(value any, path ...string) (bool, bool) {
	current := value
	for _, key := range path {
		object, ok := current.(map[string]any)
		if !ok {
			return false, false
		}
		var next any
		found := false
		for actualKey, candidate := range object {
			if strings.EqualFold(actualKey, key) {
				next = candidate
				found = true
				break
			}
		}
		if !found {
			return false, false
		}
		current = next
	}
	boolean, ok := current.(bool)
	return boolean, ok
}

func jsonObjectArrayAt(value any, path ...string) []map[string]any {
	current := value
	for _, key := range path {
		object, ok := current.(map[string]any)
		if !ok {
			return nil
		}
		var next any
		found := false
		for actualKey, candidate := range object {
			if strings.EqualFold(actualKey, key) {
				next = candidate
				found = true
				break
			}
		}
		if !found {
			return nil
		}
		current = next
	}
	array, ok := current.([]any)
	if !ok {
		return nil
	}
	result := make([]map[string]any, 0, len(array))
	for _, item := range array {
		if object, ok := item.(map[string]any); ok {
			result = append(result, object)
		}
	}
	return result
}

func parseLinkSpeedMbps(raw string) *float64 {
	parts := strings.Fields(strings.TrimSpace(raw))
	if len(parts) == 0 {
		return nil
	}
	value, err := strconv.ParseFloat(parts[0], 64)
	if err != nil || value <= 0 {
		return nil
	}
	if len(parts) > 1 && strings.EqualFold(parts[1], "Gbps") {
		value *= 1000
	}
	return &value
}

// NVIDIA's driver reports the actual graphics clock, including boost states, through nvidia-smi.
func collectNvidiaGPUs() []gpuDeviceStats {
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" {
		return []gpuDeviceStats{}
	}

	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	command := "nvidia-smi"
	if runtime.GOOS == "windows" {
		command = "nvidia-smi.exe"
	}
	output, err := probeRunner(
		ctx,
		command,
		"--query-gpu=name,utilization.gpu,clocks.current.graphics,temperature.gpu,memory.used,memory.total",
		"--format=csv,noheader,nounits",
	)
	if err != nil {
		return []gpuDeviceStats{}
	}

	result := []gpuDeviceStats{}
	for index, line := range strings.Split(strings.TrimSpace(string(output)), "\n") {
		parts := strings.Split(strings.TrimSpace(line), ",")
		if len(parts) != 6 {
			continue
		}
		name := strings.TrimSpace(parts[0])
		gpu := gpuDeviceStats{
			ID:         fmt.Sprintf("gpu-%s-%d", sanitizeKey(name), index),
			Name:       name,
			MemoryKind: "dedicated",
		}
		if frequency, ok := parseNonNegativeFloat(parts[2]); ok {
			gpu.FrequencyMHz = &frequency
		}
		if value, ok := parseNonNegativeFloat(parts[1]); ok {
			gpu.UtilizationPercent = value
			gpu.utilizationObserved = true
		}
		if value, ok := parseNonNegativeFloat(parts[3]); ok {
			gpu.TemperatureC = &value
			gpu.TemperatureSource = "nvidia-smi"
		}
		if value, ok := parseNonNegativeFloat(parts[4]); ok {
			gpu.MemoryUsedBytes = uint64(value * 1024 * 1024)
			gpu.memoryObserved = true
		}
		if value, ok := parseNonNegativeFloat(parts[5]); ok {
			gpu.MemoryTotalBytes = uint64(value * 1024 * 1024)
			gpu.memoryObserved = true
		}
		result = append(result, gpu)
	}
	return result
}

type windowsGPUAdapterRecord struct {
	Name          string `json:"name"`
	PNPDeviceID   string `json:"pnpDeviceId"`
	DriverVersion string `json:"driverVersion"`
	AdapterRAM    uint64 `json:"adapterRAM"`
}

type windowsGPUAdapterMemoryRecord struct {
	Name           string `json:"name"`
	DedicatedUsage uint64 `json:"dedicatedUsage"`
	SharedUsage    uint64 `json:"sharedUsage"`
	TotalCommitted uint64 `json:"totalCommitted"`
}

type windowsGPUEngineRecord struct {
	Name               string  `json:"name"`
	UtilizationPercent float64 `json:"utilizationPercent"`
}

type windowsGPUPerformancePayload struct {
	Memory  json.RawMessage `json:"memory"`
	Engines json.RawMessage `json:"engines"`
}

type windowsGPUPerformanceAggregate struct {
	Key                 string
	Utilization         float64
	UtilizationObserved bool
	Encode              float64
	Decode              float64
	MemoryUsed          uint64
	DedicatedUsed       uint64
	SharedUsed          uint64
	MemoryObserved      bool
	MemoryTotal         uint64
	TotalCommitted      uint64
}

// Windows exposes GPU utilization and adapter memory through the standard
// GPUPerformanceCounters provider even when LibreHardwareMonitor or
// nvidia-smi is unavailable. The counter names contain a LUID, so the
// fallback keeps that identifier unless it can safely associate it with a
// non-virtual Win32_VideoController adapter.
//
// The adapter records come from the shared inventory cache; only the dynamic
// performance counters are queried here.
func collectWindowsGPUPerformance(adapters []windowsGPUAdapterRecord) []gpuDeviceStats {
	if runtime.GOOS != "windows" {
		return []gpuDeviceStats{}
	}
	if memory, engines, ok := nativeWindowsGPUPerformanceRecords(); ok {
		return aggregateWindowsGPUPerformance(memory, engines, adapters)
	}

	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	commandText := `$ErrorActionPreference='Stop'; $memory=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{name=[string]$_.Name; dedicatedUsage=[UInt64]$_.DedicatedUsage; sharedUsage=[UInt64]$_.SharedUsage; totalCommitted=[UInt64]$_.TotalCommitted} }); $engines=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{name=[string]$_.Name; utilizationPercent=[double]$_.UtilizationPercentage} }); ConvertTo-Json -InputObject ([pscustomobject]@{memory=[array]$memory; engines=[array]$engines}) -Depth 5 -Compress`
	output, err := probeRunner(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", commandText)
	if err != nil {
		return []gpuDeviceStats{}
	}
	var payload windowsGPUPerformancePayload
	if err := json.Unmarshal(bytes.TrimSpace(output), &payload); err != nil {
		return []gpuDeviceStats{}
	}
	memory, err := decodeJSONList[windowsGPUAdapterMemoryRecord](payload.Memory)
	if err != nil {
		return []gpuDeviceStats{}
	}
	engines, err := decodeJSONList[windowsGPUEngineRecord](payload.Engines)
	if err != nil {
		return []gpuDeviceStats{}
	}
	return aggregateWindowsGPUPerformance(memory, engines, adapters)
}

func aggregateWindowsGPUPerformance(
	memory []windowsGPUAdapterMemoryRecord,
	engines []windowsGPUEngineRecord,
	adapters []windowsGPUAdapterRecord,
) []gpuDeviceStats {
	aggregates := map[string]*windowsGPUPerformanceAggregate{}
	for _, item := range memory {
		key := gpuCounterLUID(item.Name)
		if key == "" {
			continue
		}
		if item.DedicatedUsage == 0 && item.SharedUsage <= 65536 {
			continue
		}
		aggregate := getGPUPerformanceAggregate(aggregates, key)
		aggregate.MemoryUsed += item.DedicatedUsage + item.SharedUsage
		aggregate.DedicatedUsed += item.DedicatedUsage
		aggregate.SharedUsed += item.SharedUsage
		aggregate.MemoryObserved = true
		aggregate.TotalCommitted = maxUint64(aggregate.TotalCommitted, item.TotalCommitted)
	}
	for _, item := range engines {
		key := gpuCounterLUID(item.Name)
		if key == "" || !isFiniteNonNegative(item.UtilizationPercent) {
			continue
		}
		aggregate := getGPUPerformanceAggregate(aggregates, key)
		engineType := strings.ToLower(item.Name)
		value := math.Min(100, math.Max(0, item.UtilizationPercent))
		switch {
		case strings.Contains(engineType, "videoencode") || strings.Contains(engineType, "encode"):
			aggregate.Encode = math.Max(aggregate.Encode, value)
		case strings.Contains(engineType, "videodecode") || strings.Contains(engineType, "decode"):
			aggregate.Decode = math.Max(aggregate.Decode, value)
		default:
			aggregate.Utilization = math.Max(aggregate.Utilization, value)
			aggregate.UtilizationObserved = true
		}
	}

	if adapters == nil {
		adapters = []windowsGPUAdapterRecord{}
	}
	physicalAdapters := make([]windowsGPUAdapterRecord, 0, len(adapters))
	for _, adapter := range adapters {
		if strings.TrimSpace(adapter.Name) != "" && !isVirtualGPUAdapter(adapter.Name, adapter.PNPDeviceID) {
			physicalAdapters = append(physicalAdapters, adapter)
		}
	}
	if len(physicalAdapters) == 0 {
		for _, adapter := range adapters {
			if strings.TrimSpace(adapter.Name) != "" {
				physicalAdapters = append(physicalAdapters, adapter)
			}
		}
	}
	keys := make([]string, 0, len(aggregates))
	for key := range aggregates {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		left := aggregates[keys[i]]
		right := aggregates[keys[j]]
		leftScore := left.Utilization + float64(left.MemoryUsed)/float64(maxUint64(1, left.TotalCommitted))
		rightScore := right.Utilization + float64(right.MemoryUsed)/float64(maxUint64(1, right.TotalCommitted))
		if leftScore == rightScore {
			return keys[i] < keys[j]
		}
		return leftScore > rightScore
	})
	if len(physicalAdapters) > 0 && len(keys) > len(physicalAdapters) {
		// Virtual display adapters can create their own LUID with only a few
		// bytes of shared memory. Do not expose those as extra physical GPUs
		// when WMI has already identified the real adapter count.
		keys = keys[:len(physicalAdapters)]
	}

	result := make([]gpuDeviceStats, 0, len(keys))
	for index, key := range keys {
		aggregate := aggregates[key]
		name := "Windows GPU " + key
		driver := ""
		if index < len(physicalAdapters) {
			name = physicalAdapters[index].Name
			driver = physicalAdapters[index].DriverVersion
		}
		gpu := gpuDeviceStats{
			ID:                  "gpu-windows-" + sanitizeKey(key),
			Name:                name,
			UtilizationPercent:  round(aggregate.Utilization),
			utilizationObserved: aggregate.UtilizationObserved,
			DriverVersion:       driver,
		}
		if index < len(physicalAdapters) {
			keySource := strings.TrimSpace(physicalAdapters[index].PNPDeviceID)
			if keySource == "" {
				keySource = physicalAdapters[index].Name
			}
			gpu.ID = "gpu-" + sanitizeKey(keySource)
			gpu.Integrated = isIntegratedGPUName(name)
			if gpu.Integrated {
				gpu.MemoryKind = "shared"
				gpu.MemoryUsedBytes = aggregate.SharedUsed
			} else {
				gpu.MemoryKind = "dedicated"
				gpu.MemoryUsedBytes = aggregate.DedicatedUsed
			}
			gpu.memoryObserved = aggregate.MemoryObserved
		} else {
			gpu.MemoryUsedBytes = aggregate.MemoryUsed
			gpu.MemoryKind = "unknown"
			gpu.memoryObserved = aggregate.MemoryObserved
		}
		if aggregate.Encode > 0 {
			value := round(aggregate.Encode)
			gpu.EncodeUtilizationPercent = &value
		}
		if aggregate.Decode > 0 {
			value := round(aggregate.Decode)
			gpu.DecodeUtilizationPercent = &value
		}
		if index < len(physicalAdapters) && !gpu.Integrated && physicalAdapters[index].AdapterRAM > 0 {
			// AdapterRAM is useful as a dedicated VRAM capacity for a
			// discrete adapter. TotalCommitted is a current committed usage
			// value, not a capacity, and must not become the denominator.
			gpu.MemoryTotalBytes = physicalAdapters[index].AdapterRAM
		}
		result = append(result, gpu)
	}
	return result
}

// Keep a physical adapter visible even when Windows exposes no GPU performance
// counter samples for the current session. This still provides the stable
// model, driver, and adapter-memory metadata needed by the device dashboard.
//
// The adapter records come from the shared inventory cache; this function is a
// pure projection and spawns nothing. It is deliberately not OS-guarded so the
// projection can be tested off Windows; the caller only reaches it on Windows.
func windowsGPUAdaptersFromRecords(records []windowsGPUAdapterRecord) []gpuDeviceStats {
	if records == nil {
		records = []windowsGPUAdapterRecord{}
	}
	filteredRecords := make([]windowsGPUAdapterRecord, 0, len(records))
	for _, record := range records {
		if !isVirtualGPUAdapter(record.Name, record.PNPDeviceID) {
			filteredRecords = append(filteredRecords, record)
		}
	}
	if len(filteredRecords) > 0 {
		records = filteredRecords
	}
	result := make([]gpuDeviceStats, 0, len(records))
	seen := map[string]struct{}{}
	for index, record := range records {
		name := strings.TrimSpace(record.Name)
		if name == "" {
			name = fmt.Sprintf("GPU %d", index+1)
		}
		keySource := strings.TrimSpace(record.PNPDeviceID)
		if keySource == "" {
			keySource = name
		}
		id := "gpu-" + sanitizeKey(keySource)
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		result = append(result, gpuDeviceStats{
			ID:                 id,
			Name:               name,
			Integrated:         isIntegratedGPUName(name),
			MemoryKind:         gpuMemoryKindForAdapter(name, record.AdapterRAM),
			MemoryTotalBytes:   gpuMemoryTotalForAdapter(name, record.AdapterRAM),
			DriverVersion:      strings.TrimSpace(record.DriverVersion),
			UtilizationPercent: 0,
		})
	}
	return result
}

func decodeJSONList[T any](raw json.RawMessage) ([]T, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return []T{}, nil
	}
	var list []T
	if trimmed[0] == '[' {
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return nil, err
		}
		return list, nil
	}
	var single T
	if err := json.Unmarshal(trimmed, &single); err != nil {
		return nil, err
	}
	return []T{single}, nil
}

func gpuCounterLUID(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	start := strings.Index(lower, "luid_")
	if start < 0 {
		return ""
	}
	end := strings.Index(lower[start:], "_phys_")
	if end < 0 {
		return lower[start:]
	}
	return lower[start : start+end]
}

func getGPUPerformanceAggregate(aggregates map[string]*windowsGPUPerformanceAggregate, key string) *windowsGPUPerformanceAggregate {
	if value, ok := aggregates[key]; ok {
		return value
	}
	value := &windowsGPUPerformanceAggregate{Key: key}
	aggregates[key] = value
	return value
}

func maxUint64(left, right uint64) uint64 {
	if left > right {
		return left
	}
	return right
}

func isFiniteNonNegative(value float64) bool {
	return value >= 0 && !math.IsNaN(value) && !math.IsInf(value, 0)
}

func parsePositiveFloat(raw string) (float64, bool) {
	value, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	if err != nil || !isFinitePositive(value) {
		return 0, false
	}
	return value, true
}

func parseNonNegativeFloat(raw string) (float64, bool) {
	value, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	if err != nil || !isFiniteNonNegative(value) {
		return 0, false
	}
	return value, true
}

func collectDiskHardwareMetadata(deviceName string) diskHardwareMetadata {
	if runtime.GOOS != "linux" {
		return diskHardwareMetadata{}
	}

	blockName := linuxBlockDeviceName(deviceName)
	if blockName == "" {
		return diskHardwareMetadata{}
	}
	basePath := filepath.Join("/sys/class/block", blockName)
	model := readTrimmedFile(filepath.Join(basePath, "device", "model"))
	vendor := readTrimmedFile(filepath.Join(basePath, "device", "vendor"))
	interfaceType := linuxDiskInterfaceType(basePath, model)
	return diskHardwareMetadata{
		Model:         model,
		Vendor:        vendor,
		InterfaceType: interfaceType,
	}
}

// smartctl is an optional Linux fallback for disks that do not expose a
// temperature through hwmon. The command is intentionally limited to the
// physical block devices referenced by mounted partitions and uses standby
// mode so a passive monitoring cycle does not wake a sleeping disk.
func collectLinuxDiskTemperatures(partitions []disk.PartitionStat) map[string]*float64 {
	result := map[string]*float64{}
	if runtime.GOOS != "linux" {
		return result
	}
	smartctlPath, err := exec.LookPath("smartctl")
	if err != nil {
		return result
	}

	devices := []string{}
	seen := map[string]struct{}{}
	for _, partition := range partitions {
		device := linuxBlockDeviceName(partition.Device)
		if device == "" || !isSmartctlBlockDevice(device) {
			continue
		}
		if _, exists := seen[device]; exists {
			continue
		}
		seen[device] = struct{}{}
		devices = append(devices, device)
	}
	if len(devices) == 0 {
		return result
	}

	deadline := time.Now().Add(hardwareSensorsTimeout)
	for _, device := range devices {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			break
		}
		if remaining > 3*time.Second {
			remaining = 3 * time.Second
		}
		ctx, cancel := context.WithTimeout(context.Background(), remaining)
		output, commandErr := probeRunner(ctx, smartctlPath, "-A", "-n", "standby", "/dev/"+device)
		cancel()
		if commandErr != nil && len(output) == 0 {
			continue
		}
		if temperature := parseSmartctlTemperature(output); temperature != nil {
			result[device] = temperature
		}
	}
	return result
}

func isSmartctlBlockDevice(device string) bool {
	lower := strings.ToLower(device)
	for _, prefix := range []string{"sd", "hd", "vd", "xvd", "nvme", "mmcblk"} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func parseSmartctlTemperature(output []byte) *float64 {
	for _, rawLine := range strings.Split(string(output), "\n") {
		line := strings.TrimSpace(rawLine)
		lower := strings.ToLower(line)
		if !strings.Contains(lower, "temperature") {
			continue
		}

		valueFields := line
		if colon := strings.IndexAny(line, ":："); colon >= 0 {
			valueFields = line[colon+1:]
		}
		fields := strings.Fields(valueFields)
		values := []float64{}
		for _, field := range fields {
			clean := strings.Trim(field, "()[],;")
			if strings.Contains(clean, "/") {
				continue
			}
			value, err := strconv.ParseFloat(clean, 64)
			if err == nil && value > 0 && value <= 150 {
				values = append(values, value)
			}
		}
		if len(values) == 0 {
			continue
		}
		if strings.Contains(line, ":") || strings.Contains(line, "：") {
			value := values[0]
			return &value
		}
		value := values[len(values)-1]
		return &value
	}
	return nil
}

func linuxBlockDeviceName(deviceName string) string {
	name := strings.TrimSpace(deviceName)
	if name == "" {
		return ""
	}
	name = filepath.Base(strings.TrimPrefix(name, "/dev/"))
	for _, prefix := range []string{"nvme", "mmcblk"} {
		if strings.HasPrefix(name, prefix) {
			if partitionIndex := strings.LastIndex(name, "p"); partitionIndex > len(prefix) && allDigits(name[partitionIndex+1:]) {
				return name[:partitionIndex]
			}
			return name
		}
	}
	for _, prefix := range []string{"sd", "hd", "vd", "xvd"} {
		if strings.HasPrefix(name, prefix) {
			return trimTrailingDigits(name)
		}
	}
	return name
}

func linuxDiskInterfaceType(basePath, model string) string {
	if strings.Contains(strings.ToLower(model), "virtual") {
		return "Virtual"
	}
	subsystem, err := filepath.EvalSymlinks(filepath.Join(basePath, "device", "subsystem"))
	if err != nil {
		subsystem, _ = filepath.EvalSymlinks(filepath.Join(basePath, "device"))
	}
	lower := strings.ToLower(subsystem)
	switch {
	case strings.Contains(lower, "nvme"):
		return "NVMe"
	case strings.Contains(lower, "ata"):
		return "SATA"
	case strings.Contains(lower, "virtio"):
		return "VirtIO"
	case strings.Contains(lower, "usb"):
		return "USB"
	case strings.Contains(lower, "scsi"):
		return "SCSI"
	case strings.Contains(lower, "mmc"):
		return "MMC"
	}
	return ""
}

func readTrimmedFile(path string) string {
	value, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(value))
}

func allDigits(value string) bool {
	if value == "" {
		return false
	}
	for _, character := range value {
		if character < '0' || character > '9' {
			return false
		}
	}
	return true
}

func trimTrailingDigits(value string) string {
	index := len(value)
	for index > 0 && value[index-1] >= '0' && value[index-1] <= '9' {
		index--
	}
	if index == 0 {
		return value
	}
	return value[:index]
}

func isFinitePositive(value float64) bool {
	return value > 0 && !math.IsInf(value, 0) && !math.IsNaN(value)
}

func maxSensorValue(current, candidate *float64) *float64 {
	if candidate == nil || !isFinitePositive(*candidate) {
		return current
	}
	if current == nil || *candidate > *current {
		value := *candidate
		return &value
	}
	return current
}

// collectDisks returns the mounted disks plus the Linux smartctl -A fallback
// map it used. When refreshTemperatures is false the cached map is reused and
// no smartctl process is spawned; the caller stores the returned map back into
// the asset cache when it was refreshed.
func collectDisks(cachedTemperatures map[string]*float64, refreshTemperatures bool) ([]diskDeviceStats, storageUsage, map[string]*float64, error) {
	if runtime.GOOS == "darwin" {
		return collectDarwinDisks(cachedTemperatures)
	}
	partitions, err := collectDiskPartitions()
	if err != nil {
		return nil, storageUsage{}, cachedTemperatures, err
	}

	disks := make([]diskDeviceStats, 0, len(partitions))
	seen := map[string]struct{}{}
	diskTemperatures := cachedTemperatures
	if refreshTemperatures {
		diskTemperatures = collectLinuxDiskTemperatures(partitions)
	}
	var totalBytes uint64
	var usedBytes uint64

	for _, partition := range partitions {
		mountPoint := strings.TrimSpace(partition.Mountpoint)
		if mountPoint == "" || shouldSkipMount(mountPoint, partition.Device, partition.Fstype) {
			continue
		}
		if _, exists := seen[mountPoint]; exists {
			continue
		}
		seen[mountPoint] = struct{}{}

		usage, usageErr := diskUsageWithTimeout(mountPoint, diskUsageTimeout)
		if usageErr != nil {
			if errors.Is(usageErr, errDiskUsageTimeout) {
				logCategoryf(logCategoryDiskSlow, "disk usage skipped for %s: %v", mountPoint, usageErr)
			}
			continue
		}
		if usage.Total == 0 {
			continue
		}

		deviceName := strings.TrimSpace(partition.Device)
		if deviceName == "" {
			deviceName = mountPoint
		}
		metadata := collectDiskHardwareMetadata(deviceName)
		if metadata.TemperatureC == nil {
			metadata.TemperatureC = diskTemperatures[linuxBlockDeviceName(deviceName)]
		}
		disks = append(disks, diskDeviceStats{
			ID:             fmt.Sprintf("%s:%s", deviceName, mountPoint),
			Name:           deviceName,
			MountPoint:     mountPoint,
			FileSystem:     partition.Fstype,
			Model:          metadata.Model,
			Vendor:         metadata.Vendor,
			SourceKey:      deviceName,
			PhysicalDevice: linuxBlockDeviceName(deviceName),
			TemperatureC:   metadata.TemperatureC,
			InterfaceType:  metadata.InterfaceType,
			TotalBytes:     usage.Total,
			UsedBytes:      usage.Used,
		})
		totalBytes += usage.Total
		usedBytes += usage.Used
	}

	sort.Slice(disks, func(i, j int) bool {
		return disks[i].MountPoint < disks[j].MountPoint
	})

	return disks, storageUsage{
		TotalBytes: totalBytes,
		UsedBytes:  usedBytes,
	}, diskTemperatures, nil
}

type windowsDiskPartitionRow struct {
	Device     string `json:"device"`
	MountPoint string `json:"mountPoint"`
	FileSystem string `json:"filesystem"`
}

func collectDiskPartitions() ([]disk.PartitionStat, error) {
	partitions, firstErr := disk.Partitions(false)
	if firstErr == nil && hasUsableDiskPartitions(partitions) {
		return partitions, nil
	}

	if fallback, fallbackErr := disk.Partitions(true); fallbackErr == nil && hasUsableDiskPartitions(fallback) {
		return fallback, nil
	}

	if runtime.GOOS != "windows" {
		if firstErr != nil {
			return nil, firstErr
		}
		return partitions, nil
	}

	rows, powershellErr := collectWindowsDiskPartitionRows()
	if powershellErr == nil && len(rows) > 0 {
		result := make([]disk.PartitionStat, 0, len(rows))
		for _, row := range rows {
			device := strings.TrimSpace(row.Device)
			mountPoint := strings.TrimSpace(row.MountPoint)
			if device == "" || mountPoint == "" {
				continue
			}
			result = append(result, disk.PartitionStat{
				Device:     device,
				Mountpoint: mountPoint,
				Fstype:     strings.TrimSpace(row.FileSystem),
			})
		}
		if len(result) > 0 {
			return result, nil
		}
	}

	if firstErr != nil {
		return nil, firstErr
	}
	if powershellErr != nil {
		return nil, powershellErr
	}
	return partitions, nil
}

func hasUsableDiskPartitions(partitions []disk.PartitionStat) bool {
	for _, partition := range partitions {
		if strings.TrimSpace(partition.Mountpoint) != "" {
			return true
		}
	}
	return false
}

func collectWindowsDiskPartitionRows() ([]windowsDiskPartitionRow, error) {
	if runtime.GOOS != "windows" {
		return []windowsDiskPartitionRow{}, nil
	}
	if rows, ok := nativeWindowsDiskPartitionRows(); ok {
		return rows, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), hardwareSensorsTimeout)
	defer cancel()
	commandText := `$ErrorActionPreference='Stop'; $rows=@(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object { $device=[string]$_.DeviceID; [pscustomobject]@{ device=$device; mountPoint=($device + '\'); filesystem=[string]$_.FileSystem } }); @($rows) | ConvertTo-Json -Depth 3 -Compress`
	output, err := probeRunner(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", commandText)
	if err != nil {
		return nil, err
	}
	trimmed := bytes.TrimSpace(output)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return []windowsDiskPartitionRow{}, nil
	}
	var rows []windowsDiskPartitionRow
	if err := json.Unmarshal(trimmed, &rows); err == nil {
		return rows, nil
	}
	var single windowsDiskPartitionRow
	if err := json.Unmarshal(trimmed, &single); err != nil {
		return nil, err
	}
	return []windowsDiskPartitionRow{single}, nil
}

func diskUsageWithTimeout(path string, timeout time.Duration) (*disk.UsageStat, error) {
	type usageResult struct {
		usage *disk.UsageStat
		err   error
	}

	resultCh := make(chan usageResult, 1)
	go func() {
		usage, err := disk.Usage(path)
		resultCh <- usageResult{
			usage: usage,
			err:   err,
		}
	}()

	select {
	case result := <-resultCh:
		return result.usage, result.err
	case <-time.After(timeout):
		return nil, fmt.Errorf("%w for %s after %s", errDiskUsageTimeout, path, timeout)
	}
}

func collectNetworkInterfaces() ([]networkInterfaceStats, error) {
	interfacesCtx, interfacesCancel := context.WithTimeout(context.Background(), networkInterfacesTimeout)
	defer interfacesCancel()
	interfaces, err := gnet.InterfacesWithContext(interfacesCtx)
	if err != nil {
		return nil, newCollectorIssueError(logCategoryNetworkSlow, err)
	}

	countersCtx, countersCancel := context.WithTimeout(context.Background(), networkInterfacesTimeout)
	defer countersCancel()
	counterRows, err := gnet.IOCountersWithContext(countersCtx, true)
	if err != nil {
		return nil, newCollectorIssueError(logCategoryNetworkSlow, err)
	}
	counters := make(map[string]gnet.IOCountersStat, len(counterRows))
	for _, row := range counterRows {
		counters[row.Name] = row
	}

	results := make([]networkInterfaceStats, 0, len(interfaces))
	for _, iface := range interfaces {
		if shouldSkipInterface(iface) {
			continue
		}

		ipv4 := make([]string, 0, len(iface.Addrs))
		ipv6 := make([]string, 0, len(iface.Addrs))
		for _, addr := range iface.Addrs {
			if addr.Addr == "" {
				continue
			}
			ip := strings.Split(addr.Addr, "/")[0]
			if strings.Contains(ip, ":") {
				ipv6 = append(ipv6, ip)
			} else {
				ipv4 = append(ipv4, ip)
			}
		}
		counter := counters[iface.Name]
		if len(ipv4) == 0 && len(ipv6) == 0 && counter.BytesRecv == 0 && counter.BytesSent == 0 && !hasInterfaceFlag(iface.Flags, "up") {
			continue
		}

		metadata := collectNetworkHardwareMetadata(iface.Name)
		results = append(results, networkInterfaceStats{
			ID:                    fmt.Sprintf("nic-%s", sanitizeKey(iface.Name)),
			Name:                  iface.Name,
			MacAddress:            iface.HardwareAddr,
			IPv4:                  ipv4,
			IPv6:                  ipv6,
			TotalRxBytes:          counter.BytesRecv,
			TotalTxBytes:          counter.BytesSent,
			LinkSpeedMbps:         metadata.LinkSpeedMbps,
			ConnectionType:        metadata.ConnectionType,
			SignalStrengthPercent: metadata.SignalStrengthPercent,
		})
	}

	sort.Slice(results, func(i, j int) bool {
		return results[i].Name < results[j].Name
	})

	return results, nil
}

func hasInterfaceFlag(flags []string, expected string) bool {
	for _, flag := range flags {
		if strings.EqualFold(flag, expected) {
			return true
		}
	}
	return false
}

func collectNetworkHardwareMetadata(name string) networkHardwareMetadata {
	if runtime.GOOS != "linux" {
		return networkHardwareMetadata{}
	}

	metadata := networkHardwareMetadata{
		ConnectionType: linuxNetworkConnectionType(name),
	}
	if rawSpeed := readTrimmedFile(filepath.Join("/sys/class/net", name, "speed")); rawSpeed != "" {
		if speed, err := strconv.ParseFloat(rawSpeed, 64); err == nil && speed > 0 {
			metadata.LinkSpeedMbps = &speed
		}
	}
	metadata.SignalStrengthPercent = readLinuxWifiSignal(name)
	return metadata
}

func linuxNetworkConnectionType(name string) string {
	if name == "lo" {
		return "Loopback"
	}
	basePath := filepath.Join("/sys/class/net", name)
	if _, err := os.Stat(filepath.Join(basePath, "wireless")); err == nil {
		return "Wi-Fi"
	}
	link, _ := filepath.EvalSymlinks(basePath)
	lower := strings.ToLower(link)
	switch {
	case strings.Contains(lower, "/bridge/") || strings.HasPrefix(strings.ToLower(name), "br-") || name == "docker0":
		return "Bridge"
	case strings.HasPrefix(strings.ToLower(name), "veth"):
		return "Virtual"
	case strings.Contains(lower, "/virtual/"):
		return "Virtual"
	}
	if rawType := readTrimmedFile(filepath.Join(basePath, "type")); rawType == "1" {
		return "Ethernet"
	}
	return ""
}

func readLinuxWifiSignal(name string) *float64 {
	if runtime.GOOS != "linux" {
		return nil
	}
	contents, err := os.ReadFile("/proc/net/wireless")
	if err != nil {
		return nil
	}
	for _, line := range strings.Split(string(contents), "\n") {
		parts := strings.SplitN(line, ":", 2)
		if len(parts) != 2 || strings.TrimSpace(parts[0]) != name {
			continue
		}
		fields := strings.Fields(parts[1])
		if len(fields) == 0 {
			return nil
		}
		quality, err := strconv.ParseFloat(strings.TrimSuffix(fields[0], "."), 64)
		if err != nil || quality < 0 {
			return nil
		}
		if quality <= 70 {
			quality = quality / 70 * 100
		}
		quality = math.Min(100, math.Max(0, quality))
		return &quality
	}
	return nil
}

func snapshotIO(diskCounters map[string]disk.IOCountersStat, netCounters []gnet.IOCountersStat, now time.Time) *ioSnapshot {
	var readBytes uint64
	var writeBytes uint64
	diskByKey := map[string]rateSnapshot{}
	for key, counter := range diskCounters {
		readBytes += counter.ReadBytes
		writeBytes += counter.WriteBytes
		diskByKey[key] = rateSnapshot{
			read:       counter.ReadBytes,
			write:      counter.WriteBytes,
			readTime:   counter.ReadTime,
			writeTime:  counter.WriteTime,
			ioTime:     counter.IoTime,
			readCount:  counter.ReadCount,
			writeCount: counter.WriteCount,
		}
	}

	var rxBytes uint64
	var txBytes uint64
	netByKey := map[string]netSnapshot{}
	for _, counter := range netCounters {
		if runtime.GOOS != "darwin" || darwinAggregateInterface(counter.Name) {
			rxBytes += counter.BytesRecv
			txBytes += counter.BytesSent
		}
		netByKey[counter.Name] = netSnapshot{rx: counter.BytesRecv, tx: counter.BytesSent}
	}

	return &ioSnapshot{
		read:      readBytes,
		write:     writeBytes,
		rx:        rxBytes,
		tx:        txBytes,
		diskByKey: diskByKey,
		netByKey:  netByKey,
		at:        now,
	}
}

func lookupDiskRate(instances map[string]rateStats, names ...string) (rateStats, bool) {
	if len(instances) == 0 {
		return rateStats{}, false
	}
	seen := map[string]struct{}{}
	for _, name := range names {
		for _, candidate := range diskRateCandidates(name) {
			if candidate == "" {
				continue
			}
			if _, exists := seen[candidate]; exists {
				continue
			}
			seen[candidate] = struct{}{}
			if value, ok := instances[candidate]; ok {
				return value, true
			}
		}
	}
	return rateStats{}, false
}

func lookupDiskSensorMetadata(instances map[string]diskSensorMetadata, names ...string) (diskSensorMetadata, bool) {
	if len(instances) == 0 {
		return diskSensorMetadata{}, false
	}
	candidates := []string{}
	for _, name := range names {
		trimmed := strings.TrimSpace(name)
		if trimmed == "" {
			continue
		}
		candidates = append(candidates, sanitizeKey(trimmed))
		if strings.HasPrefix(trimmed, "/dev/") {
			candidates = append(candidates, sanitizeKey(strings.TrimPrefix(trimmed, "/dev/")))
			candidates = append(candidates, sanitizeKey(linuxBlockDeviceName(trimmed)))
		}
	}
	candidates = uniqueStrings(candidates)
	for _, candidate := range candidates {
		if value, ok := instances[candidate]; ok {
			return value, true
		}
	}
	// LHM uses the physical product name while Windows can expose a longer
	// FriendlyName. A one-way containment match handles that safely when only
	// one storage sensor matches the disk identity.
	for key, value := range instances {
		for _, candidate := range candidates {
			if candidate != "" && (strings.Contains(key, candidate) || strings.Contains(candidate, key)) {
				return value, true
			}
		}
	}
	return diskSensorMetadata{}, false
}

func diskRateCandidates(name string) []string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return nil
	}
	base := filepath.Base(strings.TrimSuffix(trimmed, string(filepath.Separator)))
	candidates := []string{trimmed, base}
	if strings.HasPrefix(trimmed, "/dev/") {
		candidates = append(candidates, strings.TrimPrefix(trimmed, "/dev/"))
	}
	// Canonical device aliases are portable (also used by fixture/replay data).
	if darwinDiskIdentifier.MatchString(base) {
		candidates = append(candidates, regexpDarwinWholeDisk.FindString(base))
	} else {
		candidates = append(candidates, linuxBlockDeviceName(trimmed))
	}
	if strings.HasSuffix(trimmed, ":") {
		candidates = append(candidates, strings.TrimSuffix(trimmed, ":"))
	}
	return uniqueStrings(candidates)
}

func computeRates(previous, current *ioSnapshot, fallbackSeconds int) (rateStats, networkTrafficStats) {
	if previous == nil {
		return rateStats{}, networkTrafficStats{
			TotalRxBytes: current.rx,
			TotalTxBytes: current.tx,
		}
	}

	seconds := current.at.Sub(previous.at).Seconds()
	if seconds <= 0 {
		seconds = float64(max(1, fallbackSeconds))
	}

	diskInstances := map[string]rateStats{}
	for key, currentDisk := range current.diskByKey {
		prevDisk, ok := previous.diskByKey[key]
		if !ok {
			continue
		}
		readDelta := max64(0, int64(currentDisk.read)-int64(prevDisk.read))
		writeDelta := max64(0, int64(currentDisk.write)-int64(prevDisk.write))
		ioTimeDelta := max64(0, int64(currentDisk.ioTime)-int64(prevDisk.ioTime))
		operationDelta := max64(0, int64(currentDisk.readCount)-int64(prevDisk.readCount)) + max64(0, int64(currentDisk.writeCount)-int64(prevDisk.writeCount))
		activePercent := float64(ioTimeDelta) / (seconds * 10)
		if activePercent > 100 {
			activePercent = 100
		}
		averageResponseMs := 0.0
		if operationDelta > 0 {
			serviceTimeMs := max64(0, int64(currentDisk.readTime)-int64(prevDisk.readTime)) + max64(0, int64(currentDisk.writeTime)-int64(prevDisk.writeTime))
			averageResponseMs = float64(serviceTimeMs) / float64(operationDelta)
		}
		diskInstances[key] = rateStats{
			ReadBytesPerSec:   round(float64(readDelta) / seconds),
			WriteBytesPerSec:  round(float64(writeDelta) / seconds),
			ActivePercent:     round(activePercent),
			AverageResponseMs: round(averageResponseMs),
		}
	}

	networkInstances := map[string]networkTrafficStats{}
	for key, currentNetwork := range current.netByKey {
		previousNetwork, ok := previous.netByKey[key]
		if !ok {
			continue
		}
		networkInstances[key] = networkTrafficStats{
			RxBytesPerSec: round(float64(max64(0, int64(currentNetwork.rx)-int64(previousNetwork.rx))) / seconds),
			TxBytesPerSec: round(float64(max64(0, int64(currentNetwork.tx)-int64(previousNetwork.tx))) / seconds),
			TotalRxBytes:  currentNetwork.rx,
			TotalTxBytes:  currentNetwork.tx,
		}
	}

	return rateStats{
			ReadBytesPerSec:  round(float64(max64(0, int64(current.read)-int64(previous.read))) / seconds),
			WriteBytesPerSec: round(float64(max64(0, int64(current.write)-int64(previous.write))) / seconds),
			Instances:        diskInstances,
		}, networkTrafficStats{
			RxBytesPerSec: round(float64(max64(0, int64(current.rx)-int64(previous.rx))) / seconds),
			TxBytesPerSec: round(float64(max64(0, int64(current.tx)-int64(previous.tx))) / seconds),
			TotalRxBytes:  current.rx,
			TotalTxBytes:  current.tx,
			Instances:     networkInstances,
		}
}

func applyRuntimeConfig(payload *metricsPayload, cfg agentRuntimeConfig) {
	enabledMetricSet := makeEnabledMetricSet(cfg.EnabledMetrics)
	enabledBlocks := makeEnabledBlockSet(cfg.ProbeSelections)
	if !enabledMetricSet["temperatureSources"] {
		payload.TemperatureSensors = []temperatureSensorReading{}
	}

	if !enabledBlocks["cpu"] {
		payload.CPUUsagePercent = 0
		payload.CPUFrequencyMHz = nil
		payload.CPUTemperatureC = nil
		payload.CPUPackages = []cpuPackageStats{}
	} else {
		payload.CPUPackages = filterCPUPackages(payload.CPUPackages, cfg)
		cpuUsageEnabled := false
		cpuFrequencyEnabled := false
		cpuTemperatureEnabled := false
		for index := range payload.CPUPackages {
			instanceEnabled, hasOverride := resolveInstanceMetricSet(cfg, payload.CPUPackages[index].ID)
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "cpuTopology") {
				payload.CPUPackages[index].CoreCount = 0
				payload.CPUPackages[index].LogicalCount = 0
				payload.CPUPackages[index].L3CacheBytes = 0
				payload.CPUPackages[index].L2CacheBytes = 0
				payload.CPUPackages[index].Clusters = nil
			}
			if metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "cpuUsage") {
				cpuUsageEnabled = true
			} else {
				payload.CPUPackages[index].UsagePercent = nil
			}
			if metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "cpuFrequency") {
				cpuFrequencyEnabled = true
			} else {
				payload.CPUPackages[index].FrequencyMHz = nil
				for cluster := range payload.CPUPackages[index].Clusters {
					payload.CPUPackages[index].Clusters[cluster].FrequencyMHz = nil
				}
			}
			if metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "cpuTemperature") {
				cpuTemperatureEnabled = true
			} else {
				payload.CPUPackages[index].TemperatureC = nil
			}
		}
		if !enabledMetricSet["cpuUsage"] {
			payload.CPUUsagePercent = 0
		} else if !cpuUsageEnabled {
			payload.CPUUsagePercent = 0
		}
		if !enabledMetricSet["cpuFrequency"] {
			payload.CPUFrequencyMHz = nil
		} else if !cpuFrequencyEnabled {
			payload.CPUFrequencyMHz = nil
		}
		if !enabledMetricSet["cpuTemperature"] {
			payload.CPUTemperatureC = nil
		} else if !cpuTemperatureEnabled {
			payload.CPUTemperatureC = nil
		}
	}
	if !enabledMetricSet["systemOverview"] {
		payload.System = systemStats{}
	}

	if !enabledBlocks["memory"] {
		payload.Memory = memoryStats{}
	} else if !enabledMetricSet["memoryUsage"] && !enabledMetricSet["swapUsage"] &&
		!enabledMetricSet["memoryAvailable"] && !enabledMetricSet["memoryCached"] &&
		!enabledMetricSet["memoryCommitted"] && !enabledMetricSet["memoryHardware"] {
		payload.Memory = memoryStats{}
	} else {
		if !enabledMetricSet["memoryUsage"] {
			payload.Memory.TotalBytes = 0
			payload.Memory.UsedBytes = 0
			payload.Memory.CompressedBytes = 0
			payload.Memory.PressureLevel = ""
		}
		if !enabledMetricSet["swapUsage"] {
			payload.Memory.SwapTotalBytes = 0
			payload.Memory.SwapUsedBytes = 0
		}
		if !enabledMetricSet["memoryAvailable"] {
			payload.Memory.AvailableBytes = 0
		}
		if !enabledMetricSet["memoryCached"] {
			payload.Memory.CachedBytes = 0
		}
		if !enabledMetricSet["memoryCommitted"] {
			payload.Memory.CommittedBytes = 0
			payload.Memory.CommitLimitBytes = 0
		}
		if !enabledMetricSet["memoryHardware"] {
			payload.Memory.SpeedMHz = nil
			payload.Memory.SlotCount = nil
			payload.Memory.FormFactor = ""
			payload.Memory.MemoryType = ""
		}
	}

	if !enabledMetricSet["storagePools"] {
		payload.StoragePools = []storagePoolStats{}
	}

	if !enabledBlocks["disk"] {
		payload.DiskUsage = storageUsage{}
		payload.Disks = []diskDeviceStats{}
		payload.DiskRate = rateStats{}
	} else {
		payload.Disks = filterDisks(payload.Disks, cfg)
		diskUsageEnabled := false
		diskReadEnabled := false
		diskWriteEnabled := false
		diskActivityEnabled := false
		if payload.DiskRate.Instances == nil {
			payload.DiskRate.Instances = map[string]rateStats{}
		}
		for index := range payload.Disks {
			instanceEnabled, hasOverride := resolveInstanceMetricSet(cfg, payload.Disks[index].ID)
			if metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "diskUsage") {
				diskUsageEnabled = true
			} else {
				payload.Disks[index].TotalBytes = 0
				payload.Disks[index].UsedBytes = 0
			}

			rate, _ := lookupDiskRate(
				payload.DiskRate.Instances,
				payload.Disks[index].ID,
				payload.Disks[index].SourceKey,
				payload.Disks[index].Name,
				payload.Disks[index].MountPoint,
			)

			if metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "diskRead") {
				diskReadEnabled = true
			} else {
				rate.ReadBytesPerSec = 0
			}
			if metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "diskWrite") {
				diskWriteEnabled = true
			} else {
				rate.WriteBytesPerSec = 0
			}
			if metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "diskActivity") {
				diskActivityEnabled = true
			} else {
				rate.ActivePercent = 0
				rate.AverageResponseMs = 0
			}
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "diskMetadata") {
				payload.Disks[index].MountPoint = ""
				payload.Disks[index].FileSystem = ""
				payload.Disks[index].Model = ""
				payload.Disks[index].Vendor = ""
				payload.Disks[index].SourceKey = ""
				payload.Disks[index].InterfaceType = ""
			}
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "diskHealth") {
				payload.Disks[index].TemperatureC = nil
				payload.Disks[index].HealthStatus = ""
				payload.Disks[index].HealthReason = ""
				payload.Disks[index].HealthPercent = nil
				payload.Disks[index].SmartAttributes = nil
			}
			payload.DiskRate.Instances[payload.Disks[index].ID] = rate
			if payload.Disks[index].SourceKey != "" {
				payload.DiskRate.Instances[payload.Disks[index].SourceKey] = rate
			}
		}
		if !enabledMetricSet["diskUsage"] {
			payload.DiskUsage = storageUsage{}
		} else if !diskUsageEnabled {
			payload.DiskUsage = storageUsage{}
		}
		if !enabledMetricSet["diskRead"] && !enabledMetricSet["diskWrite"] && !enabledMetricSet["diskActivity"] {
			payload.DiskRate = rateStats{}
		} else {
			if !enabledMetricSet["diskRead"] {
				payload.DiskRate.ReadBytesPerSec = 0
				for key, rate := range payload.DiskRate.Instances {
					rate.ReadBytesPerSec = 0
					payload.DiskRate.Instances[key] = rate
				}
			} else if !diskReadEnabled {
				payload.DiskRate.ReadBytesPerSec = 0
			}
			if !enabledMetricSet["diskWrite"] {
				payload.DiskRate.WriteBytesPerSec = 0
				for key, rate := range payload.DiskRate.Instances {
					rate.WriteBytesPerSec = 0
					payload.DiskRate.Instances[key] = rate
				}
			} else if !diskWriteEnabled {
				payload.DiskRate.WriteBytesPerSec = 0
			}
			if !enabledMetricSet["diskActivity"] {
				payload.DiskRate.ActivePercent = 0
				payload.DiskRate.AverageResponseMs = 0
				for key, rate := range payload.DiskRate.Instances {
					rate.ActivePercent = 0
					rate.AverageResponseMs = 0
					payload.DiskRate.Instances[key] = rate
				}
			} else if !diskActivityEnabled {
				payload.DiskRate.ActivePercent = 0
				payload.DiskRate.AverageResponseMs = 0
			}
		}
	}

	if !enabledBlocks["network"] {
		payload.NetworkRate = networkTrafficStats{}
		payload.NetworkIfaces = []networkInterfaceStats{}
	} else {
		payload.NetworkIfaces = filterNetworkInterfaces(payload.NetworkIfaces, cfg)
		networkRxEnabled := false
		networkTxEnabled := false
		networkTrafficEnabled := false
		for index := range payload.NetworkIfaces {
			instanceEnabled, hasOverride := resolveInstanceMetricSet(cfg, payload.NetworkIfaces[index].ID)
			if metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "networkRxRate") {
				networkRxEnabled = true
			} else {
				payload.NetworkIfaces[index].RxBytesPerSec = 0
			}
			if metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "networkTxRate") {
				networkTxEnabled = true
			} else {
				payload.NetworkIfaces[index].TxBytesPerSec = 0
			}
			if metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "networkTraffic") {
				networkTrafficEnabled = true
			} else {
				payload.NetworkIfaces[index].TotalRxBytes = 0
				payload.NetworkIfaces[index].TotalTxBytes = 0
			}
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "networkIdentity") {
				payload.NetworkIfaces[index].MacAddress = ""
				payload.NetworkIfaces[index].IPv4 = nil
				payload.NetworkIfaces[index].IPv6 = nil
				payload.NetworkIfaces[index].LinkSpeedMbps = nil
				payload.NetworkIfaces[index].ConnectionType = ""
				payload.NetworkIfaces[index].SignalStrengthPercent = nil
				payload.NetworkIfaces[index].RSSIdBm = nil
				payload.NetworkIfaces[index].NoiseDbm = nil
			}
		}
		if !enabledMetricSet["networkRxRate"] {
			payload.NetworkRate.RxBytesPerSec = 0
		} else if !networkRxEnabled {
			payload.NetworkRate.RxBytesPerSec = 0
		}
		if !enabledMetricSet["networkTxRate"] {
			payload.NetworkRate.TxBytesPerSec = 0
		} else if !networkTxEnabled {
			payload.NetworkRate.TxBytesPerSec = 0
		}
		if !enabledMetricSet["networkTraffic"] {
			payload.NetworkRate.TotalRxBytes = 0
			payload.NetworkRate.TotalTxBytes = 0
		} else if !networkTrafficEnabled {
			payload.NetworkRate.TotalRxBytes = 0
			payload.NetworkRate.TotalTxBytes = 0
		}
	}

	if !enabledBlocks["gpu"] {
		payload.GPUs = []gpuDeviceStats{}
	} else {
		payload.GPUs = filterGPUs(payload.GPUs, cfg)
		for index := range payload.GPUs {
			instanceEnabled, hasOverride := resolveInstanceMetricSet(cfg, payload.GPUs[index].ID)
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "gpuUsage") {
				payload.GPUs[index].UtilizationPercent = 0
			}
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "gpuEncode") {
				payload.GPUs[index].EncodeUtilizationPercent = nil
			}
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "gpuDecode") {
				payload.GPUs[index].DecodeUtilizationPercent = nil
			}
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "gpuFrequency") {
				payload.GPUs[index].FrequencyMHz = nil
			}
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "gpuMemory") {
				payload.GPUs[index].MemoryUsedBytes = 0
				payload.GPUs[index].MemoryTotalBytes = 0
			}
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "gpuTemperature") {
				payload.GPUs[index].TemperatureC = nil
			}
			if !metricEnabled(enabledMetricSet, instanceEnabled, hasOverride, "gpuDriverInfo") {
				payload.GPUs[index].DriverVersion = ""
			}
		}
	}

	if !enabledBlocks["fan"] {
		payload.Fans = []fanSensorStats{}
	} else {
		payload.Fans = filterFans(payload.Fans, cfg)
		for index := range payload.Fans {
			if !enabledMetricSet["fanRpm"] {
				payload.Fans[index].RPM = 0
				payload.Fans[index].RPMStatus = "disabled"
			}
			if !enabledMetricSet["fanControl"] {
				payload.Fans[index].ControlMode = ""
			}
			if !enabledMetricSet["fanTargetTemperature"] {
				payload.Fans[index].TargetTemperatureC = nil
			}
			if !enabledMetricSet["fanPwm"] {
				payload.Fans[index].MinPWMPercent = nil
				payload.Fans[index].MaxPWMPercent = nil
			}
			if !enabledMetricSet["fanChannelState"] {
				payload.Fans[index].ChannelState = ""
			}
			if !enabledMetricSet["fanNote"] {
				payload.Fans[index].Note = ""
			}
		}
	}
}

func filterCPUPackages(items []cpuPackageStats, cfg agentRuntimeConfig) []cpuPackageStats {
	allowed, configured := cfg.EnabledDeviceIDs["cpu"]
	if !configured {
		return items
	}
	allowedSet := makeStringSet(allowed)
	filtered := make([]cpuPackageStats, 0, len(items))
	for _, item := range items {
		if allowedSet[item.ID] {
			filtered = append(filtered, item)
		}
	}
	return filtered
}

func filterDisks(items []diskDeviceStats, cfg agentRuntimeConfig) []diskDeviceStats {
	allowed, configured := cfg.EnabledDeviceIDs["disk"]
	if !configured {
		return items
	}
	allowedSet := makeStringSet(allowed)
	filtered := make([]diskDeviceStats, 0, len(items))
	for _, item := range items {
		if allowedSet[item.ID] {
			filtered = append(filtered, item)
		}
	}
	return filtered
}

func filterNetworkInterfaces(items []networkInterfaceStats, cfg agentRuntimeConfig) []networkInterfaceStats {
	allowed, configured := cfg.EnabledDeviceIDs["network"]
	if !configured {
		return items
	}
	allowedSet := makeStringSet(allowed)
	filtered := make([]networkInterfaceStats, 0, len(items))
	for _, item := range items {
		if allowedSet[item.ID] {
			filtered = append(filtered, item)
		}
	}
	return filtered
}

func filterGPUs(items []gpuDeviceStats, cfg agentRuntimeConfig) []gpuDeviceStats {
	allowed, configured := cfg.EnabledDeviceIDs["gpu"]
	if !configured {
		return items
	}
	allowedSet := makeStringSet(allowed)
	filtered := make([]gpuDeviceStats, 0, len(items))
	for _, item := range items {
		if allowedSet[item.ID] {
			filtered = append(filtered, item)
		}
	}
	return filtered
}

func filterFans(items []fanSensorStats, cfg agentRuntimeConfig) []fanSensorStats {
	allowed, configured := cfg.EnabledDeviceIDs["fan"]
	if !configured {
		return items
	}
	allowedSet := makeStringSet(allowed)
	filtered := make([]fanSensorStats, 0, len(items))
	for _, item := range items {
		if allowedSet[item.ID] {
			filtered = append(filtered, item)
		}
	}
	return filtered
}

func metricEnabled(global, instance map[string]bool, hasOverride bool, key string) bool {
	if !global[key] {
		return false
	}
	if !hasOverride {
		return true
	}
	return instance[key]
}

func resolveInstanceMetricSet(cfg agentRuntimeConfig, instanceID string) (map[string]bool, bool) {
	metrics, ok := cfg.InstanceMetricConfig[instanceID]
	if !ok {
		return nil, false
	}
	return makeStringSet(metrics), true
}

func makeEnabledMetricSet(metrics []string) map[string]bool {
	result := map[string]bool{}
	for _, key := range metrics {
		trimmed := strings.TrimSpace(key)
		if isKnownMetricKey(trimmed) {
			result[trimmed] = true
		}
	}
	return result
}

func normalizeMetricKeys(metrics []string) []string {
	result := make([]string, 0, len(metrics))
	seen := map[string]bool{}
	for _, metric := range metrics {
		key := strings.TrimSpace(metric)
		if key == "" || !isKnownMetricKey(key) || seen[key] {
			continue
		}
		seen[key] = true
		result = append(result, key)
	}
	// Existing configs predate the generic temperature-source metric. Preserve
	// their opt-in metric list while enabling the newly added temperature
	// channels; an explicitly empty list still means "disable everything".
	if len(result) > 0 && !seen["temperatureSources"] {
		result = append(result, "temperatureSources")
	}
	return result
}

func isKnownMetricKey(key string) bool {
	for _, known := range allMetricKeys {
		if known == key {
			return true
		}
	}
	return false
}

func makeEnabledBlockSet(selections []agentProbeSelection) map[string]bool {
	result := map[string]bool{
		"cpu":     true,
		"memory":  true,
		"disk":    true,
		"network": true,
		"gpu":     false,
		"fan":     false,
	}
	for _, selection := range selections {
		target := strings.TrimSpace(selection.Target)
		if target == "" {
			continue
		}
		result[target] = selection.Enabled && !strings.EqualFold(selection.Provider, "disabled")
	}
	return result
}

// collectionPlan mirrors the conditions applyRuntimeConfig uses to zero whole
// metric groups, so an expensive collector can be skipped when the
// configuration would discard its output anyway. It is conservative: any
// per-instance override keeps the collection path enabled, because an instance
// entry can re-enable a metric the global list disables.
type collectionPlan struct {
	systemStats  bool
	linuxCPUFast bool
	gpu          bool
	diskSensors  bool
	storagePools bool
}

func resolveCollectionPlan(cfg agentRuntimeConfig) collectionPlan {
	blocks := makeEnabledBlockSet(cfg.ProbeSelections)
	metrics := makeEnabledMetricSet(cfg.EnabledMetrics)
	hasInstanceOverrides := len(cfg.InstanceMetricConfig) > 0
	return collectionPlan{
		systemStats:  metrics["systemOverview"],
		linuxCPUFast: blocks["cpu"] && (metrics["cpuFrequency"] || metrics["cpuTemperature"] || hasInstanceOverrides),
		gpu:          blocks["gpu"],
		diskSensors:  blocks["disk"] && (metrics["diskHealth"] || metrics["temperatureSources"] || hasInstanceOverrides),
		storagePools: metrics["storagePools"],
	}
}

func makeStringSet(items []string) map[string]bool {
	result := map[string]bool{}
	for _, item := range items {
		trimmed := strings.TrimSpace(item)
		if trimmed != "" {
			result[trimmed] = true
		}
	}
	return result
}

func postMetrics(client *http.Client, serverURL, secret string, payload metricsPayload) error {
	return postMetricsContext(context.Background(), client, serverURL, secret, payload)
}

func postMetricsContext(ctx context.Context, client *http.Client, serverURL, secret string, payload metricsPayload) error {
	return postMetricsWithSession(ctx, client, nil, serverURL, secret, payload)
}

type httpStatusError struct {
	StatusCode int
	Status     string
}

func (e *httpStatusError) Error() string {
	return fmt.Sprintf("unexpected status %s", e.Status)
}

func isPermanentPayloadError(err error) bool {
	var statusErr *httpStatusError
	if errors.As(err, &statusErr) {
		return statusErr.StatusCode == http.StatusBadRequest ||
			statusErr.StatusCode == http.StatusRequestEntityTooLarge ||
			statusErr.StatusCode == http.StatusUnprocessableEntity
	}
	return false
}

func validateServerTransport(raw string) error {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Hostname() == "" {
		return fmt.Errorf("invalid_server_url")
	}
	if parsed.User != nil {
		return fmt.Errorf("server_url_userinfo_not_allowed")
	}
	if strings.EqualFold(parsed.Scheme, "https") {
		return nil
	}
	if strings.EqualFold(parsed.Scheme, "http") {
		if !isPrivateNetworkHost(parsed.Hostname()) {
			log.Printf("[WARN] Hub server URL uses unencrypted HTTP on a public or non-private host: %s", raw)
		}
		return nil
	}
	return fmt.Errorf("server_url_requires_http_or_https")
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	parsed := net.ParseIP(host)
	return parsed != nil && parsed.IsLoopback()
}

func isPrivateNetworkHost(host string) bool {
	if isLoopbackHost(host) {
		return true
	}
	parsed := net.ParseIP(host)
	if parsed == nil {
		return false
	}
	if parsed.IsPrivate() || parsed.IsLinkLocalUnicast() {
		return true
	}
	return false
}

func shouldSkipMount(mountPoint, deviceName, fileSystem string) bool {
	if runtime.GOOS == "windows" {
		return false
	}
	if mountPoint == "[SWAP]" || mountPoint == "" {
		return true
	}
	if strings.HasPrefix(mountPoint, "/snap") || strings.HasPrefix(mountPoint, "/boot/efi") {
		return true
	}
	if strings.HasPrefix(deviceName, "/dev/loop") {
		return true
	}
	return strings.EqualFold(fileSystem, "squashfs")
}

func shouldSkipInterface(iface gnet.InterfaceStat) bool {
	name := strings.ToLower(iface.Name)
	if strings.Contains(name, "loopback") || name == "lo" || strings.Contains(name, "isatap") || strings.Contains(name, "teredo") {
		return true
	}
	for _, flag := range iface.Flags {
		if strings.EqualFold(flag, "loopback") {
			return true
		}
	}
	return false
}

func averagePointer(values []float64) *float64 {
	filtered := make([]float64, 0, len(values))
	for _, value := range values {
		if value > 0 && !math.IsNaN(value) && !math.IsInf(value, 0) {
			filtered = append(filtered, value)
		}
	}
	if len(filtered) == 0 {
		return nil
	}
	avg := 0.0
	for _, value := range filtered {
		avg += value
	}
	result := round(avg / float64(len(filtered)))
	return &result
}

func ensureCPUPackages(value []cpuPackageStats) []cpuPackageStats {
	if value == nil {
		return []cpuPackageStats{}
	}
	return value
}

func ensureGPUs(value []gpuDeviceStats) []gpuDeviceStats {
	if value == nil {
		return []gpuDeviceStats{}
	}
	return value
}

func ensureFans(value []fanSensorStats) []fanSensorStats {
	if value == nil {
		return []fanSensorStats{}
	}
	return value
}

func uniqueStrings(items []string) []string {
	seen := map[string]struct{}{}
	result := make([]string, 0, len(items))
	for _, item := range items {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" {
			continue
		}
		if _, exists := seen[trimmed]; exists {
			continue
		}
		seen[trimmed] = struct{}{}
		result = append(result, trimmed)
	}
	return result
}

func sanitizeStringMap(input map[string][]string) map[string][]string {
	result := map[string][]string{}
	for key, values := range input {
		result[key] = uniqueStrings(values)
	}
	return result
}

func sanitizeKey(value string) string {
	value = strings.TrimSpace(strings.ToLower(value))
	if value == "" {
		return "0"
	}
	replacer := strings.NewReplacer(" ", "-", "\\", "-", "/", "-", ":", "-", ".", "-", "_", "-")
	return replacer.Replace(value)
}

func env(key, fallback string) string {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	return value
}

func normalizeOS(goos string) string {
	switch goos {
	case "windows":
		return "windows"
	case "linux":
		return "linux"
	case "darwin":
		return "macos"
	default:
		return "unknown"
	}
}

func round(value float64) float64 {
	return math.Round(value*100) / 100
}

func max(left, right int) int {
	if left > right {
		return left
	}
	return right
}

func max64(left, right int64) int64 {
	if left > right {
		return left
	}
	return right
}

func logCategoryf(category, format string, values ...any) {
	category = sanitizeLogCategory(category)
	emitCollectorLogf("[dsc:error][category=%s] %s", category, fmt.Sprintf(format, values...))
}

func sanitizeLogCategory(category string) string {
	category = strings.TrimSpace(strings.ToLower(category))
	if category == "" {
		return "unknown"
	}
	replacer := strings.NewReplacer(" ", "_", "-", "_", "/", "_", "\\", "_", ":", "_")
	return replacer.Replace(category)
}
