package collector

import "testing"

func TestParsePowermetricsAverageFrequencyPrefersTheSystemLine(t *testing.T) {
	// Real Intel Mac output shape (scaphandre #35 / TurboMac #19).
	output := `Machine model: MacBookPro14,2
OS version: 26.0.0
*** Sampled system activity (Fri Dec  1 11:00:00 2026 +0800) (1001.12ms elapsed) ***

CPU 0 Average frequency as fraction of nominal: 99.3% (3481.25 Mhz)
CPU 1 Average frequency as fraction of nominal: 99.9% (3490.00 Mhz)
System Average frequency as fraction of nominal: 99.59% (3485.62 Mhz)
`
	value := ParsePowermetricsAverageFrequencyMHz(output)
	if value == nil || *value != 3485.62 {
		t.Fatalf("frequency=%v", value)
	}
}

func TestParsePowermetricsAverageFrequencyAveragesPercpuLines(t *testing.T) {
	output := "CPU 0 Average frequency as fraction of nominal: 50.0% (2000.00 Mhz)\nCPU 1 Average frequency as fraction of nominal: 70.0% (2400.00 Mhz)\n"
	value := ParsePowermetricsAverageFrequencyMHz(output)
	if value == nil || *value != 2200 {
		t.Fatalf("frequency=%v", value)
	}
}

func TestParsePowermetricsAverageFrequencyRejectsImplausibleOutput(t *testing.T) {
	for _, output := range []string{
		"",
		"powermetrics must be invoked as the superuser",
		"System Average frequency as fraction of nominal: 99.9% (999999.00 Mhz)",
		"System Average frequency as fraction of nominal: 99.9% (0.00 Mhz)",
	} {
		if value := ParsePowermetricsAverageFrequencyMHz(output); value != nil {
			t.Fatalf("accepted %q as %v", output, *value)
		}
	}
}
