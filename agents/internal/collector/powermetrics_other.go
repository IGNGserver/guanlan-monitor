//go:build !darwin

package collector

// collectDarwinRealtimeCPUFrequency is Darwin-only; other platforms resolve
// their CPU frequency from their own collectors.
func collectDarwinRealtimeCPUFrequency() *float64 {
	return nil
}
