package config

import (
	"bytes"
	"fmt"
	"os"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

type Config struct {
	Listen     string    `yaml:"listen"`
	Database   string    `yaml:"database"`
	Interval   Duration  `yaml:"interval"`
	Timeout    Duration  `yaml:"timeout"`
	Retention  *Duration `yaml:"retention"`
	Privileged bool      `yaml:"privileged"`
	Hub        Location  `yaml:"hub"`
	Servers    []Server  `yaml:"servers"`
}

type Location struct {
	Name string   `yaml:"name"`
	Lat  *float64 `yaml:"lat"`
	Lon  *float64 `yaml:"lon"`
}

type Server struct {
	Name string   `yaml:"name"`
	Host string   `yaml:"host"`
	Lat  *float64 `yaml:"lat"`
	Lon  *float64 `yaml:"lon"`
}

type Duration time.Duration

func (d Duration) Std() time.Duration {
	return time.Duration(d)
}

func (d *Duration) UnmarshalYAML(node *yaml.Node) error {
	var raw string
	if err := node.Decode(&raw); err != nil {
		return fmt.Errorf("line %d: duration must be a string like 15s", node.Line)
	}
	v, err := time.ParseDuration(raw)
	if err != nil {
		return fmt.Errorf("line %d: %w", node.Line, err)
	}
	*d = Duration(v)
	return nil
}

const (
	defaultListen    = ":8080"
	defaultDatabase  = "monitoring.db"
	defaultInterval  = 15 * time.Second
	defaultTimeout   = 3 * time.Second
	defaultRetention = 30 * 24 * time.Hour
	defaultHubName   = "Monitor Hub"
	defaultHubLat    = -6.2088
	defaultHubLon    = 106.8456
)

func Load(path string) (*Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read config: %w", err)
	}

	var cfg Config
	dec := yaml.NewDecoder(bytes.NewReader(raw))
	dec.KnownFields(true)
	if err := dec.Decode(&cfg); err != nil {
		return nil, fmt.Errorf("parse config: %w", err)
	}

	cfg.applyDefaults()
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func (cfg *Config) applyDefaults() {
	if cfg.Listen == "" {
		cfg.Listen = defaultListen
	}
	if cfg.Database == "" {
		cfg.Database = defaultDatabase
	}
	if cfg.Interval == 0 {
		cfg.Interval = Duration(defaultInterval)
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = Duration(defaultTimeout)
	}
	if cfg.Retention == nil {
		d := Duration(defaultRetention)
		cfg.Retention = &d
	}
	cfg.Hub.Name = strings.TrimSpace(cfg.Hub.Name)
	if cfg.Hub.Name == "" {
		cfg.Hub.Name = defaultHubName
	}
	if cfg.Hub.Lat == nil && cfg.Hub.Lon == nil {
		lat := defaultHubLat
		lon := defaultHubLon
		cfg.Hub.Lat = &lat
		cfg.Hub.Lon = &lon
	}
	for i := range cfg.Servers {
		cfg.Servers[i].Name = strings.TrimSpace(cfg.Servers[i].Name)
		cfg.Servers[i].Host = strings.TrimSpace(cfg.Servers[i].Host)
		if cfg.Servers[i].Name == "" {
			cfg.Servers[i].Name = cfg.Servers[i].Host
		}
	}
}

func (cfg *Config) RetentionDuration() time.Duration {
	if cfg.Retention == nil {
		return 0
	}
	return cfg.Retention.Std()
}

func (cfg *Config) validate() error {
	if len(cfg.Servers) == 0 {
		return fmt.Errorf("config: at least one server is required")
	}
	if cfg.Interval.Std() < time.Second {
		return fmt.Errorf("config: interval must be at least 1s")
	}
	if cfg.Timeout.Std() <= 0 {
		return fmt.Errorf("config: timeout must be greater than 0")
	}
	if cfg.Timeout.Std() >= cfg.Interval.Std() {
		return fmt.Errorf("config: timeout (%s) must be shorter than interval (%s)", cfg.Timeout.Std(), cfg.Interval.Std())
	}
	if cfg.RetentionDuration() < 0 {
		return fmt.Errorf("config: retention cannot be negative")
	}
	if err := validateCoords("hub", cfg.Hub.Lat, cfg.Hub.Lon); err != nil {
		return err
	}

	seen := make(map[string]struct{}, len(cfg.Servers))
	for i, srv := range cfg.Servers {
		if srv.Host == "" {
			return fmt.Errorf("config: servers[%d]: host is required", i)
		}
		if err := validateCoords(fmt.Sprintf("servers[%d]", i), srv.Lat, srv.Lon); err != nil {
			return err
		}
		if _, ok := seen[srv.Name]; ok {
			return fmt.Errorf("config: duplicate server name %q", srv.Name)
		}
		seen[srv.Name] = struct{}{}
	}
	return nil
}

func validateCoords(prefix string, lat, lon *float64) error {
	if (lat == nil) != (lon == nil) {
		return fmt.Errorf("config: %s: lat and lon must both be set", prefix)
	}
	if lat == nil {
		return nil
	}
	if *lat < -90 || *lat > 90 {
		return fmt.Errorf("config: %s: lat %.4f out of range [-90, 90]", prefix, *lat)
	}
	if *lon < -180 || *lon > 180 {
		return fmt.Errorf("config: %s: lon %.4f out of range [-180, 180]", prefix, *lon)
	}
	return nil
}
