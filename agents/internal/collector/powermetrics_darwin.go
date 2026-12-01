//go:build darwin

package collector

import (
	"context"
	"os"
	"os/exec"
	"sync"
	"time"
)

const (
	powermetricsFrequencyTimeout  = 5 * time.Second
	powermetricsFrequencyInterval = 10 * time.Minute
	powermetricsFrequencyFailure  = 30 * time.Minute
)

// powermetricsFrequencyLimiter rate-limits the privileged sampler. powermetrics
// takes about a second, so it must not run on every slow cycle, and a Mac that
// refuses the sampler (a virtual machine, a hardened host) must not be retried
// forever.
type powermetricsFrequencyLimiter struct {
	sync.Mutex
	lastAttempt   time.Time
	disabledUntil time.Time
	failures      int
}

var powermetricsFrequencyState powermetricsFrequencyLimiter

func (limiter *powermetricsFrequencyLimiter) recordFailure(now time.Time) {
	limiter.failures++
	if limiter.failures >= 3 {
		limiter.disabledUntil = now.Add(powermetricsFrequencyFailure)
		limiter.failures = 0
	}
}

// collectDarwinRealtimeCPUFrequency samples the live average CPU frequency.
// macOS publishes Intel clocks only through this root-only sampler, so the
// function is called only after every unprivileged source came back empty and
// only when the agent already runs as root. Every failure is silent: the metric
// stays unavailable instead of carrying a fabricated number.
func collectDarwinRealtimeCPUFrequency() *float64 {
	if os.Geteuid() != 0 {
		return nil
	}
	limiter := &powermetricsFrequencyState
	limiter.Lock()
	defer limiter.Unlock()
	now := time.Now()
	if now.Before(limiter.disabledUntil) {
		return nil
	}
	if !limiter.lastAttempt.IsZero() && now.Sub(limiter.lastAttempt) < powermetricsFrequencyInterval {
		return nil
	}
	limiter.lastAttempt = now
	recordProbeSpawn("powermetrics")
	// Fixed system tool, no shell, no configurable executable under root.
	ctx, cancel := context.WithTimeout(context.Background(), powermetricsFrequencyTimeout)
	defer cancel()
	output, err := exec.CommandContext(ctx, "/usr/bin/powermetrics", "--samplers", "cpu_power", "-n", "1", "-i", "1000").Output()
	if err != nil {
		limiter.recordFailure(now)
		return nil
	}
	value := ParsePowermetricsAverageFrequencyMHz(string(output))
	if value == nil {
		limiter.recordFailure(now)
		return nil
	}
	limiter.failures = 0
	return value
}
