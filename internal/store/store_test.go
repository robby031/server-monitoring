package store

import (
	"context"
	"math"
	"path/filepath"
	"testing"
	"time"
)

func TestStoreAggregatesAndSeries(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "monitoring.db"))
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)

	checks := []Check{
		{Server: "alpha", Host: "a.example", CheckedAt: now.Add(-50 * time.Second), Up: true, LatencyMS: 10},
		{Server: "alpha", Host: "a.example", CheckedAt: now.Add(-40 * time.Second), Up: false, Error: "timeout"},
		{Server: "alpha", Host: "a.example", CheckedAt: now.Add(-5 * time.Second), Up: true, LatencyMS: 20},
		{Server: "beta", Host: "b.example", CheckedAt: now.Add(-3 * time.Second), Up: false, Error: "no reply"},
	}
	for _, c := range checks {
		if err := st.InsertCheck(ctx, c); err != nil {
			t.Fatalf("InsertCheck(%s) error = %v", c.Server, err)
		}
	}

	latest, err := st.Latest(ctx)
	if err != nil {
		t.Fatalf("Latest() error = %v", err)
	}
	if got := latest["alpha"]; !got.Up || got.LatencyMS != 20 || got.CheckedAt != now.Add(-5*time.Second).UnixMilli() {
		t.Errorf("latest alpha = %+v", got)
	}
	if got := latest["beta"]; got.Up || got.Error != "no reply" {
		t.Errorf("latest beta = %+v", got)
	}

	stats, err := st.RangeStats(ctx, now.Add(-time.Minute), []string{"alpha", "beta"})
	if err != nil {
		t.Fatalf("RangeStats() error = %v", err)
	}
	alpha := stats["alpha"]
	if alpha.Samples != 3 || alpha.UpSamples != 2 || alpha.LatencySum != 30 {
		t.Errorf("alpha stats = %+v", alpha)
	}
	if got := *alpha.UptimePct(); math.Abs(got-66.666) > 0.01 {
		t.Errorf("alpha uptime = %v", got)
	}
	beta := stats["beta"]
	if beta.Samples != 1 || beta.UpSamples != 0 || beta.UptimePct() == nil || *beta.UptimePct() != 0 {
		t.Errorf("beta stats = %+v", beta)
	}

	series, err := st.Series(ctx, now.Add(-time.Minute), now, 30_000, 3, []string{"alpha", "beta"})
	if err != nil {
		t.Fatalf("Series() error = %v", err)
	}
	alphaSeries := series["alpha"]
	if len(alphaSeries) != 3 {
		t.Fatalf("alpha series length = %d, want 3", len(alphaSeries))
	}
	if alphaSeries[0].Latency == nil || *alphaSeries[0].Latency != 10 {
		t.Errorf("alpha bucket 0 latency = %v, want 10", alphaSeries[0].Latency)
	}
	if alphaSeries[0].Uptime == nil || *alphaSeries[0].Uptime != 50 {
		t.Errorf("alpha bucket 0 uptime = %v, want 50", alphaSeries[0].Uptime)
	}
	if alphaSeries[1].Latency == nil || *alphaSeries[1].Latency != 20 {
		t.Errorf("alpha bucket 1 latency = %v, want 20", alphaSeries[1].Latency)
	}
	if alphaSeries[1].Uptime == nil || *alphaSeries[1].Uptime != 100 {
		t.Errorf("alpha bucket 1 uptime = %v, want 100", alphaSeries[1].Uptime)
	}
	if alphaSeries[2].Latency != nil || alphaSeries[2].Uptime != nil {
		t.Errorf("alpha bucket 2 = %+v, want empty", alphaSeries[2])
	}
	betaSeries := series["beta"]
	if len(betaSeries) != 3 {
		t.Fatalf("beta series length = %d, want 3", len(betaSeries))
	}
	if betaSeries[1].Uptime == nil || *betaSeries[1].Uptime != 0 {
		t.Errorf("beta bucket 1 uptime = %v, want 0", betaSeries[1].Uptime)
	}
	for i, point := range betaSeries {
		if point.Latency != nil {
			t.Errorf("beta bucket %d latency = %v, want nil", i, point.Latency)
		}
		if i != 1 && point.Uptime != nil {
			t.Errorf("beta bucket %d uptime = %v, want nil", i, point.Uptime)
		}
	}

	n, err := st.PurgeBefore(ctx, now.Add(-30*time.Second))
	if err != nil {
		t.Fatalf("PurgeBefore() error = %v", err)
	}
	if n != 2 {
		t.Errorf("PurgeBefore() deleted %d rows, want 2", n)
	}
	stats, err = st.RangeStats(ctx, now.Add(-time.Minute), []string{"alpha"})
	if err != nil {
		t.Fatalf("RangeStats() after purge error = %v", err)
	}
	if got := stats["alpha"]; got.Samples != 1 || got.UpSamples != 1 {
		t.Errorf("alpha stats after purge = %+v", got)
	}
}

func TestEmptyStats(t *testing.T) {
	var stats Stats
	if stats.UptimePct() != nil {
		t.Error("UptimePct() = non-nil for empty stats")
	}
}
