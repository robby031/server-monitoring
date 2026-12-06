package monitor

import (
	"context"
	"fmt"
	"time"

	probing "github.com/prometheus-community/pro-bing"
)

type ICMPPinger struct {
	timeout    time.Duration
	privileged bool
}

func (p *ICMPPinger) Ping(ctx context.Context, host string) (time.Duration, error) {
	prober := probing.New(host)
	prober.SetPrivileged(p.privileged)
	prober.Count = 1
	prober.Timeout = p.timeout
	prober.RecordRtts = false

	runCtx, cancel := context.WithTimeout(ctx, p.timeout+2*time.Second)
	defer cancel()
	if err := prober.RunWithContext(runCtx); err != nil {
		return 0, err
	}

	stats := prober.Statistics()
	if stats.PacketsRecv == 0 {
		return 0, fmt.Errorf("no ICMP reply from %s", host)
	}

	rtt := stats.AvgRtt
	if rtt <= 0 {
		rtt = stats.MinRtt
	}
	if rtt <= 0 {
		return 0, fmt.Errorf("invalid RTT from %s", host)
	}
	return rtt, nil
}
