/* Ported / adapted for antigravity-usage-monitor (GPL-3.0-only).
 * Ultra-low-overhead in-page performance telemetry probe (__agPerfProbe).
 */
(function (root) {
  'use strict';
  const G = root || (typeof globalThis !== 'undefined' ? globalThis : window);
  if (!G) return;

  try { G.__agPerfProbe?.destroy?.(); } catch {}

  const D = typeof document !== 'undefined' ? document : null;
  const W = typeof window !== 'undefined' ? window : G;
  const M = Math;
  const hasPerf = typeof performance !== 'undefined' && typeof performance.now === 'function';
  const nowMs = () => (hasPerf ? performance.now() : Date.now());
  const round2 = (v) => (Number.isFinite(v) ? M.round(v * 100) / 100 : 0);
  const round3 = (v) => (Number.isFinite(v) ? M.round(v * 1000) / 1000 : 0);

  const MAX_FRAME_SAMPLES = 240;
  const MAX_EVENT_SAMPLES = 64;
  const AUTO_BURST_MS = 1600;
  const AUTO_BURST_COOLDOWN_MS = 4000;
  const AUTO_REPORT_INTERVAL_MS = 15000;
  const MIN_PUSH_GAP_MS = 10000;

  let destroyed = false;
  let agentWorkingFlag = false;
  let agentWorkingCheckedAt = 0;
  let cachedRouteKind = '';
  let cachedRouteCheckedAt = 0;
  let cachedGpuRenderer = null;
  let cachedCensus = null;
  let cachedCensusAt = 0;

  const workingFrames = new Float32Array(MAX_FRAME_SAMPLES);
  let workingFrameLen = 0;
  let workingFrameIdx = 0;

  const idleFrames = new Float32Array(MAX_FRAME_SAMPLES);
  let idleFrameLen = 0;
  let idleFrameIdx = 0;

  const allFrames = new Float32Array(MAX_FRAME_SAMPLES);
  let allFrameLen = 0;
  let allFrameIdx = 0;

  const longTasks = {
    all: { count: 0, totalMs: 0, maxMs: 0 },
    working: { count: 0, totalMs: 0, maxMs: 0 },
    idle: { count: 0, totalMs: 0, maxMs: 0 },
  };

  function makeEventBucket() {
    return {
      count: 0,
      maxDurationMs: 0,
      maxInputDelayMs: 0,
      maxProcessingMs: 0,
      maxPresentationDelayMs: 0,
      durations: new Float32Array(MAX_EVENT_SAMPLES),
      durLen: 0,
      durIdx: 0,
    };
  }

  const composerEvents = {
    all: makeEventBucket(),
    working: makeEventBucket(),
    idle: makeEventBucket(),
  };
  let pointerMaxMs = 0;
  let layoutShiftCount = 0;
  let layoutShiftScore = 0;

  const spans = Object.create(null);
  const counters = Object.create(null);

  let burstRaf = 0;
  let burstLastTs = 0;
  let burstEndAt = 0;
  let lastAutoBurstAt = 0;

  let reportTimer = 0;
  let postBurstTimer = 0;
  let lastPushAt = 0;
  let windowSessionId = `win_${Date.now().toString(36)}_${M.random().toString(36).slice(2, 7)}`;

  let ltObserver = null;
  let evObserver = null;
  let lsObserver = null;

  function isAgentWorking() {
    const t = nowMs();
    if (t - agentWorkingCheckedAt < 200) return agentWorkingFlag;
    agentWorkingCheckedAt = t;
    const stateFlag = G.__agPerfProbeState?.agentWorking;
    if (typeof stateFlag === 'boolean') {
      agentWorkingFlag = stateFlag;
      return agentWorkingFlag;
    }
    if (D?.querySelector) {
      agentWorkingFlag = Boolean(
        D.querySelector('[data-ag-sp-running="1"], [data-ag-cs-row-running="1"], [data-ag-cs-thought-streaming="1"]')
      );
    }
    return agentWorkingFlag;
  }

  function setAgentWorking(val) {
    const next = Boolean(val);
    const prev = agentWorkingFlag;
    agentWorkingFlag = next;
    agentWorkingCheckedAt = nowMs();
    if (!G.__agPerfProbeState || typeof G.__agPerfProbeState !== 'object') {
      G.__agPerfProbeState = {};
    }
    G.__agPerfProbeState.agentWorking = next;
    if (!prev && next) {
      maybeAutoBurst('agent-working');
    } else if (prev && !next && !destroyed) {
      schedulePostBurstPush();
    }
  }

  function pushRing(buf, len, idx, maxLen, val) {
    buf[idx] = val;
    const nextIdx = (idx + 1) % maxLen;
    const nextLen = len < maxLen ? len + 1 : maxLen;
    return [nextLen, nextIdx];
  }

  function summarizeRingFrames(buf, len) {
    if (len <= 0) {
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
    const vals = [];
    let sum = 0;
    let j16 = 0;
    let j33 = 0;
    let j50 = 0;
    let j100 = 0;
    for (let i = 0; i < len; i += 1) {
      const v = buf[i];
      if (v > 0 && v < 60000) {
        vals.push(v);
        sum += v;
        if (v > 20) j16 += 1;
        if (v > 33.3) j33 += 1;
        if (v > 50) j50 += 1;
        if (v > 100) j100 += 1;
      }
    }
    if (vals.length === 0) {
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
    vals.sort((a, b) => a - b);
    const avg = sum / vals.length;
    const pct = (q) => vals[M.min(vals.length - 1, M.max(0, M.floor((vals.length - 1) * q)))];
    return {
      frames: vals.length,
      avgFrameMs: round2(avg),
      p50FrameMs: round2(pct(0.5)),
      p95FrameMs: round2(pct(0.95)),
      p99FrameMs: round2(pct(0.99)),
      maxFrameMs: round2(vals[vals.length - 1]),
      fps: avg > 0 ? M.round((1000 / avg) * 10) / 10 : 0,
      jank16Count: j16,
      jank33Count: j33,
      jank50Count: j50,
      jank100Count: j100,
    };
  }

  function summarizeEventBucket(b) {
    let p95 = 0;
    if (b.durLen > 0) {
      const arr = [];
      for (let i = 0; i < b.durLen; i += 1) arr.push(b.durations[i]);
      arr.sort((a, bVal) => a - bVal);
      p95 = arr[M.min(arr.length - 1, M.floor((arr.length - 1) * 0.95))];
    }
    return {
      count: b.count,
      p95DurationMs: round2(p95),
      maxDurationMs: round2(b.maxDurationMs),
      maxInputDelayMs: round2(b.maxInputDelayMs),
      maxProcessingMs: round2(b.maxProcessingMs),
      maxPresentationDelayMs: round2(b.maxPresentationDelayMs),
    };
  }

  function recordEventToBucket(b, dur, inputDelay, procDur, presDelay) {
    b.count += 1;
    if (dur > b.maxDurationMs) b.maxDurationMs = dur;
    if (inputDelay > b.maxInputDelayMs) b.maxInputDelayMs = inputDelay;
    if (procDur > b.maxProcessingMs) b.maxProcessingMs = procDur;
    if (presDelay > b.maxPresentationDelayMs) b.maxPresentationDelayMs = presDelay;
    [b.durLen, b.durIdx] = pushRing(b.durations, b.durLen, b.durIdx, MAX_EVENT_SAMPLES, dur);
  }

  function isComposerTarget(target) {
    if (!target) return false;
    try {
      const el = target.nodeType === 1 ? target : target.parentElement;
      if (!el || typeof el.closest !== 'function') return false;
      return Boolean(el.closest('[data-testid="agent-input-box"], [contenteditable="true"], textarea, input'));
    } catch {
      return false;
    }
  }

  function setupObservers() {
    if (typeof PerformanceObserver !== 'function') return;
    try {
      ltObserver = new PerformanceObserver((list) => {
        const working = isAgentWorking();
        for (const e of list.getEntries()) {
          const d = Number(e.duration || 0);
          if (!(d > 0)) continue;
          longTasks.all.count += 1;
          longTasks.all.totalMs += d;
          if (d > longTasks.all.maxMs) longTasks.all.maxMs = d;
          const bucket = working ? longTasks.working : longTasks.idle;
          bucket.count += 1;
          bucket.totalMs += d;
          if (d > bucket.maxMs) bucket.maxMs = d;
        }
      });
      ltObserver.observe({ entryTypes: ['longtask'] });
    } catch {
      ltObserver = null;
    }

    try {
      evObserver = new PerformanceObserver((list) => {
        const working = isAgentWorking();
        for (const e of list.getEntries()) {
          const name = String(e.name || '');
          const dur = Number(e.duration || 0);
          const inputDelay = M.max(0, Number(e.processingStart || e.startTime) - Number(e.startTime || 0));
          const procDur = M.max(0, Number(e.processingEnd || e.processingStart || 0) - Number(e.processingStart || 0));
          const presDelay = M.max(0, Number(e.startTime || 0) + dur - Number(e.processingEnd || e.startTime || 0));
          if (name === 'pointermove' || name === 'pointerdown' || name === 'click' || name === 'wheel') {
            if (dur > pointerMaxMs) pointerMaxMs = dur;
          }
          if ((name === 'keydown' || name === 'beforeinput' || name === 'input' || name === 'keyup') && isComposerTarget(e.target)) {
            recordEventToBucket(composerEvents.all, dur, inputDelay, procDur, presDelay);
            recordEventToBucket(working ? composerEvents.working : composerEvents.idle, dur, inputDelay, procDur, presDelay);
          }
        }
      });
      evObserver.observe({ type: 'event', buffered: false, durationThreshold: 16 });
    } catch {
      evObserver = null;
    }

    try {
      lsObserver = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (!e.hadRecentInput) {
            layoutShiftCount += 1;
            layoutShiftScore += Number(e.value || 0);
          }
        }
      });
      lsObserver.observe({ type: 'layout-shift', buffered: false });
    } catch {
      lsObserver = null;
    }
  }

  function stepBurstRaf(ts) {
    burstRaf = 0;
    if (destroyed || D?.hidden) {
      burstLastTs = 0;
      return;
    }
    const now = typeof ts === 'number' && ts > 0 ? ts : nowMs();
    if (burstLastTs > 0 && now > burstLastTs) {
      const dt = now - burstLastTs;
      if (dt > 0 && dt < 5000) {
        [allFrameLen, allFrameIdx] = pushRing(allFrames, allFrameLen, allFrameIdx, MAX_FRAME_SAMPLES, dt);
        if (isAgentWorking()) {
          [workingFrameLen, workingFrameIdx] = pushRing(workingFrames, workingFrameLen, workingFrameIdx, MAX_FRAME_SAMPLES, dt);
        } else {
          [idleFrameLen, idleFrameIdx] = pushRing(idleFrames, idleFrameLen, idleFrameIdx, MAX_FRAME_SAMPLES, dt);
        }
      }
    }
    burstLastTs = now;
    if (now < burstEndAt && typeof requestAnimationFrame === 'function') {
      burstRaf = requestAnimationFrame(stepBurstRaf);
    } else {
      burstLastTs = 0;
    }
  }

  function startBurst(durationMs = AUTO_BURST_MS, reason = 'manual') {
    if (destroyed || D?.hidden || typeof requestAnimationFrame !== 'function') return false;
    const clamped = M.max(300, M.min(60000, Number(durationMs) || AUTO_BURST_MS));
    const targetEnd = nowMs() + clamped;
    if (targetEnd > burstEndAt) burstEndAt = targetEnd;
    if (!burstRaf) {
      burstLastTs = 0;
      burstRaf = requestAnimationFrame(stepBurstRaf);
    }
    if (reason === 'auto') {
      lastAutoBurstAt = nowMs();
    }
    return true;
  }

  function maybeAutoBurst(reason = 'auto') {
    const t = nowMs();
    if (t - lastAutoBurstAt < AUTO_BURST_COOLDOWN_MS) return;
    lastAutoBurstAt = t;
    startBurst(AUTO_BURST_MS, reason);
  }

  function onDocumentComposerActivity(ev) {
    if (destroyed || D?.hidden) return;
    if (!isAgentWorking()) return;
    if (!isComposerTarget(ev?.target)) return;
    maybeAutoBurst('composer-working');
  }

  function recordSpan(name, durationMs) {
    if (destroyed || !name) return;
    const d = Number(durationMs);
    if (!Number.isFinite(d) || d < 0) return;
    let rec = spans[name];
    if (!rec) {
      rec = {
        count: 0,
        totalMs: 0,
        maxMs: 0,
        lastMs: 0,
        workingCount: 0,
        workingTotalMs: 0,
        workingMaxMs: 0,
      };
      spans[name] = rec;
    }
    rec.count += 1;
    rec.totalMs += d;
    if (d > rec.maxMs) rec.maxMs = d;
    rec.lastMs = d;
    if (isAgentWorking()) {
      rec.workingCount += 1;
      rec.workingTotalMs += d;
      if (d > rec.workingMaxMs) rec.workingMaxMs = d;
    }
  }

  function recordCounter(name, delta = 1) {
    if (destroyed || !name) return;
    const inc = Number(delta);
    if (!Number.isFinite(inc)) return;
    let rec = counters[name];
    if (!rec) {
      rec = { count: 0, workingCount: 0 };
      counters[name] = rec;
    }
    rec.count += inc;
    if (isAgentWorking()) {
      rec.workingCount += inc;
    }
  }

  function detectRouteKind() {
    const t = nowMs();
    if (cachedRouteKind && t - cachedRouteCheckedAt < 500) return cachedRouteKind;
    cachedRouteCheckedAt = t;
    if (!D?.querySelector) {
      cachedRouteKind = 'other';
      return cachedRouteKind;
    }
    if (D.querySelector('.agy-home')) cachedRouteKind = 'home';
    else if (D.querySelector('[data-testid="conversation-view"]')) cachedRouteKind = 'conversation';
    else cachedRouteKind = 'other';
    return cachedRouteKind;
  }

  function detectGpuRendererOnce() {
    if (cachedGpuRenderer !== null) return cachedGpuRenderer;
    cachedGpuRenderer = '';
    try {
      if (!D?.createElement) return cachedGpuRenderer;
      const cv = D.createElement('canvas');
      cv.width = 1;
      cv.height = 1;
      const gl = cv.getContext('webgl2') || cv.getContext('webgl');
      if (gl) {
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        if (dbg) {
          cachedGpuRenderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '').slice(0, 140);
        } else {
          cachedGpuRenderer = String(gl.getParameter(gl.RENDERER) || '').slice(0, 140);
        }
        try { gl.getExtension('WEBGL_lose_context')?.loseContext?.(); } catch {}
      }
    } catch {
      cachedGpuRenderer = '';
    }
    return cachedGpuRenderer;
  }

  function readBoundedCensus() {
    const t = nowMs();
    if (cachedCensus && t - cachedCensusAt < 4000) return cachedCensus;
    cachedCensusAt = t;
    if (!D) {
      cachedCensus = { domNodes: 0, backdropFilterCount: 0, activeCanvasMegapixels: 0, canvases: [] };
      return cachedCensus;
    }
    const domNodes = D.getElementsByTagName ? D.getElementsByTagName('*').length : 0;
    const canvases = [];
    let activePixels = 0;
    if (D.querySelectorAll) {
      const cvs = D.querySelectorAll('canvas');
      for (let i = 0; i < cvs.length && canvases.length < 24; i += 1) {
        const cv = cvs[i];
        const r = cv.getBoundingClientRect ? cv.getBoundingClientRect() : null;
        const visible = Boolean(r && r.width > 0 && r.height > 0);
        if (visible) {
          activePixels += Number(cv.width || 0) * Number(cv.height || 0);
        }
        canvases.push({
          tag: String(cv.id || cv.className || 'canvas').slice(0, 48),
          backingWidth: Number(cv.width || 0),
          backingHeight: Number(cv.height || 0),
          cssWidth: M.round(Number(r?.width || 0)),
          cssHeight: M.round(Number(r?.height || 0)),
          visible,
        });
      }
    }

    let backdropFilterCount = 0;
    if (D.querySelectorAll && typeof getComputedStyle === 'function') {
      const seen = new Set();
      const selectors = [
        '[class*="backdrop-blur"]',
        '.ag-cs-home-panel',
        '.agy-composer',
        '[data-testid="agent-input-box"]',
        '#ag-usage-monitor-capsule',
        '.ag-cs-nav-outline-popover',
        '[role="dialog"]',
        '[role="menu"]',
      ].join(',');
      const candidates = D.querySelectorAll(selectors);
      for (let i = 0; i < candidates.length && i < 120; i += 1) {
        const el = candidates[i];
        if (!el || seen.has(el)) continue;
        seen.add(el);
        try {
          const r = el.getBoundingClientRect?.();
          if (!r || r.width <= 0 || r.height <= 0) continue;
          const cs = getComputedStyle(el);
          const bf = cs?.backdropFilter || cs?.webkitBackdropFilter || 'none';
          if (bf && bf !== 'none') backdropFilterCount += 1;
        } catch {}
      }
    }

    cachedCensus = {
      domNodes,
      backdropFilterCount,
      activeCanvasMegapixels: round3(activePixels / 1_000_000),
      canvases,
    };
    return cachedCensus;
  }

  function snapshot(opts = {}) {
    const prismState = (() => {
      try { return G.__agPrism?.getState?.() || null; } catch { return null; }
    })();
    const effortStats = (() => {
      try { return G.__agPrismEffortSlider?.getState?.()?.perfStats || null; } catch { return null; }
    })();
    const overlayStats = (() => {
      try { return G.__AGUsageMonitorOverlay?.getPerfStats?.() || null; } catch { return null; }
    })();
    const bridge = G.__AGUsageMonitorBridge || null;

    const subsystems = {};
    for (const [k, rec] of Object.entries(spans)) {
      subsystems[k] = {
        count: rec.count,
        totalMs: round2(rec.totalMs),
        avgMs: rec.count > 0 ? round3(rec.totalMs / rec.count) : 0,
        maxMs: round3(rec.maxMs),
        lastMs: round3(rec.lastMs),
        workingCount: rec.workingCount,
        workingTotalMs: round2(rec.workingTotalMs),
        workingAvgMs: rec.workingCount > 0 ? round3(rec.workingTotalMs / rec.workingCount) : 0,
        workingMaxMs: round3(rec.workingMaxMs),
      };
    }

    if (effortStats) {
      subsystems['effortSlider.scans'] = {
        count: Number(effortStats.executedScans || 0),
        totalMs: 0,
        avgMs: 0,
        maxMs: 0,
        lastMs: 0,
        workingCount: 0,
        workingTotalMs: 0,
        workingAvgMs: 0,
        workingMaxMs: 0,
      };
    }
    if (overlayStats) {
      subsystems['windowOverlay.render'] = {
        count: Number(overlayStats.pollCount || 0),
        totalMs: round2(overlayStats.totalRenderMs || 0),
        avgMs: overlayStats.pollCount > 0 ? round3((overlayStats.totalRenderMs || 0) / overlayStats.pollCount) : 0,
        maxMs: round3(overlayStats.maxRenderMs || 0),
        lastMs: round3(overlayStats.lastRenderMs || 0),
        workingCount: 0,
        workingTotalMs: 0,
        workingAvgMs: 0,
        workingMaxMs: 0,
      };
    }

    const nav = typeof navigator !== 'undefined' ? navigator : null;
    const platRaw = String(bridge?.platform || nav?.userAgentData?.platform || nav?.platform || '').toLowerCase();
    const platform = platRaw.includes('win') ? 'win32' : platRaw.includes('mac') ? 'darwin' : platRaw ? 'linux' : '';

    const out = {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      source: 'in-app-probe',
      captureMode: 'auto-probe',
      hostLabel: String(bridge?.endpointLabel || (bridge?.isRemoteEndpoint ? 'ssh-window' : 'desktop-window')),
      platform,
      windowId: windowSessionId,
      isRemoteEndpoint: Boolean(bridge?.isRemoteEndpoint),
      endpointLabel: String(bridge?.endpointLabel || ''),
      routeKind: detectRouteKind(),
      agentWorking: isAgentWorking(),
      environment: {
        devicePixelRatio: Number(W.devicePixelRatio || 1),
        viewportWidth: Number(W.innerWidth || 0),
        viewportHeight: Number(W.innerHeight || 0),
        hardwareConcurrency: Number(nav?.hardwareConcurrency || 0),
        gpuRenderer: detectGpuRendererOnce(),
        prismVersion: String(prismState?.version || ''),
        motionLevel: String(prismState?.motionLevel || ''),
      },
      framePacing: {
        all: summarizeRingFrames(allFrames, allFrameLen),
        working: summarizeRingFrames(workingFrames, workingFrameLen),
        idle: summarizeRingFrames(idleFrames, idleFrameLen),
      },
      longTasks: {
        all: {
          count: longTasks.all.count,
          totalMs: round2(longTasks.all.totalMs),
          maxMs: round2(longTasks.all.maxMs),
        },
        working: {
          count: longTasks.working.count,
          totalMs: round2(longTasks.working.totalMs),
          maxMs: round2(longTasks.working.maxMs),
        },
        idle: {
          count: longTasks.idle.count,
          totalMs: round2(longTasks.idle.totalMs),
          maxMs: round2(longTasks.idle.maxMs),
        },
      },
      inputLatency: {
        composerAll: summarizeEventBucket(composerEvents.all),
        composerWorking: summarizeEventBucket(composerEvents.working),
        composerIdle: summarizeEventBucket(composerEvents.idle),
        pointerMaxMs: round2(pointerMaxMs),
        layoutShiftCount,
        layoutShiftScore: round3(layoutShiftScore),
      },
      subsystems,
      counters: { ...counters },
      census: readBoundedCensus(),
    };

    if (opts?.resetWindow) {
      resetStats();
    }
    return out;
  }

  function resetStats() {
    workingFrameLen = workingFrameIdx = 0;
    idleFrameLen = idleFrameIdx = 0;
    allFrameLen = allFrameIdx = 0;
    for (const k of ['all', 'working', 'idle']) {
      longTasks[k].count = 0;
      longTasks[k].totalMs = 0;
      longTasks[k].maxMs = 0;
      composerEvents[k].count = 0;
      composerEvents[k].maxDurationMs = 0;
      composerEvents[k].maxInputDelayMs = 0;
      composerEvents[k].maxProcessingMs = 0;
      composerEvents[k].maxPresentationDelayMs = 0;
      composerEvents[k].durLen = 0;
      composerEvents[k].durIdx = 0;
    }
    pointerMaxMs = 0;
    layoutShiftCount = 0;
    layoutShiftScore = 0;
    for (const k of Object.keys(spans)) delete spans[k];
    for (const k of Object.keys(counters)) delete counters[k];
  }

  function pushSnapshotToSidecarOrBridge(force = false) {
    if (destroyed || D?.hidden) return;
    const t = nowMs();
    if (!force && lastPushAt > 0 && t - lastPushAt < MIN_PUSH_GAP_MS) return;
    lastPushAt = t;

    const snap = snapshot({ resetWindow: false });

    // 1) Push to any embedded Usage Monitor sidecar iframe (forwards over SSH to Ubuntu sidecar!)
    if (D?.querySelectorAll) {
      const frames = D.querySelectorAll('iframe[data-testid="sidecar-iframe"], iframe[src*="usage-monitor"], iframe[src^="plugin://"]');
      for (let i = 0; i < frames.length; i += 1) {
        try {
          const rawSrc = String(frames[i]?.getAttribute?.('src') ?? frames[i]?.src ?? '').trim();
          let targetOrigin = '*';
          if (/^https?:\/\//i.test(rawSrc)) {
            const m = /^(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)(?:[/?#]|$)/i.exec(rawSrc);
            if (!m) continue;
            targetOrigin = m[1];
          }
          frames[i].contentWindow?.postMessage?.(
            { type: 'ag-usage-monitor:perf-telemetry-push', snapshot: snap },
            targetOrigin
          );
        } catch {}
      }
    }

    // 2) Also push to local window bridge when available (persists Windows local Home telemetry)
    const br = G.__AGUsageMonitorBridge;
    if (br && Number(br.port) > 0 && br.token && typeof fetch === 'function') {
      try {
        const headers = {
          'Content-Type': 'application/json',
          'X-Usage-Monitor-Token': br.token,
        };
        const epId = String(br.endpointId || '').trim();
        if (epId && epId !== 'local') {
          headers['X-Usage-Monitor-Endpoint'] = epId;
        }
        fetch(`http://127.0.0.1:${br.port}/api/perf-telemetry`, {
          method: 'POST',
          headers,
          body: JSON.stringify(snap),
        }).catch(() => {});
      } catch {}
    }
  }

  function schedulePostBurstPush() {
    if (destroyed) return;
    if (postBurstTimer) clearTimeout(postBurstTimer);
    postBurstTimer = setTimeout(() => {
      postBurstTimer = 0;
      pushSnapshotToSidecarOrBridge(false);
    }, 1500);
    postBurstTimer.unref?.();
  }

  function onHostMessage(ev) {
    const d = ev?.data;
    if (!d || typeof d !== 'object') return;
    if (
      ev?.origin &&
      !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(ev.origin) &&
      !/^(?:plugin|vscode-webview|vscode-file):\/\//i.test(ev.origin) &&
      ev.origin !== 'null'
    ) {
      return;
    }
    if (d.type === 'ag-usage-monitor:sidecar-ready') {
      setTimeout(() => pushSnapshotToSidecarOrBridge(true), 400);
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (burstRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(burstRaf);
      burstRaf = 0;
    }
    if (reportTimer) {
      clearInterval(reportTimer);
      reportTimer = 0;
    }
    if (postBurstTimer) {
      clearTimeout(postBurstTimer);
      postBurstTimer = 0;
    }
    try { ltObserver?.disconnect?.(); } catch {}
    try { evObserver?.disconnect?.(); } catch {}
    try { lsObserver?.disconnect?.(); } catch {}
    ltObserver = evObserver = lsObserver = null;
    try { D?.removeEventListener?.('keydown', onDocumentComposerActivity, true); } catch {}
    try { D?.removeEventListener?.('input', onDocumentComposerActivity, true); } catch {}
    try { W?.removeEventListener?.('message', onHostMessage); } catch {}
    if (G.__agPerfProbe === api) {
      try { delete G.__agPerfProbe; } catch {}
    }
  }

  setupObservers();
  if (D?.addEventListener) {
    D.addEventListener('keydown', onDocumentComposerActivity, { capture: true, passive: true });
    D.addEventListener('input', onDocumentComposerActivity, { capture: true, passive: true });
  }
  if (W?.addEventListener) {
    W.addEventListener('message', onHostMessage);
  }
  reportTimer = setInterval(() => {
    if (!destroyed && !D?.hidden) {
      pushSnapshotToSidecarOrBridge(false);
    }
  }, AUTO_REPORT_INTERVAL_MS);
  reportTimer.unref?.();

  const api = {
    version: 1,
    isAgentWorking,
    setAgentWorking,
    startBurst,
    recordSpan,
    recordCounter,
    snapshot,
    resetStats,
    pushNow: () => pushSnapshotToSidecarOrBridge(true),
    destroy,
  };
  G.__agPerfProbe = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
