/**
 * @fileoverview Unified performance telemetry schema, Chrome trace summarizer,
 * and cross-host (Ubuntu harness vs. Windows SSH host) comparison helpers.
 */

export const PERF_TELEMETRY_SCHEMA_VERSION = 1;

const MAX_SHORT_STR = 96;
const MAX_RENDERER_STR = 160;
const MAX_SUBSYSTEMS = 32;
const MAX_CANVASES = 24;
const MAX_TIMESERIES = 120;
const MAX_TOP_FRAMES = 30;

function perfRound(val, digits = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function perfClampNum(val, min = 0, max = 1e9, digits = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const clamped = Math.max(min, Math.min(max, n));
  return perfRound(clamped, digits);
}

function perfClampInt(val, min = 0, max = 1e9) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function perfCleanStr(val, maxLen = MAX_SHORT_STR) {
  if (val === null || val === undefined) return '';
  let s = String(val).replace(/[\r\n\t]+/g, ' ').trim();
  // Strip any accidental URL query/auth tokens or file paths beyond short labels
  s = s.replace(/https?:\/\/\S+/gi, '[url]').replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+|\b(?:sk-|AIza)[A-Za-z0-9._-]+/gi, '[redacted]');
  if (s.length > maxLen) s = s.slice(0, maxLen);
  return s;
}

function perfPercentile(sorted, q) {
  if (!Array.isArray(sorted) || sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return sorted[idx];
}

/**
 * Computes frame-pacing summary statistics from an array of rAF frame deltas (in ms).
 *
 * @param {number[] | Float32Array | Float64Array} deltasMs
 * @returns {{
 *   frames: number,
 *   avgFrameMs: number,
 *   p50FrameMs: number,
 *   p95FrameMs: number,
 *   p99FrameMs: number,
 *   maxFrameMs: number,
 *   fps: number,
 *   jank16Count: number,
 *   jank33Count: number,
 *   jank50Count: number,
 *   jank100Count: number,
 * }}
 */
export function computeFramePacingSummary(deltasMs) {
  const arr = [];
  if (deltasMs && typeof deltasMs.length === 'number') {
    for (let i = 0; i < deltasMs.length; i += 1) {
      const v = Number(deltasMs[i]);
      if (Number.isFinite(v) && v > 0 && v < 60000) {
        arr.push(v);
      }
    }
  }
  if (arr.length === 0) {
    return {
      frames: 0,
      avgFrameMs: 0,
      p50FrameMs: 0,
      p95FrameMs: 0,
      p99FrameMs: 0,
      maxFrameMs: 0,
      fps: 0,
      jank16Count: 0,
      jank33Count: 0,
      jank50Count: 0,
      jank100Count: 0,
    };
  }
  let sum = 0;
  let jank16 = 0;
  let jank33 = 0;
  let jank50 = 0;
  let jank100 = 0;
  for (let i = 0; i < arr.length; i += 1) {
    const v = arr[i];
    sum += v;
    if (v > 20) jank16 += 1;
    if (v > 33.3) jank33 += 1;
    if (v > 50) jank50 += 1;
    if (v > 100) jank100 += 1;
  }
  arr.sort((a, b) => a - b);
  const avg = sum / arr.length;
  return {
    frames: arr.length,
    avgFrameMs: perfRound(avg, 2),
    p50FrameMs: perfRound(perfPercentile(arr, 0.5), 2),
    p95FrameMs: perfRound(perfPercentile(arr, 0.95), 2),
    p99FrameMs: perfRound(perfPercentile(arr, 0.99), 2),
    maxFrameMs: perfRound(arr[arr.length - 1], 2),
    fps: avg > 0 ? perfRound(1000 / avg, 1) : 0,
    jank16Count: jank16,
    jank33Count: jank33,
    jank50Count: jank50,
    jank100Count: jank100,
  };
}

function normalizeFrameSummary(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    frames: perfClampInt(r.frames),
    avgFrameMs: perfClampNum(r.avgFrameMs, 0, 60000),
    p50FrameMs: perfClampNum(r.p50FrameMs, 0, 60000),
    p95FrameMs: perfClampNum(r.p95FrameMs, 0, 60000),
    p99FrameMs: perfClampNum(r.p99FrameMs, 0, 60000),
    maxFrameMs: perfClampNum(r.maxFrameMs, 0, 60000),
    fps: perfClampNum(r.fps, 0, 1000, 1),
    jank16Count: perfClampInt(r.jank16Count),
    jank33Count: perfClampInt(r.jank33Count),
    jank50Count: perfClampInt(r.jank50Count),
    jank100Count: perfClampInt(r.jank100Count),
  };
}

function normalizeLongTasksSummary(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    count: perfClampInt(r.count ?? r.longTasksCount),
    totalMs: perfClampNum(r.totalMs ?? r.longTasksTotalMs, 0, 1e8),
    maxMs: perfClampNum(r.maxMs ?? r.longTasksMaxMs, 0, 1e8),
  };
}

function normalizeInputBucket(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    count: perfClampInt(r.count),
    p95DurationMs: perfClampNum(r.p95DurationMs, 0, 60000),
    maxDurationMs: perfClampNum(r.maxDurationMs, 0, 60000),
    maxInputDelayMs: perfClampNum(r.maxInputDelayMs, 0, 60000),
    maxProcessingMs: perfClampNum(r.maxProcessingMs, 0, 60000),
    maxPresentationDelayMs: perfClampNum(r.maxPresentationDelayMs, 0, 60000),
  };
}

function normalizeSubsystemEntry(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const count = perfClampInt(r.count);
  const totalMs = perfClampNum(r.totalMs, 0, 1e8);
  const workingCount = perfClampInt(r.workingCount);
  const workingTotalMs = perfClampNum(r.workingTotalMs, 0, 1e8);
  return {
    count,
    totalMs,
    avgMs: count > 0 ? perfRound(totalMs / count, 3) : perfClampNum(r.avgMs, 0, 60000, 3),
    maxMs: perfClampNum(r.maxMs, 0, 60000, 3),
    lastMs: perfClampNum(r.lastMs, 0, 60000, 3),
    workingCount,
    workingTotalMs,
    workingAvgMs:
      workingCount > 0 ? perfRound(workingTotalMs / workingCount, 3) : perfClampNum(r.workingAvgMs, 0, 60000, 3),
    workingMaxMs: perfClampNum(r.workingMaxMs, 0, 60000, 3),
  };
}

function normalizeSubsystemsMap(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const entries = Object.entries(raw).slice(0, MAX_SUBSYSTEMS);
  const out = {};
  for (const [k, v] of entries) {
    const key = perfCleanStr(k, 48);
    if (!key) continue;
    out[key] = normalizeSubsystemEntry(v);
  }
  return out;
}

function normalizeCanvasEntry(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    tag: perfCleanStr(r.tag || r.id || r.className || 'canvas', 48),
    backingWidth: perfClampInt(r.backingWidth, 0, 32768),
    backingHeight: perfClampInt(r.backingHeight, 0, 32768),
    cssWidth: perfClampInt(r.cssWidth, 0, 32768),
    cssHeight: perfClampInt(r.cssHeight, 0, 32768),
    visible: Boolean(r.visible),
  };
}

function normalizeCdpMetrics(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    TaskDuration: perfClampNum(raw.TaskDuration, 0, 1e7),
    ScriptDuration: perfClampNum(raw.ScriptDuration, 0, 1e7),
    LayoutDuration: perfClampNum(raw.LayoutDuration, 0, 1e7),
    RecalcStyleDuration: perfClampNum(raw.RecalcStyleDuration, 0, 1e7),
    LayoutCount: perfClampInt(raw.LayoutCount),
    RecalcStyleCount: perfClampInt(raw.RecalcStyleCount),
    V8CompileDuration: perfClampNum(raw.V8CompileDuration, 0, 1e7),
    NodesEnd: perfClampInt(raw.NodesEnd ?? raw.Nodes),
    JSHeapMB: perfClampNum(raw.JSHeapMB, 0, 65536),
  };
}

function normalizeTraceSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mt = raw.mainThreadMs && typeof raw.mainThreadMs === 'object' ? raw.mainThreadMs : {};
  const cg = raw.compositorAndGpuMs && typeof raw.compositorAndGpuMs === 'object' ? raw.compositorAndGpuMs : {};
  const lf = raw.longFrames && typeof raw.longFrames === 'object' ? raw.longFrames : {};
  const outMain = {};
  for (const k of [
    'EvaluateScript',
    'FunctionCall',
    'Layout',
    'UpdateLayoutTree',
    'Paint',
    'PrePaint',
    'CompositeLayers',
    'Layerize',
    'Commit',
    'FireAnimationFrame',
    'EventDispatch',
    'RunMicrotasks',
    'GC',
    'Other',
  ]) {
    outMain[k] = perfClampNum(mt[k], 0, 1e8);
  }
  const outGpu = {};
  for (const k of ['RasterTask', 'GpuWork', 'SwapBuffers', 'DrawFrame', 'BeginMainFrame', 'CompositorLayers']) {
    outGpu[k] = perfClampNum(cg[k], 0, 1e8);
  }
  return {
    eventCount: perfClampInt(raw.eventCount),
    traceDurationMs: perfClampNum(raw.traceDurationMs, 0, 1e8),
    mainThreadMs: outMain,
    compositorAndGpuMs: outGpu,
    longFrames: {
      totalFrames: perfClampInt(lf.totalFrames),
      over16Ms: perfClampInt(lf.over16Ms),
      over33Ms: perfClampInt(lf.over33Ms),
      over50Ms: perfClampInt(lf.over50Ms),
      maxFrameMs: perfClampNum(lf.maxFrameMs, 0, 60000),
    },
  };
}

/**
 * Normalizes and validates any performance telemetry report into the unified schema,
 * clamping numbers and stripping untrusted strings/URLs/tokens.
 *
 * @param {object} raw
 * @returns {object}
 */
export function normalizePerfTelemetryReport(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const routeRaw = String(r.routeKind || '').trim().toLowerCase();
  const routeKind = routeRaw === 'home' || routeRaw === 'conversation' ? routeRaw : 'other';

  const framePacingRaw = r.framePacing && typeof r.framePacing === 'object' ? r.framePacing : {};
  const longTasksRaw = r.longTasks && typeof r.longTasks === 'object' ? r.longTasks : {};
  const inputLatencyRaw = r.inputLatency && typeof r.inputLatency === 'object' ? r.inputLatency : {};
  const censusRaw = r.census && typeof r.census === 'object' ? r.census : {};

  const canvasesRaw = Array.isArray(censusRaw.canvases)
    ? censusRaw.canvases
    : Array.isArray(r.canvases)
      ? r.canvases
      : [];
  const timeseriesRaw = Array.isArray(r.timeseries) ? r.timeseries : [];
  const topFramesRaw = Array.isArray(r.topFrames) ? r.topFrames : [];

  const workloadsOut = {};
  if (r.workloads && typeof r.workloads === 'object') {
    for (const [k, v] of Object.entries(r.workloads).slice(0, 16)) {
      const wk = perfCleanStr(k, 40);
      if (!wk || !v || typeof v !== 'object') continue;
      workloadsOut[wk] = {
        ...normalizeCdpMetrics(v),
        longTasksCount: perfClampInt(v.longTasksCount ?? v.longTasks?.count),
        longTasksMaxMs: perfClampNum(v.longTasksMaxMs ?? v.longTasks?.maxMs, 0, 60000),
        longTasksTotalMs: perfClampNum(v.longTasksTotalMs ?? v.longTasks?.totalMs, 0, 1e8),
        framePacing: v.framePacing ? normalizeFrameSummary(v.framePacing) : null,
        composerInput: v.composerInput ? normalizeInputBucket(v.composerInput) : null,
      };
    }
  }

  return {
    schemaVersion: PERF_TELEMETRY_SCHEMA_VERSION,
    capturedAt: perfCleanStr(r.capturedAt || new Date().toISOString(), 40),
    receivedAt: r.receivedAt ? perfCleanStr(r.receivedAt, 40) : undefined,
    source: perfCleanStr(r.source || 'unknown', 40),
    captureMode: perfCleanStr(r.captureMode || 'observe', 40),
    hostLabel: perfCleanStr(r.hostLabel || 'unknown', 48),
    platform: perfCleanStr(r.platform || '', 24),
    windowId: perfCleanStr(r.windowId || '', 36),
    isRemoteEndpoint: Boolean(r.isRemoteEndpoint),
    endpointLabel: perfCleanStr(r.endpointLabel || '', 48),
    routeKind,
    agentWorking: Boolean(r.agentWorking),
    durationMs: perfClampNum(r.durationMs, 0, 600000),
    environment: {
      devicePixelRatio: perfClampNum(r.environment?.devicePixelRatio ?? r.devicePixelRatio ?? 1, 0.25, 8, 2),
      viewportWidth: perfClampInt(r.environment?.viewportWidth ?? r.viewport?.w ?? 0, 0, 32768),
      viewportHeight: perfClampInt(r.environment?.viewportHeight ?? r.viewport?.h ?? 0, 0, 32768),
      hardwareConcurrency: perfClampInt(r.environment?.hardwareConcurrency ?? r.hardwareConcurrency ?? 0, 0, 512),
      gpuRenderer: perfCleanStr(r.environment?.gpuRenderer ?? r.gpuRenderer ?? '', MAX_RENDERER_STR),
      prismVersion: perfCleanStr(r.environment?.prismVersion ?? r.prismVersion ?? '', 32),
      motionLevel: perfCleanStr(r.environment?.motionLevel ?? r.motionLevel ?? '', 24),
    },
    framePacing: {
      all: normalizeFrameSummary(framePacingRaw.all ?? framePacingRaw),
      working: normalizeFrameSummary(framePacingRaw.working),
      idle: normalizeFrameSummary(framePacingRaw.idle),
    },
    longTasks: {
      all: normalizeLongTasksSummary(longTasksRaw.all ?? longTasksRaw),
      working: normalizeLongTasksSummary(longTasksRaw.working),
      idle: normalizeLongTasksSummary(longTasksRaw.idle),
    },
    inputLatency: {
      composerAll: normalizeInputBucket(inputLatencyRaw.composerAll ?? inputLatencyRaw.composer),
      composerWorking: normalizeInputBucket(inputLatencyRaw.composerWorking),
      composerIdle: normalizeInputBucket(inputLatencyRaw.composerIdle),
      pointerMaxMs: perfClampNum(inputLatencyRaw.pointerMaxMs, 0, 60000),
      layoutShiftCount: perfClampInt(inputLatencyRaw.layoutShiftCount),
      layoutShiftScore: perfClampNum(inputLatencyRaw.layoutShiftScore, 0, 1000, 4),
    },
    subsystems: normalizeSubsystemsMap(r.subsystems),
    counters: (() => {
      const out = {};
      if (r.counters && typeof r.counters === 'object') {
        for (const [k, v] of Object.entries(r.counters).slice(0, MAX_SUBSYSTEMS)) {
          const ck = perfCleanStr(k, 48);
          if (!ck) continue;
          if (v && typeof v === 'object') {
            out[ck] = {
              count: perfClampInt(v.count),
              workingCount: perfClampInt(v.workingCount),
            };
          } else {
            out[ck] = { count: perfClampInt(v), workingCount: 0 };
          }
        }
      }
      return out;
    })(),
    census: {
      domNodes: perfClampInt(censusRaw.domNodes ?? r.domNodes),
      backdropFilterCount: perfClampInt(censusRaw.backdropFilterCount ?? r.backdropFilterCount),
      activeCanvasMegapixels: perfClampNum(censusRaw.activeCanvasMegapixels, 0, 1000, 3),
      canvases: canvasesRaw.slice(0, MAX_CANVASES).map(normalizeCanvasEntry),
    },
    cdpMetrics: normalizeCdpMetrics(r.cdpMetrics),
    traceSummary: normalizeTraceSummary(r.traceSummary),
    timeseries: timeseriesRaw.slice(0, MAX_TIMESERIES).map((s) => ({
      tSec: perfClampNum(s?.tSec, 0, 3600, 2),
      taskMs: perfClampNum(s?.taskMs, 0, 60000),
      scriptMs: perfClampNum(s?.scriptMs, 0, 60000),
      layoutMs: perfClampNum(s?.layoutMs, 0, 60000),
      recalcStyleMs: perfClampNum(s?.recalcStyleMs, 0, 60000),
      layoutCount: perfClampInt(s?.layoutCount),
      recalcStyleCount: perfClampInt(s?.recalcStyleCount),
      nodes: perfClampInt(s?.nodes),
      jsHeapMB: perfClampNum(s?.jsHeapMB, 0, 65536),
    })),
    topFrames: topFramesRaw.slice(0, MAX_TOP_FRAMES).map((f) => ({
      subsystem: perfCleanStr(f?.subsystem || 'other', 32),
      functionName: perfCleanStr(f?.functionName || '(anonymous)', 64),
      selfMs: perfClampNum(f?.selfMs, 0, 1e8),
      url: perfCleanStr(f?.url || '', 96),
      line: perfClampInt(f?.line, -1, 1e7),
      col: perfClampInt(f?.col, -1, 1e7),
      snippet: perfCleanStr(f?.snippet || '', 140),
    })),
    workloads: workloadsOut,
    sidebarPerf: r.sidebarPerf && typeof r.sidebarPerf === 'object' ? {
      fetchCount: perfClampInt(r.sidebarPerf.fetchCount),
      lastFetchMs: perfClampNum(r.sidebarPerf.lastFetchMs, 0, 60000),
      maxFetchMs: perfClampNum(r.sidebarPerf.maxFetchMs, 0, 60000),
      renderCount: perfClampInt(r.sidebarPerf.renderCount),
      lastRenderMs: perfClampNum(r.sidebarPerf.lastRenderMs, 0, 60000),
      maxRenderMs: perfClampNum(r.sidebarPerf.maxRenderMs, 0, 60000),
    } : null,
  };
}

/**
 * Summarizes Chrome DevTools trace events (`Tracing.dataCollected` chunks) into
 * main-thread, compositor/GPU, and frame-duration buckets.
 *
 * @param {Array<object>} events
 * @returns {object}
 */
export function summarizeChromeTraceEvents(events) {
  const list = Array.isArray(events) ? events : [];
  const mainThreadNames = new Set();
  const threadNames = new Map();
  let minTsUs = Infinity;
  let maxTsUs = -Infinity;

  for (let i = 0; i < list.length; i += 1) {
    const ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    const ts = Number(ev.ts);
    if (Number.isFinite(ts) && ts > 0) {
      if (ts < minTsUs) minTsUs = ts;
      const end = ts + Math.max(0, Number(ev.dur || 0));
      if (end > maxTsUs) maxTsUs = end;
    }
    if (ev.ph === 'M' && ev.name === 'thread_name' && ev.args?.name) {
      const key = `${ev.pid}:${ev.tid}`;
      const tName = String(ev.args.name);
      threadNames.set(key, tName);
      if (tName === 'CrRendererMain') {
        mainThreadNames.add(key);
      }
    }
  }

  const mainThreadUs = {
    EvaluateScript: 0,
    FunctionCall: 0,
    Layout: 0,
    UpdateLayoutTree: 0,
    Paint: 0,
    PrePaint: 0,
    CompositeLayers: 0,
    Layerize: 0,
    Commit: 0,
    FireAnimationFrame: 0,
    EventDispatch: 0,
    RunMicrotasks: 0,
    GC: 0,
    Other: 0,
  };
  const compositorAndGpuUs = {
    RasterTask: 0,
    GpuWork: 0,
    SwapBuffers: 0,
    DrawFrame: 0,
    BeginMainFrame: 0,
    CompositorLayers: 0,
  };
  const frameDurationsMs = [];
  const openBegins = new Map();

  const classifyMainName = (name) => {
    if (name === 'EvaluateScript' || name === 'v8.compile') return 'EvaluateScript';
    if (name === 'FunctionCall' || name === 'V8.Execute') return 'FunctionCall';
    if (name === 'Layout') return 'Layout';
    if (name === 'UpdateLayoutTree' || name === 'ScheduleStyleRecalculation') return 'UpdateLayoutTree';
    if (name === 'Paint' || name === 'PaintImage') return 'Paint';
    if (name === 'PrePaint') return 'PrePaint';
    if (name === 'CompositeLayers') return 'CompositeLayers';
    if (name === 'Layerize') return 'Layerize';
    if (name === 'Commit') return 'Commit';
    if (name === 'FireAnimationFrame') return 'FireAnimationFrame';
    if (name === 'EventDispatch') return 'EventDispatch';
    if (name === 'RunMicrotasks') return 'RunMicrotasks';
    if (/^(?:MinorGC|MajorGC|V8\.GC|BlinkGC|ThreadState::performIdleLazySweep)/i.test(name)) return 'GC';
    return null;
  };

  for (let i = 0; i < list.length; i += 1) {
    const ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    let durUs = 0;
    if (ev.ph === 'X') {
      durUs = Math.max(0, Number(ev.dur || 0));
    } else if (ev.ph === 'B') {
      const bKey = `${ev.pid}:${ev.tid}:${ev.name}`;
      let stack = openBegins.get(bKey);
      if (!stack) {
        stack = [];
        openBegins.set(bKey, stack);
      }
      stack.push(Number(ev.ts || 0));
      continue;
    } else if (ev.ph === 'E') {
      const bKey = `${ev.pid}:${ev.tid}:${ev.name}`;
      const stack = openBegins.get(bKey);
      if (!stack || stack.length === 0) continue;
      const startTs = stack.pop();
      durUs = Math.max(0, Number(ev.ts || 0) - startTs);
    } else {
      continue;
    }

    const name = String(ev.name || '');
    const tKey = `${ev.pid}:${ev.tid}`;
    const tName = threadNames.get(tKey) || '';
    const isMain = mainThreadNames.size > 0 ? mainThreadNames.has(tKey) : tName === 'CrRendererMain' || !tName;

    if (name === 'BeginFrame' || name === 'DrawFrame' || name === 'PipelineReporter') {
      if (durUs > 0 && durUs < 5000000 && (name === 'DrawFrame' || name === 'PipelineReporter')) {
        frameDurationsMs.push(durUs / 1000);
      }
    }

    if (isMain) {
      const bucket = classifyMainName(name);
      if (bucket) {
        mainThreadUs[bucket] += durUs;
      } else if (name === 'RunTask' || name === 'ThreadControllerImpl::RunTask') {
        // Skip outer RunTask wrappers so we don't double-count child slices
      } else if (/devtools\.timeline|v8\.execute|blink/i.test(String(ev.cat || ''))) {
        mainThreadUs.Other += durUs;
      }
    } else {
      if (name === 'RasterTask' || /Raster/i.test(name)) {
        compositorAndGpuUs.RasterTask += durUs;
      } else if (/SwapBuffers/i.test(name)) {
        compositorAndGpuUs.SwapBuffers += durUs;
      } else if (name === 'DrawFrame') {
        compositorAndGpuUs.DrawFrame += durUs;
      } else if (/BeginMainFrame/i.test(name)) {
        compositorAndGpuUs.BeginMainFrame += durUs;
      } else if (name === 'CompositeLayers') {
        compositorAndGpuUs.CompositorLayers += durUs;
      } else if (/gpu|viz|gl/i.test(String(ev.cat || '')) || /CrGpuMain/i.test(tName)) {
        compositorAndGpuUs.GpuWork += durUs;
      }
    }
  }

  const mainThreadMs = {};
  for (const [k, us] of Object.entries(mainThreadUs)) {
    mainThreadMs[k] = perfRound(us / 1000, 2);
  }
  const compositorAndGpuMs = {};
  for (const [k, us] of Object.entries(compositorAndGpuUs)) {
    compositorAndGpuMs[k] = perfRound(us / 1000, 2);
  }

  let over16Ms = 0;
  let over33Ms = 0;
  let over50Ms = 0;
  let maxFrameMs = 0;
  for (const ms of frameDurationsMs) {
    if (ms > 16.7) over16Ms += 1;
    if (ms > 33.3) over33Ms += 1;
    if (ms > 50) over50Ms += 1;
    if (ms > maxFrameMs) maxFrameMs = ms;
  }

  return normalizeTraceSummary({
    eventCount: list.length,
    traceDurationMs: Number.isFinite(minTsUs) && maxTsUs >= minTsUs ? (maxTsUs - minTsUs) / 1000 : 0,
    mainThreadMs,
    compositorAndGpuMs,
    longFrames: {
      totalFrames: frameDurationsMs.length,
      over16Ms,
      over33Ms,
      over50Ms,
      maxFrameMs,
    },
  });
}

function buildMetricDeltaRow(label, baseVal, targetVal, unit = 'ms', lowerIsBetter = true) {
  const b = Number(baseVal || 0);
  const t = Number(targetVal || 0);
  const delta = perfRound(t - b, 2);
  const ratio = b > 0 ? perfRound(t / b, 2) : t > 0 ? Infinity : 1;
  return {
    metric: label,
    unit,
    baseline: perfRound(b, 2),
    target: perfRound(t, 2),
    delta,
    ratio: Number.isFinite(ratio) ? ratio : null,
    regressed: lowerIsBetter ? t > b * 1.15 && delta > 0.5 : t < b * 0.85,
  };
}

/**
 * Compares two normalized performance reports (e.g., Ubuntu harness vs. Windows SSH host).
 *
 * @param {object} baselineRaw
 * @param {object} targetRaw
 * @returns {object}
 */
export function comparePerfTelemetryReports(baselineRaw, targetRaw) {
  const base = normalizePerfTelemetryReport(baselineRaw);
  const target = normalizePerfTelemetryReport(targetRaw);

  const rows = [
    buildMetricDeltaRow('fps (all)', base.framePacing.all.fps, target.framePacing.all.fps, 'fps', false),
    buildMetricDeltaRow('frame p95 (all)', base.framePacing.all.p95FrameMs, target.framePacing.all.p95FrameMs),
    buildMetricDeltaRow('frame max (all)', base.framePacing.all.maxFrameMs, target.framePacing.all.maxFrameMs),
    buildMetricDeltaRow('frame p95 (working)', base.framePacing.working.p95FrameMs, target.framePacing.working.p95FrameMs),
    buildMetricDeltaRow('jank >33ms count', base.framePacing.all.jank33Count, target.framePacing.all.jank33Count, 'cnt', true),
    buildMetricDeltaRow('composer input p95', base.inputLatency.composerAll.p95DurationMs, target.inputLatency.composerAll.p95DurationMs),
    buildMetricDeltaRow('composer input max (working)', base.inputLatency.composerWorking.maxDurationMs, target.inputLatency.composerWorking.maxDurationMs),
    buildMetricDeltaRow('composer input delay max', base.inputLatency.composerAll.maxInputDelayMs, target.inputLatency.composerAll.maxInputDelayMs),
    buildMetricDeltaRow('longTasks count', base.longTasks.all.count, target.longTasks.all.count, 'cnt', true),
    buildMetricDeltaRow('longTasks max', base.longTasks.all.maxMs, target.longTasks.all.maxMs),
    buildMetricDeltaRow('longTasks total (working)', base.longTasks.working.totalMs, target.longTasks.working.totalMs),
    buildMetricDeltaRow('DOM nodes', base.census.domNodes, target.census.domNodes, 'cnt', true),
    buildMetricDeltaRow('backdrop-filter count', base.census.backdropFilterCount, target.census.backdropFilterCount, 'cnt', true),
    buildMetricDeltaRow('active canvas MP', base.census.activeCanvasMegapixels, target.census.activeCanvasMegapixels, 'MP', true),
  ];

  if (base.cdpMetrics || target.cdpMetrics) {
    rows.push(
      buildMetricDeltaRow('CDP ScriptDuration', base.cdpMetrics?.ScriptDuration, target.cdpMetrics?.ScriptDuration),
      buildMetricDeltaRow('CDP LayoutDuration', base.cdpMetrics?.LayoutDuration, target.cdpMetrics?.LayoutDuration),
      buildMetricDeltaRow('CDP RecalcStyleDuration', base.cdpMetrics?.RecalcStyleDuration, target.cdpMetrics?.RecalcStyleDuration),
      buildMetricDeltaRow('CDP JSHeapMB', base.cdpMetrics?.JSHeapMB, target.cdpMetrics?.JSHeapMB, 'MB', true)
    );
  }

  if (base.traceSummary || target.traceSummary) {
    for (const k of ['Layout', 'UpdateLayoutTree', 'Paint', 'CompositeLayers', 'FireAnimationFrame', 'EvaluateScript', 'GC']) {
      rows.push(
        buildMetricDeltaRow(
          `Trace ${k}`,
          base.traceSummary?.mainThreadMs?.[k],
          target.traceSummary?.mainThreadMs?.[k]
        )
      );
    }
    rows.push(
      buildMetricDeltaRow('Trace RasterTask', base.traceSummary?.compositorAndGpuMs?.RasterTask, target.traceSummary?.compositorAndGpuMs?.RasterTask),
      buildMetricDeltaRow('Trace GpuWork', base.traceSummary?.compositorAndGpuMs?.GpuWork, target.traceSummary?.compositorAndGpuMs?.GpuWork)
    );
  }

  const subsystemNames = new Set([
    ...Object.keys(base.subsystems || {}),
    ...Object.keys(target.subsystems || {}),
  ]);
  const subsystemDeltas = [];
  for (const name of subsystemNames) {
    const b = base.subsystems?.[name] || {};
    const t = target.subsystems?.[name] || {};
    subsystemDeltas.push({
      subsystem: name,
      baselineAvgMs: perfRound(b.avgMs || 0, 3),
      targetAvgMs: perfRound(t.avgMs || 0, 3),
      baselineMaxMs: perfRound(b.maxMs || 0, 3),
      targetMaxMs: perfRound(t.maxMs || 0, 3),
      baselineTotalMs: perfRound(b.totalMs || 0, 2),
      targetTotalMs: perfRound(t.totalMs || 0, 2),
      workingTargetAvgMs: perfRound(t.workingAvgMs || 0, 3),
      workingTargetMaxMs: perfRound(t.workingMaxMs || 0, 3),
    });
  }
  subsystemDeltas.sort((a, b) => b.targetTotalMs - a.targetTotalMs);

  return {
    schemaVersion: PERF_TELEMETRY_SCHEMA_VERSION,
    baseline: {
      source: base.source,
      hostLabel: base.hostLabel,
      platform: base.platform,
      routeKind: base.routeKind,
      gpuRenderer: base.environment.gpuRenderer,
      dpr: base.environment.devicePixelRatio,
    },
    target: {
      source: target.source,
      hostLabel: target.hostLabel,
      platform: target.platform,
      routeKind: target.routeKind,
      gpuRenderer: target.environment.gpuRenderer,
      dpr: target.environment.devicePixelRatio,
    },
    metrics: rows,
    subsystems: subsystemDeltas,
  };
}

/**
 * Formats a `comparePerfTelemetryReports()` output as a clean fixed-width terminal table.
 *
 * @param {object} comparison
 * @returns {string}
 */
export function formatPerfComparisonTable(comparison) {
  const c = comparison || {};
  const pad = (s, w, right = false) => {
    const str = String(s ?? '');
    if (str.length >= w) return str.slice(0, w);
    const fill = ' '.repeat(w - str.length);
    return right ? fill + str : str + fill;
  };
  const lines = [];
  lines.push(
    `=== PERF COMPARISON: ${c.baseline?.hostLabel || 'baseline'} (${c.baseline?.platform || '?'}) vs ${c.target?.hostLabel || 'target'} (${c.target?.platform || '?'}) ===`
  );
  lines.push(
    `GPU: "${c.baseline?.gpuRenderer || 'n/a'}" (dpr=${c.baseline?.dpr || 1}) vs "${c.target?.gpuRenderer || 'n/a'}" (dpr=${c.target?.dpr || 1})`
  );
  lines.push(
    `${pad('Metric', 30)} | ${pad('Baseline', 10, true)} | ${pad('Target', 10, true)} | ${pad('Delta', 10, true)} | ${pad('Ratio', 7, true)}`
  );
  lines.push('-'.repeat(78));
  for (const r of c.metrics || []) {
    const sign = r.delta > 0 ? '+' : '';
    const ratioStr = r.ratio !== null && r.ratio !== undefined ? `${r.ratio}x` : 'n/a';
    const flag = r.regressed ? ' !' : '';
    lines.push(
      `${pad(r.metric, 30)} | ${pad(`${r.baseline}${r.unit}`, 10, true)} | ${pad(`${r.target}${r.unit}`, 10, true)} | ${pad(`${sign}${r.delta}`, 10, true)} | ${pad(ratioStr, 7, true)}${flag}`
    );
  }
  if (Array.isArray(c.subsystems) && c.subsystems.length > 0) {
    lines.push('');
    lines.push('--- Subsystems (sorted by Target totalMs) ---');
    lines.push(
      `${pad('Subsystem', 28)} | ${pad('Base avg/max', 16, true)} | ${pad('Tgt avg/max', 16, true)} | ${pad('Tgt total', 10, true)}`
    );
    lines.push('-'.repeat(78));
    for (const s of c.subsystems.slice(0, 16)) {
      lines.push(
        `${pad(s.subsystem, 28)} | ${pad(`${s.baselineAvgMs}/${s.baselineMaxMs}`, 16, true)} | ${pad(`${s.targetAvgMs}/${s.targetMaxMs}`, 16, true)} | ${pad(`${s.targetTotalMs}ms`, 10, true)}`
      );
    }
  }
  return lines.join('\n');
}
