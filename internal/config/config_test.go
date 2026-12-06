package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadAppliesDefaults(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	raw := `
servers:
  - host: 1.1.1.1
  - name: Google
    host: 8.8.8.8
`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}

	if cfg.Listen != defaultListen || cfg.Database != defaultDatabase {
		t.Errorf("defaults not applied: listen=%q database=%q", cfg.Listen, cfg.Database)
	}
	if cfg.Interval.Std() != defaultInterval || cfg.Timeout.Std() != defaultTimeout {
		t.Errorf("duration defaults not applied: interval=%v timeout=%v", cfg.Interval, cfg.Timeout)
	}
	if got := cfg.RetentionDuration(); got != defaultRetention {
		t.Errorf("RetentionDuration() = %v, want %v", got, defaultRetention)
	}
	if cfg.Servers[0].Name != "1.1.1.1" {
		t.Errorf("missing name should default to host, got %q", cfg.Servers[0].Name)
	}
}

func TestLoadValidation(t *testing.T) {
	tests := []struct {
		name string
		raw  string
	}{
		{
			name: "duplicate names",
			raw: `
servers:
  - name: same
    host: 1.1.1.1
  - name: same
    host: 8.8.8.8
`,
		},
		{
			name: "timeout too long",
			raw: `
interval: 2s
timeout: 3s
servers:
  - host: 1.1.1.1
`,
		},
		{
			name: "no servers",
			raw:  ``,
		},
		{
			name: "unknown field",
			raw: `
serverz:
  - host: 1.1.1.1
`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config.yaml")
			if err := os.WriteFile(path, []byte(tt.raw), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := Load(path); err == nil {
				t.Fatal("Load() error = nil, want validation error")
			}
		})
	}
}

func TestRetentionCanBeDisabled(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	raw := `
retention: 0s
servers:
  - host: 1.1.1.1
`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if got := cfg.RetentionDuration(); got != 0 {
		t.Errorf("RetentionDuration() = %v, want 0", got)
	}
}
