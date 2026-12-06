(() => {
  "use strict";

  const REFRESH_MS = 10000;
  const LATENCY_THRESHOLD_MS = 100;

  const RANGE_LABELS = {
    "1h": "Last 1 hour",
    "6h": "Last 6 hours",
    "24h": "Last 24 hours",
    "7d": "Last 7 days",
  };

  const TIME_STEP_MS = {
    "1h": 10 * 60 * 1000,
    "6h": 60 * 60 * 1000,
    "24h": 4 * 60 * 60 * 1000,
    "7d": 24 * 60 * 60 * 1000,
  };

  const PALETTE = [
    [59, 130, 246],
    [16, 185, 129],
    [245, 158, 11],
    [139, 92, 246],
    [236, 72, 153],
    [6, 182, 212],
  ];

  const BEAT_LABELS = {
    up: "Up",
    degraded: "Degraded",
    down: "Down",
    nodata: "No data",
  };

  const state = {
    range: "24h",
    labels: [],
    hub: { name: "Monitor Hub", lat: -6.2088, lon: 106.8456 },
    servers: [],
    latencyChart: null,
    gaugeChart: null,
    isRefreshing: false,
  };

  const theme = {
    text: "#373c44",
    muted: "#64707d",
    grid: "rgba(148, 163, 184, 0.25)",
    green: "#10b981",
    amber: "#f59e0b",
    red: "#ef4444",
  };

  const $ = (id) => document.getElementById(id);

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };

  const rgb = (index) => `rgb(${PALETTE[index % PALETTE.length].join(", ")})`;
  const rgba = (index, alpha) =>
    `rgba(${PALETTE[index % PALETTE.length].join(", ")}, ${alpha})`;

  function formatLatency(value) {
    return value == null ? "—" : `${value.toFixed(1)} ms`;
  }

  function formatUptime(value) {
    if (value == null) return "—";
    const rounded = Math.round(value * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
  }

  function formatAxisLabel(ms, range) {
    const date = new Date(ms);
    const time = date.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });

    if (range === "7d") {
      return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
    }
    if (range === "24h") {
      return `${date.toLocaleDateString([], { weekday: "short" })} ${time}`;
    }
    return time;
  }

  function timeAgo(ms) {
    if (ms == null) return "—";
    const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.round(hours / 24)}d ago`;
  }

  function statusText(status) {
    if (status === "up") return "Up";
    if (status === "down") return "Down";
    return "Pending";
  }

  function beatStatus(uptime) {
    if (uptime == null) return "nodata";
    if (uptime >= 99.9) return "up";
    if (uptime <= 0.1) return "down";
    return "degraded";
  }

  function gaugeColor(uptime) {
    if (uptime == null) return theme.muted;
    if (uptime >= 99) return theme.green;
    if (uptime >= 95) return theme.amber;
    return theme.red;
  }

  function applyTheme() {
    const styles = getComputedStyle(document.documentElement);
    const read = (prop, fallback) =>
      styles.getPropertyValue(prop).trim() || fallback;

    theme.text = read("--pico-color", theme.text);
    theme.muted = read("--pico-muted-color", theme.muted);
    theme.grid = read("--pico-muted-border-color", theme.grid);
    theme.green = read("--ui-green", theme.green);
    theme.amber = read("--ui-amber", theme.amber);
    theme.red = read("--ui-red", theme.red);

    Chart.defaults.color = theme.text;
    Chart.defaults.borderColor = theme.grid;
    Chart.defaults.font.size = 9;
    Chart.defaults.font.family = read(
      "--pico-font-family",
      "system-ui, sans-serif",
    );
  }

  function setRangeLabels(range) {
    const label = RANGE_LABELS[range] || range;
    $("overview-range").textContent = label;
    $("latency-range").textContent = label;
    $("heartbeat-range").textContent = label;
  }

  function setConnection(isLive) {
    const badge = $("connection");
    badge.classList.remove("pending");
    badge.classList.toggle("offline", !isLive);
    $("connection-text").textContent = isLive ? "Live" : "Offline";
  }

  const thresholdPlugin = {
    id: "latencyThresholdLine",
    afterDatasetsDraw(chart, _args, opts) {
      const threshold = opts?.value;
      if (threshold == null) return;

      const { ctx, chartArea, scales } = chart;
      const yScale = scales?.y;
      if (!chartArea || !yScale) return;

      const yPos = yScale.getPixelForValue(threshold);
      if (yPos < chartArea.top || yPos > chartArea.bottom) return;

      ctx.save();
      ctx.beginPath();
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.strokeStyle = opts.color || theme.muted;
      ctx.moveTo(chartArea.left, yPos);
      ctx.lineTo(chartArea.right, yPos);
      ctx.stroke();

      if (opts.label) {
        ctx.setLineDash([]);
        ctx.font = `600 9px ${Chart.defaults.font.family}`;
        ctx.fillStyle = opts.color || theme.muted;
        ctx.textAlign = "right";
        ctx.textBaseline = "bottom";
        ctx.fillText(opts.label, chartArea.right - 4, yPos - 3);
      }
      ctx.restore();
    },
  };

  function createGaugeChart() {
    state.gaugeChart = new Chart($("uptime-gauge"), {
      type: "doughnut",
      data: {
        datasets: [
          {
            data: [0, 100],
            backgroundColor: [theme.grid, theme.grid],
            borderWidth: 0,
            borderRadius: 2,
            spacing: 0,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "76%",
        rotation: 0,
        events: [],
        animation: false,
        plugins: {
          legend: { display: false },
          tooltip: { enabled: false },
        },
      },
    });
  }

  function areaFill(context, index) {
    const { ctx, chartArea } = context.chart;
    if (!chartArea) return rgba(index, 0.08);

    const gradient = ctx.createLinearGradient(
      0,
      chartArea.top,
      0,
      chartArea.bottom,
    );
    gradient.addColorStop(0, rgba(index, 0.14));
    gradient.addColorStop(1, rgba(index, 0));
    return gradient;
  }

  function createLatencyChart() {
    state.latencyChart = new Chart($("latency-chart"), {
      type: "line",
      data: { datasets: [] },
      plugins: [thresholdPlugin],
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        layout: { padding: { top: 6, right: 0 } },
        elements: {
          line: { tension: 0.35, borderWidth: 1.5 },
          point: { radius: 0, hoverRadius: 3, hitRadius: 8 },
        },
        plugins: {
          latencyThresholdLine: {
            value: LATENCY_THRESHOLD_MS,
            color: theme.muted,
            label: `${LATENCY_THRESHOLD_MS} ms`,
          },
          legend: {
            position: "bottom",
            align: "start",
            labels: {
              usePointStyle: true,
              pointStyle: "circle",
              boxWidth: 6,
              boxHeight: 6,
              padding: 10,
              font: { size: 9 },
            },
          },
          tooltip: {
            padding: 8,
            cornerRadius: 6,
            boxWidth: 6,
            boxHeight: 6,
            titleFont: { size: 9 },
            bodyFont: { size: 9 },
            callbacks: {
              title: (items) =>
                items.length
                  ? new Date(items[0].parsed.x).toLocaleString()
                  : "",
              label: (item) => {
                const v = item.parsed.y;
                return `${item.dataset.label}: ${v == null ? "no data" : `${v.toFixed(1)} ms`}`;
              },
            },
          },
        },
        scales: {
          x: {
            type: "linear",
            grid: { display: false },
            border: { display: false },
            ticks: {
              maxTicksLimit: 8,
              maxRotation: 0,
              font: { size: 9 },
              callback: (value) => formatAxisLabel(value, state.range),
            },
          },
          y: {
            beginAtZero: true,
            border: { display: false },
            grid: { color: theme.grid, drawTicks: false },
            ticks: {
              maxTicksLimit: 5,
              padding: 4,
              font: { size: 9 },
              callback: (value) => `${value} ms`,
            },
          },
        },
      },
    });
  }

  function updateOverview(data) {
    const { total, up, down, avg_latency_ms, uptime_pct } = data.overview;

    $("stat-total").textContent = total;
    $("stat-up").textContent = up;
    $("stat-down").textContent = down;
    $("stat-latency").textContent = formatLatency(avg_latency_ms);
    $("stat-uptime").textContent = formatUptime(uptime_pct);

    const clamped =
      uptime_pct == null ? 0 : Math.max(0, Math.min(100, uptime_pct));
    state.gaugeChart.data.datasets[0].data = [clamped, 100 - clamped];
    state.gaugeChart.data.datasets[0].backgroundColor = [
      gaugeColor(uptime_pct),
      theme.grid,
    ];
    state.gaugeChart.update("none");
  }

  function updateLatencyChart(data) {
    state.labels = data.labels || [];

    const xScale = state.latencyChart.options.scales.x;
    xScale.min = state.labels[0];
    xScale.max = state.labels[state.labels.length - 1];
    xScale.ticks.stepSize = TIME_STEP_MS[data.range];

    const datasets = (data.series || [])
      .map((series, index) => {
        const color = rgb(index);
        return {
          label: series.name,
          data: state.labels.map((ms, i) => ({
            x: ms,
            y: series.latency?.[i] ?? null,
          })),
          borderColor: color,
          pointBackgroundColor: color,
          backgroundColor: (ctx) => areaFill(ctx, index),
          fill: "origin",
          spanGaps: false,
        };
      })
      .filter((dataset) => dataset.data.some((pt) => pt.y != null));

    state.latencyChart.data.datasets = datasets;
    state.latencyChart.update("none");
    $("latency-empty").hidden = datasets.length > 0;
  }

  function buildBeats(server, series) {
    const container = el("div", "beats");
    container.setAttribute("role", "img");
    container.setAttribute("aria-label", `Uptime history for ${server.name}`);

    const frag = document.createDocumentFragment();
    state.labels.forEach((ms, i) => {
      const status = beatStatus(series?.uptime?.[i] ?? null);
      const beat = el("span", `beat ${status}`);
      beat.title = `${new Date(ms).toLocaleString()} — ${BEAT_LABELS[status]}`;
      frag.append(beat);
    });

    container.append(frag);
    return container;
  }

  function buildHeartbeatRow(server, series) {
    const row = el("div", "heartbeat-row");

    const info = el("div", "server-info");
    const checkLabel = server.last_check_ms
      ? timeAgo(server.last_check_ms)
      : "no checks yet";
    info.append(
      el("span", "server-name", server.name),
      el("span", "server-meta", `${server.host} | ${checkLabel}`),
    );

    const reading = el("div", "server-reading");
    const badge = el("span", `badge ${server.status}`);
    if (server.error) badge.title = server.error;
    badge.append(
      el("span", "dot"),
      document.createTextNode(statusText(server.status)),
    );

    reading.append(
      el("span", "latency", formatLatency(server.latency_ms)),
      badge,
    );

    row.append(info, buildBeats(server, series), reading);
    return row;
  }

  function updateHeartbeat(data) {
    const container = $("heartbeat");
    const servers = data.servers || [];

    if (!servers.length) {
      container.replaceChildren(el("p", "empty", "No servers configured."));
      return;
    }

    const seriesMap = new Map((data.series || []).map((s) => [s.name, s]));
    const rows = servers.map((server) =>
      buildHeartbeatRow(server, seriesMap.get(server.name)),
    );
    container.replaceChildren(...rows);
  }

  const world = (() => {
    const MIN_ZOOM = 1;
    const MAX_ZOOM = 8;
    const AUTO_PING_INTERVAL_MS = 2600;
    const COLORS = {
      hub: "#38bdf8",
      out: "#38bdf8",
      up: "#10b981",
      degraded: "#f59e0b",
      down: "#ef4444",
      pending: "#94a3b8",
      surface: "#181c25",
      text: "#e2e8f0",
      muted: "#94a3b8",
      landFill: "rgba(148, 163, 184, 0.14)",
      landStroke: "rgba(148, 163, 184, 0.28)",
      borderStroke: "rgba(148, 163, 184, 0.12)",
      gridLine: "rgba(148, 163, 184, 0.08)",
    };

    const g = {
      canvas: null,
      ctx: null,
      stage: null,
      tooltip: null,
      empty: null,
      meta: null,
      toggleBtn: null,
      pingBtn: null,
      zoomInBtn: null,
      zoomOutBtn: null,
      zoomResetBtn: null,
      width: 0,
      height: 0,
      dpr: 1,
      zoom: 1,
      panX: 0,
      panY: 0,
      isDragging: false,
      dragMoved: false,
      dragStartX: 0,
      dragStartY: 0,
      panStartX: 0,
      panStartY: 0,
      countriesGeo: null,
      bordersMesh: null,
      graticule: typeof d3 !== "undefined" ? d3.geoGraticule10() : null,
      projection: null,
      hubX: 0,
      hubY: 0,
      nodes: [],
      packets: [],
      ripples: [],
      hoveredTarget: null,
      rafId: 0,
      lastFrame: 0,
      autoTimer: 0,
      paused: false,
      offscreen: false,
      reducedMotion: false,
    };

    function syncThemeColors() {
      const styles = getComputedStyle(document.documentElement);
      const read = (prop, fallback) =>
        styles.getPropertyValue(prop).trim() || fallback;
      COLORS.surface = read("--pico-card-background-color", COLORS.surface);
      COLORS.text = read("--pico-color", COLORS.text);
      COLORS.muted = read("--pico-muted-color", COLORS.muted);
      const isDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
      COLORS.landFill = isDark
        ? "rgba(148, 163, 184, 0.15)"
        : "rgba(100, 116, 139, 0.15)";
      COLORS.landStroke = isDark
        ? "rgba(148, 163, 184, 0.30)"
        : "rgba(100, 116, 139, 0.32)";
      COLORS.borderStroke = isDark
        ? "rgba(148, 163, 184, 0.12)"
        : "rgba(100, 116, 139, 0.14)";
      COLORS.gridLine = isDark
        ? "rgba(148, 163, 184, 0.07)"
        : "rgba(100, 116, 139, 0.10)";
    }

    function updateProjection() {
      if (!g.width || !g.height || typeof d3 === "undefined") return;
      const fitTarget = g.countriesGeo || { type: "Sphere" };
      const base = d3.geoNaturalEarth1().fitExtent(
        [
          [10, 10],
          [g.width - 10, g.height - 10],
        ],
        fitTarget,
      );

      const baseScale = base.scale();
      const [tx, ty] = base.translate();
      const cx = g.width / 2;
      const cy = g.height / 2;

      g.projection = d3
        .geoNaturalEarth1()
        .scale(baseScale * g.zoom)
        .translate([
          cx + (tx - cx) * g.zoom + g.panX,
          cy + (ty - cy) * g.zoom + g.panY,
        ]);
    }

    function project(lat, lon) {
      if (!g.projection) updateProjection();
      if (!g.projection) return { x: g.width / 2, y: g.height / 2 };
      const pt = g.projection([lon, lat]);
      return pt ? { x: pt[0], y: pt[1] } : { x: g.width / 2, y: g.height / 2 };
    }

    function clampPan() {
      if (g.zoom <= 1) {
        g.panX = 0;
        g.panY = 0;
        return;
      }
      const maxX = (g.width * (g.zoom - 1)) / 2 + 40;
      const maxY = (g.height * (g.zoom - 1)) / 2 + 30;
      g.panX = Math.max(-maxX, Math.min(maxX, g.panX));
      g.panY = Math.max(-maxY, Math.min(maxY, g.panY));
    }

    function syncZoomUI() {
      if (g.zoomResetBtn) {
        g.zoomResetBtn.hidden = g.zoom <= 1.01 && !g.panX && !g.panY;
      }
      if (g.zoomOutBtn) {
        g.zoomOutBtn.disabled = g.zoom <= MIN_ZOOM;
      }
      if (g.zoomInBtn) {
        g.zoomInBtn.disabled = g.zoom >= MAX_ZOOM;
      }
    }

    function applyZoom(
      nextZoom,
      anchorX = g.width / 2,
      anchorY = g.height / 2,
    ) {
      const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
      if (clamped === g.zoom) return;

      const cx = g.width / 2;
      const cy = g.height / 2;
      g.panX = anchorX - cx - ((anchorX - cx - g.panX) / g.zoom) * clamped;
      g.panY = anchorY - cy - ((anchorY - cy - g.panY) / g.zoom) * clamped;
      g.zoom = clamped;
      clampPan();
      syncZoomUI();
      updateProjection();
      layoutNodes();
      updateTooltip();
      draw();
    }

    function resetView() {
      g.zoom = 1;
      g.panX = 0;
      g.panY = 0;
      syncZoomUI();
      updateProjection();
      layoutNodes();
      updateTooltip();
      draw();
    }

    function nodeColor(server) {
      if (server.status === "down") return COLORS.down;
      if (server.status === "up") {
        if (
          server.latency_ms != null &&
          server.latency_ms > LATENCY_THRESHOLD_MS
        ) {
          return COLORS.degraded;
        }
        return COLORS.up;
      }
      return COLORS.pending;
    }

    function travelDuration(server) {
      if (server.latency_ms == null) return 900;
      return Math.max(520, Math.min(1550, 480 + server.latency_ms * 4.5));
    }

    function layoutNodes() {
      if (!g.width || !g.height) {
        g.nodes = [];
        return;
      }

      const hubPt = project(state.hub.lat, state.hub.lon);
      g.hubX = hubPt.x;
      g.hubY = hubPt.y;

      const servers = state.servers;
      if (!servers.length) {
        g.nodes = [];
        return;
      }

      const placed = [];
      g.nodes = servers.map((srv, i) => {
        const hasCoords = srv.lat != null && srv.lon != null;
        const base = hasCoords
          ? project(srv.lat, srv.lon)
          : {
              x:
                g.width / 2 + Math.cos((i / servers.length) * Math.PI * 2) * 80,
              y:
                g.height / 2 +
                Math.sin((i / servers.length) * Math.PI * 2) * 50,
            };

        // Slight deterministic spread when multiple servers sit in the same city/region.
        let x = base.x;
        let y = base.y;
        let overlapCount = 0;
        for (const prev of placed) {
          if (Math.hypot(prev.x - x, prev.y - y) < 11) {
            overlapCount++;
          }
        }
        if (overlapCount > 0) {
          const angle = overlapCount * 2.1;
          const dist = 7 + overlapCount * 2.5;
          x += Math.cos(angle) * dist;
          y += Math.sin(angle) * dist;
        }
        placed.push({ x, y });

        return {
          id: srv.name,
          server: srv,
          x,
          y,
          color: nodeColor(srv),
        };
      });
    }

    function lerpPoint(x1, y1, x2, y2, t) {
      return {
        x: x1 + (x2 - x1) * t,
        y: y1 + (y2 - y1) * t,
      };
    }

    function spawnRipple(x, y, color, maxRadius = 24) {
      g.ripples.push({ x, y, color, r: 4, maxR: maxRadius, alpha: 0.75 });
    }

    function spawnPing(node, delayMs = 0) {
      if (!node || !g.width || !g.height) return;
      g.packets.push({
        nodeId: node.id,
        direction: "out",
        t: 0,
        delay: delayMs,
        duration: travelDuration(node.server),
        color: COLORS.out,
        status: node.server.status,
        returnColor: nodeColor(node.server),
        fizzleAt: node.server.status === "down" ? 0.72 : 1,
      });
    }

    function triggerWave(singleNodeId = null) {
      if (!g.nodes.length) return;
      if (singleNodeId) {
        const target = g.nodes.find((n) => n.id === singleNodeId);
        if (target) {
          spawnRipple(g.hubX, g.hubY, COLORS.hub, 26);
          spawnPing(target, 0);
        }
        return;
      }

      spawnRipple(g.hubX, g.hubY, COLORS.hub, 28);
      g.nodes.forEach((node, idx) => {
        spawnPing(node, idx * 90);
      });
    }

    function resize() {
      if (!g.stage || !g.canvas) return;
      const rect = g.stage.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      g.dpr = Math.min(window.devicePixelRatio || 1, 2);
      g.width = rect.width;
      g.height = rect.height;
      g.canvas.width = Math.round(rect.width * g.dpr);
      g.canvas.height = Math.round(rect.height * g.dpr);
      g.ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);

      updateProjection();
      layoutNodes();
      draw(performance.now());
    }

    function updateTooltip() {
      if (!g.tooltip) return;
      if (g.isDragging) {
        g.tooltip.hidden = true;
        g.canvas.style.cursor = "grabbing";
        return;
      }
      if (g.hoveredTarget === "__hub__") {
        g.canvas.style.cursor = "pointer";
        g.tooltip.replaceChildren(
          el("strong", "", state.hub.name || "Monitor Hub"),
          el("span", "", "Click to ping all nodes"),
        );
        g.tooltip.style.left = `${Math.max(70, Math.min(g.width - 70, g.hubX))}px`;
        g.tooltip.style.top = `${Math.max(46, g.hubY - 14)}px`;
        g.tooltip.hidden = false;
        return;
      }

      const node = g.nodes.find((n) => n.id === g.hoveredTarget);
      if (!node) {
        g.tooltip.hidden = true;
        g.canvas.style.cursor = g.zoom > 1 ? "grab" : "default";
        return;
      }

      const s = node.server;
      g.canvas.style.cursor = "pointer";
      g.tooltip.replaceChildren(
        el("strong", "", s.name),
        el(
          "span",
          "",
          `${s.host} | ${statusText(s.status)} | ${formatLatency(s.latency_ms)} | Click to ping`,
        ),
      );
      g.tooltip.style.left = `${Math.max(70, Math.min(g.width - 70, node.x))}px`;
      g.tooltip.style.top = `${Math.max(46, node.y - 10)}px`;
      g.tooltip.hidden = false;
    }

    function step(dt, now) {
      for (let i = g.packets.length - 1; i >= 0; i--) {
        const p = g.packets[i];
        if (p.delay > 0) {
          p.delay -= dt;
          if (p.delay <= 0 && p.direction === "out") {
            spawnRipple(g.hubX, g.hubY, COLORS.hub, 18);
          }
          continue;
        }

        p.t += dt / p.duration;

        if (p.direction === "out" && p.t >= p.fizzleAt) {
          const node = g.nodes.find((n) => n.id === p.nodeId);
          if (node) {
            if (p.status === "down") {
              const pt = lerpPoint(g.hubX, g.hubY, node.x, node.y, p.fizzleAt);
              spawnRipple(pt.x, pt.y, COLORS.down, 16);
              g.packets.splice(i, 1);
              continue;
            }
            spawnRipple(node.x, node.y, p.returnColor, 20);
            if (p.status === "up") {
              p.direction = "in";
              p.t = 0;
              p.color = p.returnColor;
              continue;
            }
          }
          g.packets.splice(i, 1);
          continue;
        }

        if (p.direction === "in" && p.t >= 1) {
          spawnRipple(g.hubX, g.hubY, p.color, 18);
          g.packets.splice(i, 1);
        }
      }

      for (let i = g.ripples.length - 1; i >= 0; i--) {
        const r = g.ripples[i];
        r.r += dt * 0.045;
        r.alpha = Math.max(0, 0.75 * (1 - r.r / r.maxR));
        if (r.r >= r.maxR) g.ripples.splice(i, 1);
      }

      if (now - g.autoTimer >= AUTO_PING_INTERVAL_MS && g.nodes.length) {
        g.autoTimer = now;
        triggerWave();
      }
    }

    function drawWorldMap(ctx) {
      if (!g.projection || typeof d3 === "undefined") return;
      const path = d3.geoPath(g.projection, ctx);

      ctx.save();
      if (g.graticule) {
        ctx.beginPath();
        path(g.graticule);
        ctx.strokeStyle = COLORS.gridLine;
        ctx.lineWidth = 0.8;
        ctx.stroke();
      }

      if (g.countriesGeo) {
        ctx.beginPath();
        path(g.countriesGeo);
        ctx.fillStyle = COLORS.landFill;
        ctx.fill();
        ctx.strokeStyle = COLORS.landStroke;
        ctx.lineWidth = 0.75;
        ctx.stroke();
      }

      if (g.bordersMesh) {
        ctx.beginPath();
        path(g.bordersMesh);
        ctx.strokeStyle = COLORS.borderStroke;
        ctx.lineWidth = 0.55;
        ctx.stroke();
      }
      ctx.restore();
    }

    function drawPackets(ctx, cx, cy) {
      for (const p of g.packets) {
        if (p.delay > 0) continue;
        const node = g.nodes.find((n) => n.id === p.nodeId);
        if (!node) continue;

        const isOut = p.direction === "out";
        const sx = isOut ? cx : node.x;
        const sy = isOut ? cy : node.y;
        const ex = isOut ? node.x : cx;
        const ey = isOut ? node.y : cy;

        const trailSteps = 10;
        const trailSpan = 0.18;
        ctx.save();
        for (let i = trailSteps; i >= 1; i--) {
          const tt = Math.max(0, p.t - (i / trailSteps) * trailSpan);
          const pt = lerpPoint(sx, sy, ex, ey, tt);
          const ratio = 1 - i / trailSteps;
          ctx.fillStyle = p.color;
          ctx.globalAlpha = ratio * 0.48;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 1.2 + ratio * 2.2, 0, Math.PI * 2);
          ctx.fill();
        }

        const head = lerpPoint(sx, sy, ex, ey, Math.min(1, p.t));
        ctx.globalAlpha = 1;
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 12;
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(head.x, head.y, 3.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    function drawRipples(ctx) {
      ctx.save();
      for (const r of g.ripples) {
        ctx.strokeStyle = r.color;
        ctx.globalAlpha = r.alpha;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(r.x, r.y, r.r, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    function drawHub(ctx, cx, cy) {
      const isHovered = g.hoveredTarget === "__hub__";
      ctx.save();
      const grad = ctx.createRadialGradient(
        cx,
        cy,
        2,
        cx,
        cy,
        isHovered ? 28 : 24,
      );
      grad.addColorStop(
        0,
        isHovered ? "rgba(56, 189, 248, 0.6)" : "rgba(56, 189, 248, 0.42)",
      );
      grad.addColorStop(1, "rgba(56, 189, 248, 0)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, cy, isHovered ? 28 : 24, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = COLORS.surface;
      ctx.strokeStyle = COLORS.hub;
      ctx.lineWidth = isHovered ? 2.5 : 2;
      ctx.beginPath();
      ctx.arc(cx, cy, isHovered ? 11.5 : 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = COLORS.hub;
      ctx.beginPath();
      ctx.arc(cx, cy, 4, 0, Math.PI * 2);
      ctx.fill();

      ctx.font = `600 9px ${Chart.defaults.font.family}`;
      ctx.fillStyle = COLORS.text;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(state.hub.name || "MONITOR HUB", cx, cy + 14);
      ctx.restore();
    }

    function drawNodes(ctx) {
      ctx.save();
      ctx.font = `600 10px ${Chart.defaults.font.family}`;
      const showLabels = g.nodes.length <= 8 || g.zoom >= 2;
      const placedLabels = [];

      for (const node of g.nodes) {
        const isHovered = node.id === g.hoveredTarget;
        const radius = isHovered ? 6.5 : 4.5;

        const glow = ctx.createRadialGradient(
          node.x,
          node.y,
          1,
          node.x,
          node.y,
          14,
        );
        glow.addColorStop(0, node.color);
        glow.addColorStop(1, "rgba(0, 0, 0, 0)");
        ctx.globalAlpha = isHovered ? 0.6 : 0.32;
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(node.x, node.y, 14, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = 1;
        ctx.fillStyle = COLORS.surface;
        ctx.strokeStyle = node.color;
        ctx.lineWidth = isHovered ? 2.2 : 1.7;
        ctx.beginPath();
        ctx.arc(node.x, node.y, radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = node.color;
        ctx.beginPath();
        ctx.arc(node.x, node.y, isHovered ? 2.6 : 2, 0, Math.PI * 2);
        ctx.fill();

        if (showLabels && !isHovered) {
          const isAbove = node.y < g.height / 2;
          const labelY = isAbove ? node.y - 30 : node.y + 12;
          const collides = placedLabels.some(
            (p) => Math.abs(p.x - node.x) < 76 && Math.abs(p.y - labelY) < 24,
          );
          if (!collides) {
            placedLabels.push({ x: node.x, y: labelY });
            ctx.textAlign = "center";
            ctx.textBaseline = "top";
            ctx.fillStyle = COLORS.text;
            ctx.fillText(node.server.name, node.x, labelY);

            ctx.font = `500 9px ${Chart.defaults.font.family}`;
            ctx.fillStyle = COLORS.muted;
            const sub =
              node.server.status === "down"
                ? "DOWN"
                : formatLatency(node.server.latency_ms);
            ctx.fillText(sub, node.x, labelY + 11);
            ctx.font = `600 10px ${Chart.defaults.font.family}`;
          }
        }
      }
      ctx.restore();
    }

    function draw() {
      if (!g.ctx || !g.width || !g.height) return;
      const ctx = g.ctx;

      ctx.clearRect(0, 0, g.width, g.height);
      drawWorldMap(ctx);
      if (!g.nodes.length) return;

      drawRipples(ctx);
      drawPackets(ctx, g.hubX, g.hubY);
      drawHub(ctx, g.hubX, g.hubY);
      drawNodes(ctx);
    }

    function frame(now) {
      if (!g.lastFrame) g.lastFrame = now;
      const dt = Math.min(50, now - g.lastFrame);
      g.lastFrame = now;

      if (!g.paused && !g.offscreen && !document.hidden) {
        step(dt, now);
      }
      draw(now);

      if (!g.paused && !g.offscreen && !document.hidden) {
        g.rafId = requestAnimationFrame(frame);
      } else {
        g.rafId = 0;
      }
    }

    function syncLoop() {
      const shouldRun = !g.paused && !g.offscreen && !document.hidden;
      if (shouldRun && !g.rafId) {
        g.lastFrame = performance.now();
        g.rafId = requestAnimationFrame(frame);
      } else if (!shouldRun && g.rafId) {
        cancelAnimationFrame(g.rafId);
        g.rafId = 0;
        draw(performance.now());
      }
    }

    function setPaused(nextPaused) {
      g.paused = nextPaused;
      if (g.toggleBtn) {
        g.toggleBtn.textContent = g.paused ? "Play" : "Pause";
      }
      syncLoop();
    }

    function findHitAt(clientX, clientY) {
      const rect = g.canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      if (Math.hypot(x - g.hubX, y - g.hubY) <= 18) {
        return "__hub__";
      }
      let closest = null;
      let bestDist = 16;
      for (const n of g.nodes) {
        const d = Math.hypot(n.x - x, n.y - y);
        if (d < bestDist) {
          bestDist = d;
          closest = n.id;
        }
      }
      return closest;
    }

    function bindVisibility() {
      if ("contentVisibility" in document.documentElement.style) {
        g.stage.addEventListener(
          "contentvisibilityautostatechange",
          (event) => {
            g.offscreen = event.skipped;
            syncLoop();
          },
        );
      } else if ("IntersectionObserver" in window) {
        const observer = new IntersectionObserver(
          (entries) => {
            g.offscreen = !entries[0]?.isIntersecting;
            syncLoop();
          },
          { rootMargin: "150px" },
        );
        observer.observe(g.stage);
      }

      document.addEventListener("visibilitychange", syncLoop);
    }

    function init() {
      g.canvas = $("world-canvas");
      g.stage = $("world-stage");
      g.tooltip = $("world-tooltip");
      g.empty = $("world-empty");
      g.meta = $("world-meta");
      g.toggleBtn = $("world-toggle-btn");
      g.pingBtn = $("world-ping-btn");
      g.zoomInBtn = $("world-zoom-in");
      g.zoomOutBtn = $("world-zoom-out");
      g.zoomResetBtn = $("world-zoom-reset");
      if (!g.canvas || !g.stage) return;

      g.ctx = g.canvas.getContext("2d");
      syncThemeColors();
      syncZoomUI();

      const schemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
      schemeQuery.addEventListener("change", () => {
        syncThemeColors();
        draw(performance.now());
      });

      const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
      g.reducedMotion = motionQuery.matches;
      motionQuery.addEventListener("change", (event) => {
        g.reducedMotion = event.matches;
        if (g.reducedMotion) setPaused(true);
      });

      g.toggleBtn?.addEventListener("click", () => setPaused(!g.paused));
      g.pingBtn?.addEventListener("click", () => {
        if (g.paused) setPaused(false);
        g.autoTimer = performance.now();
        triggerWave();
      });
      g.zoomInBtn?.addEventListener("click", () => applyZoom(g.zoom * 1.5));
      g.zoomOutBtn?.addEventListener("click", () => applyZoom(g.zoom / 1.5));
      g.zoomResetBtn?.addEventListener("click", resetView);

      g.canvas.addEventListener(
        "wheel",
        (event) => {
          event.preventDefault();
          const rect = g.canvas.getBoundingClientRect();
          const anchorX = event.clientX - rect.left;
          const anchorY = event.clientY - rect.top;
          const factor = event.deltaY < 0 ? 1.2 : 1 / 1.2;
          applyZoom(g.zoom * factor, anchorX, anchorY);
        },
        { passive: false },
      );

      g.canvas.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        g.isDragging = true;
        g.dragMoved = false;
        g.dragStartX = event.clientX;
        g.dragStartY = event.clientY;
        g.panStartX = g.panX;
        g.panStartY = g.panY;
        g.canvas.setPointerCapture(event.pointerId);
      });

      g.canvas.addEventListener("pointermove", (event) => {
        if (g.isDragging) {
          const dx = event.clientX - g.dragStartX;
          const dy = event.clientY - g.dragStartY;
          if (Math.hypot(dx, dy) > 4) g.dragMoved = true;
          if (g.dragMoved && g.zoom > 1) {
            g.panX = g.panStartX + dx;
            g.panY = g.panStartY + dy;
            clampPan();
            syncZoomUI();
            updateProjection();
            layoutNodes();
            updateTooltip();
            draw();
          }
          return;
        }

        const nextTarget = findHitAt(event.clientX, event.clientY);
        if (nextTarget !== g.hoveredTarget) {
          g.hoveredTarget = nextTarget;
          updateTooltip();
          if (g.paused) draw(performance.now());
        }
      });

      const endDrag = () => {
        if (!g.isDragging) return;
        g.isDragging = false;
        updateTooltip();
      };
      g.canvas.addEventListener("pointerup", endDrag);
      g.canvas.addEventListener("pointercancel", endDrag);

      g.canvas.addEventListener("mouseleave", () => {
        g.isDragging = false;
        if (g.hoveredTarget !== null) {
          g.hoveredTarget = null;
          updateTooltip();
          if (g.paused) draw(performance.now());
        }
      });

      g.canvas.addEventListener("click", (event) => {
        if (g.dragMoved) {
          g.dragMoved = false;
          return;
        }
        const hit = findHitAt(event.clientX, event.clientY);
        if (!hit) return;
        if (g.paused) setPaused(false);
        if (hit === "__hub__") {
          g.autoTimer = performance.now();
          triggerWave();
        } else {
          triggerWave(hit);
        }
      });

      new ResizeObserver(resize).observe(g.stage);
      bindVisibility();
      loadAtlas();
      resize();
      setPaused(g.reducedMotion);
    }

    async function loadAtlas() {
      if (typeof topojson === "undefined" || typeof d3 === "undefined") return;
      try {
        const res = await fetch("/static/vendor/countries-110m.json");
        if (!res.ok) return;
        const topology = await res.json();
        const countries = topojson.feature(
          topology,
          topology.objects.countries,
        );
        countries.features = countries.features.filter((f) => f.id !== "010");
        g.countriesGeo = countries;
        g.bordersMesh = topojson.mesh(
          topology,
          topology.objects.countries,
          (a, b) => a !== b && a.id !== "010" && b.id !== "010",
        );
        updateProjection();
        layoutNodes();
        draw();
      } catch (err) {
        console.warn("world atlas load failed:", err);
      }
    }

    function update(servers) {
      g.empty.hidden = servers.length > 0;
      const upCount = servers.filter((s) => s.status === "up").length;
      if (g.meta) {
        g.meta.textContent = servers.length
          ? `${upCount}/${servers.length} nodes reachable`
          : "2-way ping topology";
      }
      layoutNodes();
      updateTooltip();
      if (!g.paused && !g.offscreen && !document.hidden) {
        g.autoTimer = performance.now();
        triggerWave();
      } else {
        draw(performance.now());
      }
    }

    return { init, update };
  })();

  function render(data) {
    if (data.hub) state.hub = data.hub;
    state.servers = data.servers || [];
    setRangeLabels(data.range);
    updateOverview(data);
    world.update(state.servers);
    updateLatencyChart(data);
    updateHeartbeat(data);

    const updatedTime = new Date(data.generated_at).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    $("updated").textContent = `Updated ${updatedTime}`;
  }

  async function refresh() {
    if (state.isRefreshing) return;
    state.isRefreshing = true;

    try {
      const url = `/api/dashboard?range=${encodeURIComponent(state.range)}`;
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      render(await res.json());
      setConnection(true);
    } catch (err) {
      console.warn("dashboard refresh failed:", err);
      setConnection(false);
    } finally {
      state.isRefreshing = false;
    }
  }

  function init() {
    applyTheme();
    world.init();
    createGaugeChart();
    createLatencyChart();
    setRangeLabels(state.range);

    $("range").addEventListener("change", (event) => {
      state.range = event.target.value;
      setRangeLabels(state.range);
      refresh();
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refresh();
    });

    refresh();
    setInterval(refresh, REFRESH_MS);
  }

  init();
})();
