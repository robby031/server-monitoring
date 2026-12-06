package web

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"time"

	"github.com/robby031/server-monitoring/internal/config"
	"github.com/robby031/server-monitoring/internal/store"
)

//go:embed index.html
var indexHTML []byte

//go:embed static
var staticFiles embed.FS

const (
	defaultRange  = "24h"
	seriesBuckets = 90
)

var ranges = map[string]time.Duration{
	"1h":  time.Hour,
	"6h":  6 * time.Hour,
	"24h": 24 * time.Hour,
	"7d":  7 * 24 * time.Hour,
}

type Server struct {
	cfg     *config.Config
	store   *store.Store
	log     *slog.Logger
	handler http.Handler
}

func New(cfg *config.Config, st *store.Store, log *slog.Logger) (*Server, error) {
	s := &Server{cfg: cfg, store: st, log: log}

	static, err := fs.Sub(staticFiles, "static")
	if err != nil {
		return nil, fmt.Errorf("static assets: %w", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", s.handleIndex)
	mux.HandleFunc("GET /api/dashboard", s.handleDashboard)
	mux.Handle("GET /static/", http.StripPrefix("/static/", http.FileServerFS(static)))
	mux.HandleFunc("GET /healthz", s.handleHealth)

	s.handler = securityHeaders(mux)
	return s, nil
}

func (s *Server) Handler() http.Handler {
	return s.handler
}

func (s *Server) handleIndex(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(indexHTML)
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = w.Write([]byte("ok\n"))
}

func (s *Server) handleDashboard(w http.ResponseWriter, r *http.Request) {
	key := r.URL.Query().Get("range")
	if key == "" {
		key = defaultRange
	}
	dur, ok := ranges[key]
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "invalid range, expected one of: 1h, 6h, 24h, 7d",
		})
		return
	}

	to := time.Now()
	data, err := s.dashboard(r.Context(), key, to.Add(-dur), to)
	if err != nil {
		s.log.Error("build dashboard", "error", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{
			"error": "failed to load dashboard data",
		})
		return
	}
	writeJSON(w, http.StatusOK, data)
}

type dashboardDTO struct {
	GeneratedAt int64       `json:"generated_at"`
	Range       string      `json:"range"`
	From        int64       `json:"from"`
	To          int64       `json:"to"`
	Labels      []int64     `json:"labels"`
	Hub         locationDTO `json:"hub"`
	Overview    overviewDTO `json:"overview"`
	Servers     []serverDTO `json:"servers"`
	Series      []seriesDTO `json:"series"`
}

type locationDTO struct {
	Name string  `json:"name"`
	Lat  float64 `json:"lat"`
	Lon  float64 `json:"lon"`
}

type overviewDTO struct {
	Total        int      `json:"total"`
	Up           int      `json:"up"`
	Down         int      `json:"down"`
	AvgLatencyMS *float64 `json:"avg_latency_ms"`
	UptimePct    *float64 `json:"uptime_pct"`
}

type serverDTO struct {
	Name        string   `json:"name"`
	Host        string   `json:"host"`
	Lat         *float64 `json:"lat,omitempty"`
	Lon         *float64 `json:"lon,omitempty"`
	Status      string   `json:"status"`
	LatencyMS   *float64 `json:"latency_ms"`
	UptimePct   *float64 `json:"uptime_pct"`
	Samples     int64    `json:"samples"`
	LastCheckMS *int64   `json:"last_check_ms"`
	Error       string   `json:"error,omitempty"`
}

type seriesDTO struct {
	Name    string     `json:"name"`
	Latency []*float64 `json:"latency"`
	Uptime  []*float64 `json:"uptime"`
}

func (s *Server) dashboard(ctx context.Context, key string, from, to time.Time) (dashboardDTO, error) {
	names := make([]string, len(s.cfg.Servers))
	for i, srv := range s.cfg.Servers {
		names[i] = srv.Name
	}

	latest, err := s.store.Latest(ctx)
	if err != nil {
		return dashboardDTO{}, err
	}
	rangeStats, err := s.store.RangeStats(ctx, from, names)
	if err != nil {
		return dashboardDTO{}, err
	}

	windowMS := to.UnixMilli() - from.UnixMilli()
	bucketMS := max(windowMS/seriesBuckets, 1000)
	buckets := int(windowMS/bucketMS) + 1

	series, err := s.store.Series(ctx, from, to, bucketMS, buckets, names)
	if err != nil {
		return dashboardDTO{}, err
	}

	labels := make([]int64, buckets)
	for i := range labels {
		labels[i] = from.UnixMilli() + int64(i)*bucketMS
	}

	var totalSamples, totalUp int64
	var latencySum float64
	for _, srv := range s.cfg.Servers {
		st := rangeStats[srv.Name]
		totalSamples += st.Samples
		totalUp += st.UpSamples
		latencySum += st.LatencySum
	}

	overview := overviewDTO{Total: len(s.cfg.Servers)}
	for _, srv := range s.cfg.Servers {
		latestCheck, ok := latest[srv.Name]
		if !ok {
			continue
		}
		if latestCheck.Up {
			overview.Up++
		} else {
			overview.Down++
		}
	}
	if totalSamples > 0 {
		pct := float64(totalUp) / float64(totalSamples) * 100
		overview.UptimePct = &pct
	}
	if totalUp > 0 {
		avg := latencySum / float64(totalUp)
		overview.AvgLatencyMS = &avg
	}

	servers := make([]serverDTO, 0, len(s.cfg.Servers))
	for _, srv := range s.cfg.Servers {
		dto := serverDTO{
			Name:      srv.Name,
			Host:      srv.Host,
			Lat:       srv.Lat,
			Lon:       srv.Lon,
			Status:    "pending",
			UptimePct: rangeStats[srv.Name].UptimePct(),
			Samples:   rangeStats[srv.Name].Samples,
		}
		if latestCheck, ok := latest[srv.Name]; ok {
			checkedAt := latestCheck.CheckedAt
			dto.LastCheckMS = &checkedAt
			dto.Error = latestCheck.Error
			if latestCheck.Up {
				dto.Status = "up"
				latency := latestCheck.LatencyMS
				dto.LatencyMS = &latency
			} else {
				dto.Status = "down"
			}
		}
		servers = append(servers, dto)
	}

	seriesList := make([]seriesDTO, 0, len(s.cfg.Servers))
	for _, srv := range s.cfg.Servers {
		points := series[srv.Name]
		latency := make([]*float64, buckets)
		uptime := make([]*float64, buckets)
		for i := 0; i < len(points) && i < buckets; i++ {
			latency[i] = points[i].Latency
			uptime[i] = points[i].Uptime
		}
		seriesList = append(seriesList, seriesDTO{
			Name:    srv.Name,
			Latency: latency,
			Uptime:  uptime,
		})
	}

	hub := locationDTO{Name: s.cfg.Hub.Name}
	if s.cfg.Hub.Lat != nil {
		hub.Lat = *s.cfg.Hub.Lat
	}
	if s.cfg.Hub.Lon != nil {
		hub.Lon = *s.cfg.Hub.Lon
	}

	return dashboardDTO{
		GeneratedAt: to.UnixMilli(),
		Range:       key,
		From:        from.UnixMilli(),
		To:          to.UnixMilli(),
		Labels:      labels,
		Hub:         hub,
		Overview:    overview,
		Servers:     servers,
		Series:      seriesList,
	}, nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}
