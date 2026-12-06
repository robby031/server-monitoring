package web

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/robby031/server-monitoring/internal/config"
	"github.com/robby031/server-monitoring/internal/store"
)

func newTestServer(t *testing.T) (*Server, *store.Store) {
	t.Helper()

	st, err := store.Open(filepath.Join(t.TempDir(), "monitoring.db"))
	if err != nil {
		t.Fatalf("store.Open() error = %v", err)
	}
	t.Cleanup(func() { st.Close() })

	cfg := &config.Config{
		Servers: []config.Server{{Name: "alpha", Host: "1.1.1.1"}},
	}
	srv, err := New(cfg, st, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("web.New() error = %v", err)
	}
	return srv, st
}

func TestDashboardAPI(t *testing.T) {
	srv, st := newTestServer(t)
	ctx := context.Background()

	checkedAt := time.Now().Add(-2 * time.Second)
	if err := st.InsertCheck(ctx, store.Check{
		Server:    "alpha",
		Host:      "1.1.1.1",
		CheckedAt: checkedAt,
		Up:        true,
		LatencyMS: 12.5,
	}); err != nil {
		t.Fatalf("InsertCheck() error = %v", err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/dashboard?range=1h", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}

	var got dashboardDTO
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode response: %v", err)
	}

	if got.Range != "1h" || len(got.Labels) == 0 {
		t.Errorf("unexpected range/labels: range=%q labels=%d", got.Range, len(got.Labels))
	}
	if got.Overview.Total != 1 || got.Overview.Up != 1 || got.Overview.Down != 0 {
		t.Errorf("overview = %+v", got.Overview)
	}
	if got.Overview.AvgLatencyMS == nil || *got.Overview.AvgLatencyMS != 12.5 {
		t.Errorf("avg latency = %v", got.Overview.AvgLatencyMS)
	}
	if got.Overview.UptimePct == nil || *got.Overview.UptimePct != 100 {
		t.Errorf("uptime = %v", got.Overview.UptimePct)
	}
	if len(got.Servers) != 1 || got.Servers[0].Status != "up" {
		t.Errorf("servers = %+v", got.Servers)
	}
	if len(got.Series) != 1 || len(got.Series[0].Latency) == 0 {
		t.Fatalf("series = %+v", got.Series)
	}

	points := 0
	for _, point := range got.Series[0].Latency {
		if point != nil {
			points++
		}
	}
	if points != 1 {
		t.Errorf("latency points = %d, want 1", points)
	}

	uptimePoints := 0
	for _, point := range got.Series[0].Uptime {
		if point != nil {
			uptimePoints++
			if *point != 100 {
				t.Errorf("uptime point = %v, want 100", *point)
			}
		}
	}
	if uptimePoints != 1 {
		t.Errorf("uptime points = %d, want 1", uptimePoints)
	}
}

func TestDashboardInvalidRange(t *testing.T) {
	srv, _ := newTestServer(t)

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/dashboard?range=bad", nil))
	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusBadRequest)
	}
}

func TestIndexAndStaticAssets(t *testing.T) {
	srv, _ := newTestServer(t)

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Server Monitor") {
		t.Errorf("index status = %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/static/app.js", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "api/dashboard") {
		t.Errorf("app.js status = %d", rec.Code)
	}
}
