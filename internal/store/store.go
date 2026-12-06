package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type Store struct {
	db *sql.DB
}

type Check struct {
	Server    string
	Host      string
	CheckedAt time.Time
	Up        bool
	LatencyMS float64
	Error     string
}

type Latest struct {
	Server    string
	Host      string
	Up        bool
	LatencyMS float64
	CheckedAt int64
	Error     string
}

type Stats struct {
	Samples    int64
	UpSamples  int64
	LatencySum float64
}

func (s Stats) UptimePct() *float64 {
	if s.Samples == 0 {
		return nil
	}
	v := float64(s.UpSamples) / float64(s.Samples) * 100
	return &v
}

type Bucket struct {
	Latency *float64
	Uptime  *float64
}

func Open(path string) (*Store, error) {
	if path != ":memory:" && !strings.HasPrefix(path, "file:") {
		if dir := filepath.Dir(path); dir != "." {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				return nil, fmt.Errorf("create database directory: %w", err)
			}
		}
	}

	db, err := sql.Open("sqlite", dsn(path))
	if err != nil {
		return nil, fmt.Errorf("open database: %w", err)
	}
	db.SetMaxOpenConns(1)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, fmt.Errorf("connect database: %w", err)
	}

	statements := []string{
		`CREATE TABLE IF NOT EXISTS checks (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			server TEXT NOT NULL,
			host TEXT NOT NULL,
			checked_at INTEGER NOT NULL,
			up INTEGER NOT NULL,
			latency_ms REAL NOT NULL DEFAULT 0,
			error TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE INDEX IF NOT EXISTS idx_checks_server_checked ON checks (server, checked_at)`,
		`CREATE INDEX IF NOT EXISTS idx_checks_checked ON checks (checked_at)`,
		`CREATE TABLE IF NOT EXISTS server_status (
			server TEXT PRIMARY KEY,
			host TEXT NOT NULL,
			checked_at INTEGER NOT NULL,
			up INTEGER NOT NULL,
			latency_ms REAL NOT NULL DEFAULT 0,
			error TEXT NOT NULL DEFAULT ''
		)`,
	}
	for _, stmt := range statements {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			db.Close()
			return nil, fmt.Errorf("init schema: %w", err)
		}
	}

	return &Store{db: db}, nil
}

func dsn(path string) string {
	if path == ":memory:" {
		return path
	}
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	return path + sep + "_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)"
}

func (s *Store) Close() error {
	return s.db.Close()
}

func (s *Store) InsertCheck(ctx context.Context, c Check) error {
	up := 0
	if c.Up {
		up = 1
	}
	checkedAt := c.CheckedAt.UnixMilli()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("insert check: %w", err)
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO checks (server, host, checked_at, up, latency_ms, error) VALUES (?, ?, ?, ?, ?, ?)`,
		c.Server, c.Host, checkedAt, up, c.LatencyMS, c.Error,
	); err != nil {
		return fmt.Errorf("insert check: %w", err)
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO server_status (server, host, checked_at, up, latency_ms, error)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT (server) DO UPDATE SET
		   host = excluded.host,
		   checked_at = excluded.checked_at,
		   up = excluded.up,
		   latency_ms = excluded.latency_ms,
		   error = excluded.error`,
		c.Server, c.Host, checkedAt, up, c.LatencyMS, c.Error,
	); err != nil {
		return fmt.Errorf("update server status: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("insert check: %w", err)
	}
	return nil
}

func (s *Store) PurgeBefore(ctx context.Context, cutoff time.Time) (int64, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM checks WHERE checked_at < ?`, cutoff.UnixMilli())
	if err != nil {
		return 0, fmt.Errorf("purge checks: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("purge checks: %w", err)
	}
	return n, nil
}

func (s *Store) Latest(ctx context.Context) (map[string]Latest, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT server, host, up, latency_ms, checked_at, error
		FROM server_status`)
	if err != nil {
		return nil, fmt.Errorf("query latest checks: %w", err)
	}
	defer rows.Close()

	out := make(map[string]Latest)
	for rows.Next() {
		var (
			l  Latest
			up int
		)
		if err := rows.Scan(&l.Server, &l.Host, &up, &l.LatencyMS, &l.CheckedAt, &l.Error); err != nil {
			return nil, fmt.Errorf("scan latest check: %w", err)
		}
		l.Up = up == 1
		out[l.Server] = l
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("query latest checks: %w", err)
	}
	return out, nil
}

func (s *Store) RangeStats(ctx context.Context, since time.Time, servers []string) (map[string]Stats, error) {
	if len(servers) == 0 {
		return map[string]Stats{}, nil
	}

	query := `
		SELECT server,
		       COUNT(*),
		       COALESCE(SUM(up), 0),
		       COALESCE(SUM(CASE WHEN up = 1 THEN latency_ms ELSE 0 END), 0)
		FROM checks
		WHERE checked_at >= ? AND server IN (` + placeholders(len(servers)) + `)
		GROUP BY server`

	args := make([]any, 0, len(servers)+1)
	args = append(args, since.UnixMilli())
	for _, name := range servers {
		args = append(args, name)
	}

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query range stats: %w", err)
	}
	defer rows.Close()

	out := make(map[string]Stats, len(servers))
	for rows.Next() {
		var (
			name string
			st   Stats
		)
		if err := rows.Scan(&name, &st.Samples, &st.UpSamples, &st.LatencySum); err != nil {
			return nil, fmt.Errorf("scan range stats: %w", err)
		}
		out[name] = st
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("query range stats: %w", err)
	}
	return out, nil
}

func (s *Store) Series(ctx context.Context, since, until time.Time, bucketMS int64, buckets int, servers []string) (map[string][]Bucket, error) {
	if len(servers) == 0 {
		return map[string][]Bucket{}, nil
	}

	query := `
		SELECT server,
		       (checked_at - ?) / ? AS bucket,
		       AVG(CASE WHEN up = 1 THEN latency_ms END),
		       AVG(up) * 100
		FROM checks
		WHERE checked_at >= ? AND checked_at <= ? AND server IN (` + placeholders(len(servers)) + `)
		GROUP BY server, bucket
		ORDER BY server, bucket`

	args := make([]any, 0, len(servers)+4)
	args = append(args, since.UnixMilli(), bucketMS, since.UnixMilli(), until.UnixMilli())
	for _, name := range servers {
		args = append(args, name)
	}

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query series: %w", err)
	}
	defer rows.Close()

	out := make(map[string][]Bucket, len(servers))
	for rows.Next() {
		var (
			name    string
			bucket  int
			latency sql.NullFloat64
			uptime  sql.NullFloat64
		)
		if err := rows.Scan(&name, &bucket, &latency, &uptime); err != nil {
			return nil, fmt.Errorf("scan series: %w", err)
		}
		if bucket < 0 || bucket >= buckets {
			continue
		}
		points, ok := out[name]
		if !ok {
			points = make([]Bucket, buckets)
			out[name] = points
		}
		if latency.Valid {
			v := latency.Float64
			points[bucket].Latency = &v
		}
		if uptime.Valid {
			v := uptime.Float64
			points[bucket].Uptime = &v
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("query series: %w", err)
	}
	return out, nil
}

func placeholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.TrimSuffix(strings.Repeat("?, ", n), ", ")
}
