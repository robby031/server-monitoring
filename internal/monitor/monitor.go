package monitor

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/robby031/server-monitoring/internal/config"
	"github.com/robby031/server-monitoring/internal/store"
)

type Pinger interface {
	Ping(ctx context.Context, host string) (time.Duration, error)
}

type Monitor struct {
	servers   []config.Server
	interval  time.Duration
	retention time.Duration
	store     *store.Store
	pinger    Pinger
	log       *slog.Logger
}

func New(cfg *config.Config, st *store.Store, log *slog.Logger) *Monitor {
	return &Monitor{
		servers:   cfg.Servers,
		interval:  cfg.Interval.Std(),
		retention: cfg.RetentionDuration(),
		store:     st,
		pinger: &ICMPPinger{
			timeout:    cfg.Timeout.Std(),
			privileged: cfg.Privileged,
		},
		log: log,
	}
}

func (m *Monitor) Run(ctx context.Context) {
	var wg sync.WaitGroup

	for _, srv := range m.servers {
		wg.Add(1)
		go func(srv config.Server) {
			defer wg.Done()
			m.watch(ctx, srv)
		}(srv)
	}

	if m.retention > 0 {
		wg.Go(func() {
			m.purgeLoop(ctx)
		})
	}

	wg.Wait()
}

func (m *Monitor) watch(ctx context.Context, srv config.Server) {
	ticker := time.NewTicker(m.interval)
	defer ticker.Stop()

	wasUp := false
	first := true
	for {
		latency, err := m.check(ctx, srv)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			if first || wasUp {
				m.log.Warn("server down", "server", srv.Name, "host", srv.Host, "error", err)
			}
			wasUp = false
		} else {
			if first || !wasUp {
				m.log.Info("server up", "server", srv.Name, "host", srv.Host, "latency", latency.Round(time.Millisecond))
			}
			wasUp = true
		}
		first = false

		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (m *Monitor) check(ctx context.Context, srv config.Server) (time.Duration, error) {
	checkedAt := time.Now()
	rtt, pingErr := m.pinger.Ping(ctx, srv.Host)
	if ctx.Err() != nil {
		return 0, ctx.Err()
	}

	check := store.Check{
		Server:    srv.Name,
		Host:      srv.Host,
		CheckedAt: checkedAt,
		Up:        pingErr == nil,
	}
	if pingErr == nil {
		check.LatencyMS = float64(rtt) / float64(time.Millisecond)
	} else {
		check.Error = truncate(pingErr.Error(), 300)
	}

	insertCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := m.store.InsertCheck(insertCtx, check); err != nil {
		m.log.Error("save check", "server", srv.Name, "error", err)
	}

	return rtt, pingErr
}

func (m *Monitor) purgeLoop(ctx context.Context) {
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()

	for {
		m.purgeOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (m *Monitor) purgeOnce(ctx context.Context) {
	cutoff := time.Now().Add(-m.retention)
	purgeCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	n, err := m.store.PurgeBefore(purgeCtx, cutoff)
	if err != nil {
		m.log.Error("purge old checks", "error", err)
		return
	}
	if n > 0 {
		m.log.Info("purged old checks", "count", n, "before", cutoff)
	}
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "..."
}
