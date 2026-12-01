package collector

import (
	"regexp"
	"strconv"
	"strings"
)

// powermetricsFrequencyPattern matches the Intel Mac output line:
// "System Average frequency as fraction of nominal: 99.59% (3485.62 Mhz)".
// The parenthesised value is the live average clock; the percentage alone is
// useless without the rated frequency, which the caller already reports as a
// separate fact.
var powermetricsFrequencyPattern = regexp.MustCompile(`(?i)(system|cpu\s+[0-9]+)\s+average frequency as fraction of nominal:\s*[0-9.]+%\s*\(([0-9.]+)\s*mhz\)`)

// ParsePowermetricsAverageFrequencyMHz extracts the live average CPU frequency
// from `powermetrics --samplers cpu_power` text output. The system-wide line is
// preferred; per-CPU lines are averaged when only they are present. Values
// outside a plausible clock range are rejected instead of clamped.
func ParsePowermetricsAverageFrequencyMHz(output string) *float64 {
	system, cpus := 0.0, []float64{}
	for _, match := range powermetricsFrequencyPattern.FindAllStringSubmatch(output, -1) {
		value, err := strconv.ParseFloat(match[2], 64)
		if err != nil || value < 100 || value > 10000 {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(match[1]), "system") {
			system = value
			continue
		}
		cpus = append(cpus, value)
	}
	if system > 0 {
		return &system
	}
	if len(cpus) == 0 {
		return nil
	}
	total := 0.0
	for _, value := range cpus {
		total += value
	}
	mean := total / float64(len(cpus))
	return &mean
}
