/* Ported from Obsidian Prism (RMvdesi/obsidian-prism), GPL-3.0-only.
 * Modified on 2026-11-26 for antigravity-usage-monitor.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.__agCsRippleCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  const M = Math;
  const RIPPLE = {
    fontSize: 10,
    cellWidth: 7,
    cellHeight: 15,
    changeRate: 2,
    digitRatio: 0.3,
    cloudScale: 100,
    cloudCoverage: 1,
    cloudSoftness: 0.1,
    cloudDrift: 8,
    idleAlphaLight: 0.172,
    idleAlphaDark: 0.13,
    speedNear: 1100,
    speedFar: 80,
    speedFalloff: 240,
    damping: 1,
    borderCells: 6,
    turbulence: 0.45,
    turbulenceScale: 180,
    sourceFrequency: 6,
    sourceRadius: 36,
    sourceAmplitude: 1.4,
    waveGain: 3.5,
    glowDecay: 1.2,
    glowAlpha: 0.3,
    waveAlpha: 0.85,
    patchScale: 60,
    patchFloor: 0.3,
    edgeFeather: 0.05,
    breathPeriod: 10.5,
    breathDepth: 0.24,
    breathScale: 280,
    calmAlpha: 0.45,
    calmFeather: 36,
    lightAlphaScale: 0.72,
    lightInkCool: [74, 90, 118],
    lightWaveCool: [37, 99, 235],
    lightCoolMix: 0.68,
    waveAlphaCap: 0.7,
    injectSoftness: 0.8,
    injectLoadDecay: 0.9,
    heightKnee: 0.9,
    heightCap: 1.6,

    auraTint: 0.48,
    auraLift: 0.78,
    prismTint: 0.68,
    prismCap: 0.74,
    prismBands: 3,
    prismSlopeScale: 60,
    prismThreshold: 0.20,
    nebulaTint: 0.58,
    nebulaLift: 1.08,
    nebulaFrameMs: 66,
    nebulaPeriods: [8.4, 10.8, 12.8],
  };
  const WAVE_STEP = 1 / 250;
  const WAKE_STEP = 1 / 110;
  const MAX_ADVANCE = 0.04;
  const MAX_STEPS_PER_ADVANCE = 5;
  const REST_HEIGHT = 0.003;
  const DIGITS = '0123456789';
  const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const GLYPHS = DIGITS + LETTERS;
  const COVERAGE_TO_THRESHOLD = 0.39;
  const INVISIBLE_ALPHA = 0.01;
  const TAU = M.PI * 2;
  const SPECTRUM = [
    [66, 133, 244],
    [155, 114, 203],
    [234, 67, 53],
    [251, 188, 4],
  ];
  // 白昼高饱和宝石四色（Royal Cobalt #2563EB / Iris #7C3AED / Coral #EA4335 / Amber #D97706）
  const SPECTRUM_LIGHT = [
    [37, 99, 235],
    [124, 58, 237],
    [234, 67, 53],
    [217, 119, 6],
  ];
  const PRISM_LEVELS = 7;
  const HUE_LEVELS = 32;
  function hash(a, b) {
    let h = (a * 374761393 + b * 668265263) | 0;
    h = M.imul(h ^ (h >>> 13), 1274126177) | 0;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  function valueNoise(x, y) {
    const x0 = M.floor(x);
    const y0 = M.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const top = hash(x0, y0) + (hash(x0 + 1, y0) - hash(x0, y0)) * sx;
    const bottom = hash(x0, y0 + 1) + (hash(x0 + 1, y0 + 1) - hash(x0, y0 + 1)) * sx;
    return top + (bottom - top) * sy;
  }
  function fractalNoise(x, y) {
    return (valueNoise(x, y) * 4 + valueNoise(x * 2.1 + 7, y * 2.1 + 3) * 2 + valueNoise(x * 4.3 + 13, y * 4.3 + 11)) / 7;
  }
  function glyphIndex(column, row, tick) {
    const digit = hash(column * 7 + tick * 13, row * 11 + tick * 3) < RIPPLE.digitRatio;
    const pick = hash(column * 131 + tick, row * 197 + tick * 7);
    return digit ? M.floor(pick * DIGITS.length) : DIGITS.length + M.floor(pick * LETTERS.length);
  }
  function smooth(value) {
    const clamped = M.max(0, M.min(1, value));
    return clamped * clamped * (3 - 2 * clamped);
  }
  function fastTanh(x) {
    if (x >= 3.5) return 1;
    if (x <= -3.5) return -1;
    const x2 = x * x;
    return (x * (27 + x2)) / (27 + 9 * x2);
  }
  function cloudClear(x, y) {
    const noise = fractalNoise(x / RIPPLE.cloudScale, y / RIPPLE.cloudScale);
    const threshold = 0.5 + (RIPPLE.cloudCoverage - 0.5) * COVERAGE_TO_THRESHOLD;
    const cloud = smooth((noise - threshold + RIPPLE.cloudSoftness) / (2 * RIPPLE.cloudSoftness));
    return 0.22 + 0.78 * cloud;
  }
  function patchClear(x, y) {
    const noise = fractalNoise(x / RIPPLE.patchScale + 31, y / RIPPLE.patchScale + 17);
    return RIPPLE.patchFloor + (1 - RIPPLE.patchFloor) * smooth((noise - 0.35) / 0.3);
  }
  const GLYPH_SPECTRA_DARK = {
    0: SPECTRUM,
    1: [
      [148, 74, 52],
      [217, 119, 87],
      [238, 155, 122],
      [246, 189, 96],
    ],
    2: [
      [27, 73, 178],
      [49, 134, 255],
      [92, 198, 252],
      [140, 224, 255],
    ],
    3: [
      [91, 33, 182],
      [139, 92, 246],
      [165, 138, 248],
      [221, 214, 254],
    ],
    4: [
      [146, 64, 14],
      [217, 119, 6],
      [242, 184, 75],
      [253, 230, 138],
    ],
    5: [
      [100, 116, 139],
      [148, 163, 184],
      [203, 213, 225],
      [241, 245, 249],
    ],
  };
  const GLYPH_SPECTRA_LIGHT = {
    0: SPECTRUM_LIGHT,
    1: [
      [154, 52, 18],
      [194, 89, 52],
      [217, 119, 87],
      [217, 119, 6],
    ],
    2: [
      [29, 78, 216],
      [37, 99, 235],
      [2, 132, 199],
      [56, 189, 248],
    ],
    3: [
      [76, 29, 149],
      [109, 40, 217],
      [124, 58, 237],
      [147, 51, 234],
    ],
    4: [
      [120, 53, 15],
      [180, 83, 9],
      [217, 119, 6],
      [234, 88, 12],
    ],
    5: [
      [30, 41, 59],
      [51, 65, 85],
      [71, 85, 105],
      [100, 116, 139],
    ],
  };
  function spectrumRgb(t, out, dark = true, spectrumCode = 0) {
    const bank = dark === false ? GLYPH_SPECTRA_LIGHT : GLYPH_SPECTRA_DARK;
    const stops = bank[spectrumCode] || (dark === false ? SPECTRUM_LIGHT : SPECTRUM);
    let f = (t - M.floor(t)) * 4;
    const i = M.min(3, M.floor(f));
    f -= i;
    const a = stops[i];
    const b = stops[(i + 1) & 3];
    out[0] = a[0] + (b[0] - a[0]) * f;
    out[1] = a[1] + (b[1] - a[1]) * f;
    out[2] = a[2] + (b[2] - a[2]) * f;
    return out;
  }
  const HORIZON_SPECTRUM = [
    [15, 23, 58],
    [49, 134, 255],
    [92, 198, 252],
    [187, 226, 255],
  ];
  const NEBULA_PHASES = [0.35, 2.45, 4.55];
  const NEBULA_ANGLES = [2.85, 0.52, 4.62];
  const NEBULA_HUES = [0.04, 0.54, 0.80];
  function computeNebulaLobes(seconds, width, height, still, out) {
    const t = still ? 2.4 : seconds;
    const w = M.max(1, width);
    const h = M.max(1, height);
    const diag = M.sqrt(w * w + h * h);
    const periods = RIPPLE.nebulaPeriods || [8.4, 10.8, 12.8];
    for (let i = 0; i < 3; i++) {
      const period = M.max(1, Number(periods[i]) || 10);
      const rawSin = 0.5 + 0.5 * M.sin((TAU * t) / period + NEBULA_PHASES[i]);
      const env = rawSin * rawSin * (3 - 2 * rawSin);
      const strength = still ? 0.28 : 0.04 + 0.96 * M.pow(env, 1.3);
      const dir = i === 1 ? -1 : 1;
      const ang = NEBULA_ANGLES[i] + 0.52 * M.sin(t * (0.13 + i * 0.023) + i * 1.7) + dir * t * (0.045 + i * 0.006);
      const ringR = 0.34 + 0.045 * M.cos(t * (0.11 + i * 0.019) + i * 1.1);
      const lobe = out[i];
      lobe.x = (0.5 + ringR * 1.06 * M.cos(ang)) * w;
      lobe.y = (0.5 + ringR * 0.92 * M.sin(ang)) * h;
      lobe.radius = diag * (0.29 + 0.06 * strength);
      lobe.strength = strength;
      const hue = NEBULA_HUES[i] + 0.14 * M.sin(t * 0.09 + i * 2.1);
      lobe.hue = hue - M.floor(hue);
    }
    return out;
  }
  function clampDim(n) { return n > 0 && Number.isFinite(n) ? M.floor(n) : 0; }
  function createWaveField(columns, rows, random = M.random) {
    columns = clampDim(columns);
    rows = clampDim(rows);
    const cells = columns * rows;
    const height = new Float32Array(cells);
    const velocity = new Float32Array(cells);
    const speedSquared = new Float32Array(cells);
    const speedFactor = new Float32Array(cells);
    const damping = new Float32Array(cells);
    const seed = random() * 1000;
    const { cellWidth, cellHeight } = RIPPLE;
    const widthSquared = cellWidth * cellWidth;
    const heightSquared = cellHeight * cellHeight;
    const invW2 = 1 / widthSquared;
    const invH2 = 1 / heightSquared;
    const loadDecay = M.exp(-WAVE_STEP / RIPPLE.injectLoadDecay);
    const wakeLoadDecay = M.exp(-WAVE_STEP / 0.2);
    const loadDecayWake = M.exp(-WAKE_STEP / RIPPLE.injectLoadDecay);
    const wakeLoadDecayWake = M.exp(-WAKE_STEP / 0.2);
    const knee = RIPPLE.heightKnee;
    const span = M.max(0.01, RIPPLE.heightCap - RIPPLE.heightKnee);
    const sources = [];
    let moving = false;
    let behind = 0;
    let load = 0;
    let wakeLoad = 0;
    let baseSpeedPrimed = false;
    let highSpeed = false;
    let actC0 = columns;
    let actC1 = -1;
    let actR0 = rows;
    let actR1 = -1;
    const rowC0 = new Int16Array(rows);
    const rowC1 = new Int16Array(rows);
    const pass1C0 = new Int16Array(rows);
    const pass1C1 = new Int16Array(rows);
    rowC0.fill(columns);
    rowC1.fill(-1);
    if (columns >= 32 && rows >= 16) {
      const gCols = M.ceil(columns / 2) + 1;
      const gRows = M.ceil(rows / 2) + 1;
      const coarse = new Float32Array(gCols * gRows);
      for (let gr = 0; gr < gRows; gr++) {
        const r = M.min(rows - 1, gr * 2);
        const ny = (r * cellHeight) / RIPPLE.turbulenceScale + seed;
        for (let gc = 0; gc < gCols; gc++) {
          const c = M.min(columns - 1, gc * 2);
          coarse[gr * gCols + gc] = fractalNoise((c * cellWidth) / RIPPLE.turbulenceScale + seed, ny);
        }
      }
      for (let row = 0; row < rows; row++) {
        const gr = row >> 1;
        const ty = (row & 1) * 0.5;
        const rowOff0 = gr * gCols;
        const rowOff1 = M.min(gRows - 1, gr + 1) * gCols;
        for (let column = 0; column < columns; column++) {
          const cell = row * columns + column;
          const gc = column >> 1;
          const gc1 = M.min(gCols - 1, gc + 1);
          const tx = (column & 1) * 0.5;
          const n0 = coarse[rowOff0 + gc] + (coarse[rowOff0 + gc1] - coarse[rowOff0 + gc]) * tx;
          const n1 = coarse[rowOff1 + gc] + (coarse[rowOff1 + gc1] - coarse[rowOff1 + gc]) * tx;
          const noise = n0 + (n1 - n0) * ty;
          speedFactor[cell] = M.min(1.4, M.max(0.3, 1 + RIPPLE.turbulence * (noise - 0.5) * 3.2));
          const edge = M.min(column, row, columns - 1 - column, rows - 1 - row);
          const border = M.max(0, 1 - edge / RIPPLE.borderCells) ** 2;
          damping[cell] = RIPPLE.damping + border * 12;
        }
      }
    } else {
      for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
          const cell = row * columns + column;
          const noise = fractalNoise((column * cellWidth) / RIPPLE.turbulenceScale + seed, (row * cellHeight) / RIPPLE.turbulenceScale + seed);
          speedFactor[cell] = M.min(1.4, M.max(0.3, 1 + RIPPLE.turbulence * (noise - 0.5) * 3.2));
          const edge = M.min(column, row, columns - 1 - column, rows - 1 - row);
          const border = M.max(0, 1 - edge / RIPPLE.borderCells) ** 2;
          damping[cell] = RIPPLE.damping + border * 12;
        }
      }
    }
    function primeFarBaseline() {
      if (baseSpeedPrimed) return;
      const far = RIPPLE.speedFar;
      for (let i = 0; i < cells; i++) {
        const s = far * speedFactor[i];
        const sq = s * s;
        if (sq > speedSquared[i]) speedSquared[i] = sq;
      }
      baseSpeedPrimed = true;
    }
    function raiseSpeeds(column, row) {
      primeFarBaseline();
      highSpeed = true;
      const nearMinusFar = RIPPLE.speedNear - RIPPLE.speedFar;
      const maxReachPx = RIPPLE.speedFalloff * 4.6;
      const maxReachSq = maxReachPx * maxReachPx;
      const reachCols = M.ceil(maxReachPx / cellWidth);
      const reachRows = M.ceil(maxReachPx / cellHeight);
      const r0 = M.max(0, row - reachRows);
      const r1 = M.min(rows - 1, row + reachRows);
      const c0 = M.max(0, column - reachCols);
      const c1 = M.min(columns - 1, column + reachCols);
      for (let r = r0; r <= r1; r++) {
        const dy = (r - row) * cellHeight;
        const dy2 = dy * dy;
        const rowBase = r * columns;
        for (let c = c0; c <= c1; c++) {
          const dx = (c - column) * cellWidth;
          const d2 = dx * dx + dy2;
          if (d2 > maxReachSq) continue;
          const cell = rowBase + c;
          const speed = (RIPPLE.speedFar + nearMinusFar * M.exp(-M.sqrt(d2) / RIPPLE.speedFalloff)) * speedFactor[cell];
          const squared = speed * speed;
          if (squared > speedSquared[cell]) speedSquared[cell] = squared;
        }
      }
    }
    function raiseWakeSpeeds(column, row, speedNorm) {
      primeFarBaseline();
      const wakeBoost = (RIPPLE.speedNear - RIPPLE.speedFar) * (0.14 + 0.14 * speedNorm);
      const reachPx = RIPPLE.speedFalloff * 0.65;
      const reachPxSq = reachPx * reachPx;
      const invFalloff = 1 / (RIPPLE.speedFalloff * 0.55);
      const reachCols = M.ceil(reachPx / cellWidth);
      const reachRows = M.ceil(reachPx / cellHeight);
      const r0 = M.max(0, row - reachRows);
      const r1 = M.min(rows - 1, row + reachRows);
      const c0 = M.max(0, column - reachCols);
      const c1 = M.min(columns - 1, column + reachCols);
      for (let r = r0; r <= r1; r++) {
        const dy = (r - row) * cellHeight;
        const dy2 = dy * dy;
        const rowBase = r * columns;
        for (let c = c0; c <= c1; c++) {
          const dx = (c - column) * cellWidth;
          const d2 = dx * dx + dy2;
          if (d2 > reachPxSq) continue;
          const dist = M.sqrt(d2);
          const cell = rowBase + c;
          const speed = (RIPPLE.speedFar + wakeBoost * M.exp(-dist * invFalloff)) * speedFactor[cell];
          const squared = speed * speed;
          if (squared > speedSquared[cell]) speedSquared[cell] = squared;
        }
      }
    }
    function injectGain() {
      const k = RIPPLE.injectSoftness;
      const n = 1 + load;
      return M.tanh(k * n) / (M.tanh(k) * n);
    }
    function skimmerGain() {
      const k = 0.85;
      const n = 1 + wakeLoad;
      return M.tanh(k * n) / (M.tanh(k) * n);
    }
    function drive(ws) {
      let keep = 0;
      for (let s = 0; s < sources.length; s++) {
        const source = sources[s];
        if (source.delay > 0) {
          source.delay -= ws;
          sources[keep++] = source;
          continue;
        }
        const freq = source.frequency || RIPPLE.sourceFrequency;
        const envelope = M.sin((M.PI * source.time) / source.duration);
        const rate = M.cos(TAU * freq * source.time) * TAU * RIPPLE.sourceFrequency;
        const gain = RIPPLE.sourceAmplitude * source.amplitudeScale * envelope * rate * ws;
        if (M.abs(gain) < 1e-6) {
          source.time += ws;
          if (source.time < source.duration) sources[keep++] = source;
          continue;
        }
        let k = source._k;
        if (!k) {
          const radius = RIPPLE.sourceRadius * source.radiusScale;
          const inv2r2 = 1 / (2 * radius * radius);
          const reachColumns = M.ceil((radius * 3) / cellWidth);
          const reachRows = M.ceil((radius * 3) / cellHeight);
          const r0 = M.max(0, source.row - reachRows);
          const r1 = M.min(rows - 1, source.row + reachRows);
          const c0 = M.max(0, source.column - reachColumns);
          const c1 = M.min(columns - 1, source.column + reachColumns);
          const ey = new Float32Array(r1 - r0 + 1);
          for (let r = r0; r <= r1; r++) {
            const dy = (r - source.row) * cellHeight;
            ey[r - r0] = M.exp(-(dy * dy) * inv2r2);
          }
          const ex = new Float32Array(c1 - c0 + 1);
          for (let c = c0; c <= c1; c++) {
            const dx = (c - source.column) * cellWidth;
            ex[c - c0] = M.exp(-(dx * dx) * inv2r2);
          }
          k = source._k = { r0, r1, c0, c1, ex, ey };
        }
        const { r0, r1, c0, c1, ex, ey } = k;
        if (r0 < actR0) actR0 = r0;
        if (r1 > actR1) actR1 = r1;
        if (c0 < actC0) actC0 = c0;
        if (c1 > actC1) actC1 = c1;
        for (let r = r0; r <= r1; r++) {
          if (c0 < rowC0[r]) rowC0[r] = c0;
          if (c1 > rowC1[r]) rowC1[r] = c1;
          const gy = gain * ey[r - r0];
          const rowBase = r * columns;
          for (let c = c0; c <= c1; c++) {
            const i = rowBase + c;
            let v = height[i] + gy * ex[c - c0];
            const av = v < 0 ? -v : v;
            if (av > knee) v = (v < 0 ? -1 : 1) * (knee + span * M.tanh((av - knee) / span));
            height[i] = v;
          }
        }
        source.time += ws;
        if (source.time < source.duration) sources[keep++] = source;
      }
      sources.length = keep;
    }
    function stepBorderRow(r, cStart, cEnd, wsInvW2, wsInvH2, ws) {
      const rowBase = r * columns;
      const hasAbove = r > 0;
      const hasBelow = r < rows - 1;
      for (let c = cStart; c <= cEnd; c++) {
        const cell = rowBase + c;
        const here = height[cell];
        const left = c > 0 ? height[cell - 1] : here;
        const right = c < columns - 1 ? height[cell + 1] : here;
        const above = hasAbove ? height[cell - columns] : here;
        const below = hasBelow ? height[cell + columns] : here;
        const v = velocity[cell];
        velocity[cell] =
          v +
          speedSquared[cell] * ((left + right - 2 * here) * wsInvW2 + (above + below - 2 * here) * wsInvH2) -
          damping[cell] * v * ws;
      }
    }
    function step(ws, ld, wld) {
      let peak = 0;
      if (actC0 <= actC1 && actR0 <= actR1) {
        const rStart = M.max(0, actR0 - 1);
        const rEnd = M.min(rows - 1, actR1 + 1);
        const decayMul = 1 - 0.35 * ws;
        const wsInvW2 = invW2 * ws;
        const wsInvH2 = invH2 * ws;
        const maxCol = columns - 1;
        const maxRow = rows - 1;
        for (let r = rStart; r <= rEnd; r++) {
          let rc0 = rowC0[r];
          let rc1 = rowC1[r];
          if (r > 0) {
            const a0 = rowC0[r - 1];
            const a1 = rowC1[r - 1];
            if (a0 < rc0) rc0 = a0;
            if (a1 > rc1) rc1 = a1;
          }
          if (r < maxRow) {
            const b0 = rowC0[r + 1];
            const b1 = rowC1[r + 1];
            if (b0 < rc0) rc0 = b0;
            if (b1 > rc1) rc1 = b1;
          }
          if (rc0 > rc1) {
            pass1C0[r] = columns;
            pass1C1[r] = -1;
            continue;
          }
          const cStart = rc0 > 0 ? rc0 - 1 : 0;
          const cEnd = rc1 < maxCol ? rc1 + 1 : maxCol;
          pass1C0[r] = cStart;
          pass1C1[r] = cEnd;
          if (r === 0 || r === maxRow) {
            stepBorderRow(r, cStart, cEnd, wsInvW2, wsInvH2, ws);
            continue;
          }
          const rowBase = r * columns;
          if (cStart === 0) {
            const cell = rowBase;
            const here = height[cell];
            const right = columns > 1 ? height[cell + 1] : here;
            const v = velocity[cell];
            velocity[cell] =
              v +
              speedSquared[cell] * ((right - here) * wsInvW2 + (height[cell - columns] + height[cell + columns] - 2 * here) * wsInvH2) -
              damping[cell] * v * ws;
          }
          const cIn0 = cStart > 1 ? cStart : 1;
          const cIn1 = cEnd < maxCol - 1 ? cEnd : maxCol - 1;
          for (let cell = rowBase + cIn0, cellEnd = rowBase + cIn1; cell <= cellEnd; cell++) {
            const here2 = 2 * height[cell];
            const v = velocity[cell];
            velocity[cell] =
              v +
              speedSquared[cell] *
                ((height[cell - 1] + height[cell + 1] - here2) * wsInvW2 +
                  (height[cell - columns] + height[cell + columns] - here2) * wsInvH2) -
              damping[cell] * v * ws;
          }
          if (cEnd === maxCol && cEnd > cStart && cEnd > 0) {
            const cell = rowBase + cEnd;
            const here = height[cell];
            const v = velocity[cell];
            velocity[cell] =
              v +
              speedSquared[cell] * ((height[cell - 1] - here) * wsInvW2 + (height[cell - columns] + height[cell + columns] - 2 * here) * wsInvH2) -
              damping[cell] * v * ws;
          }
        }
        let nC0 = columns;
        let nC1 = -1;
        let nR0 = rows;
        let nR1 = -1;
        for (let r = rStart; r <= rEnd; r++) {
          const p0 = pass1C0[r];
          const p1 = pass1C1[r];
          if (p0 > p1) {
            rowC0[r] = columns;
            rowC1[r] = -1;
            continue;
          }
          const rowBase = r * columns;
          let rCell0 = -1;
          let rCell1 = -1;
          for (let cell = rowBase + p0, cellEnd = rowBase + p1; cell <= cellEnd; cell++) {
            const h0 = height[cell];
            const vel = velocity[cell];
            if (h0 === 0 && vel === 0) continue;
            const h = (h0 + vel * ws) * decayMul;
            const a = h < 0 ? -h : h;
            const av = vel < 0 ? -vel : vel;
            if (a > peak) peak = a;
            if (a > 3.5e-4 || av > 1.1e-3) {
              height[cell] = h;
              if (rCell0 < 0) rCell0 = cell;
              rCell1 = cell;
            } else {
              height[cell] = 0;
              velocity[cell] = 0;
            }
          }
          if (rCell1 >= 0) {
            const rC0 = rCell0 - rowBase;
            const rC1 = rCell1 - rowBase;
            rowC0[r] = rC0;
            rowC1[r] = rC1;
            if (rC0 < nC0) nC0 = rC0;
            if (rC1 > nC1) nC1 = rC1;
            if (r < nR0) nR0 = r;
            nR1 = r;
          } else {
            rowC0[r] = columns;
            rowC1[r] = -1;
          }
        }
        actC0 = nC0;
        actC1 = nC1;
        actR0 = nR0;
        actR1 = nR1;
      }
      drive(ws);
      if (peak === 0 && actC0 <= actC1) {
        for (let r = actR0; r <= actR1; r++) {
          const c0 = rowC0[r];
          const c1 = rowC1[r];
          if (c0 > c1) continue;
          const rowBase = r * columns;
          for (let c = c0; c <= c1; c++) {
            const a = M.abs(height[rowBase + c]);
            if (a > peak) peak = a;
          }
        }
      }
      load *= ld;
      wakeLoad *= wld;
      moving = sources.length > 0 || peak > REST_HEIGHT;
      if (!moving) {
        if (actC0 <= actC1 && actR0 <= actR1) {
          for (let r = actR0; r <= actR1; r++) {
            const c0 = rowC0[r];
            const c1 = rowC1[r];
            if (c0 <= c1) {
              const s = r * columns + c0;
              const e = r * columns + c1 + 1;
              height.fill(0, s, e);
              velocity.fill(0, s, e);
            }
          }
        } else {
          height.fill(0);
          velocity.fill(0);
        }
        rowC0.fill(columns);
        rowC1.fill(-1);
        speedSquared.fill(0);
        load = 0;
        wakeLoad = 0;
        baseSpeedPrimed = false;
        highSpeed = false;
        actC0 = columns;
        actC1 = -1;
        actR0 = rows;
        actR1 = -1;
      }
    }
    return {
      height,
      active: () => moving,
      disturb(column, row, opts) {
        if (columns <= 0 || rows <= 0) return;
        if (!Number.isFinite(column) || !Number.isFinite(row)) return;
        const c = M.max(0, M.min(columns - 1, M.floor(column)));
        const r = M.max(0, M.min(rows - 1, M.floor(row)));
        const hasOpts = opts && typeof opts === 'object';
        if (hasOpts && opts.wake) {
          raiseWakeSpeeds(c, r, Number.isFinite(opts.speedNorm) ? M.max(0, M.min(1, opts.speedNorm)) : 0.5);
        } else {
          raiseSpeeds(c, r);
        }
        const duration = hasOpts && Number.isFinite(opts.duration) && opts.duration > 0
          ? opts.duration
          : (2 + M.floor(random() * 2)) / RIPPLE.sourceFrequency;
        const radiusScale = hasOpts && Number.isFinite(opts.radiusScale) && opts.radiusScale > 0
          ? opts.radiusScale
          : 0.78 + random() * 0.92;
        const baseAmp = hasOpts && Number.isFinite(opts.amplitudeScale)
          ? M.max(0, opts.amplitudeScale)
          : 0.78 + random() * 0.72;
        const frequency = hasOpts && Number.isFinite(opts.frequency) && opts.frequency > 0
          ? opts.frequency
          : RIPPLE.sourceFrequency;
        const loadWeight = hasOpts && Number.isFinite(opts.loadWeight)
          ? M.max(0, opts.loadWeight)
          : 1;
        const delay = hasOpts && Number.isFinite(opts.delay) && opts.delay > 0
          ? opts.delay
          : 0;
        sources.push({
          column: c,
          row: r,
          time: 0,
          delay,
          duration,
          radiusScale,
          amplitudeScale: baseAmp * injectGain(),
          frequency,
          skimmer: false,
        });
        load += loadWeight;
        moving = true;
      },
      skimmer(column, row, speedNorm = 0.5) {
        if (columns <= 0 || rows <= 0) return;
        if (!Number.isFinite(column) || !Number.isFinite(row)) return;
        const c = M.max(0, M.min(columns - 1, M.floor(column)));
        const r = M.max(0, M.min(rows - 1, M.floor(row)));
        const s = Number.isFinite(Number(speedNorm)) ? M.max(0, M.min(1, Number(speedNorm))) : 0.5;
        raiseWakeSpeeds(c, r, s);
        const amp = (0.048 + 0.088 * s) * skimmerGain();
        const last = sources.length > 0 ? sources[sources.length - 1] : null;
        if (last && last.skimmer && M.abs(last.column - c) <= 2 && M.abs(last.row - r) <= 2 && last.time < 0.036) {
          last.column = c;
          last.row = r;
          last.amplitudeScale = M.min(0.145, M.max(last.amplitudeScale, amp));
          moving = true;
          return;
        }
        if (sources.length >= 12) {
          const dropIdx = sources.findIndex((src) => src.skimmer);
          if (dropIdx >= 0) sources.splice(dropIdx, 1);
        }
        const duration = 0.105;
        sources.push({
          column: c,
          row: r,
          time: 0,
          duration,
          radiusScale: 0.52,
          amplitudeScale: amp,
          frequency: 1.5 / duration,
          skimmer: true,
        });
        wakeLoad = M.min(2.4, wakeLoad + 0.28);
        moving = true;
      },
      getBounds(out) {
        out[0] = actR0;
        out[1] = actR1;
        out[2] = actC0;
        out[3] = actC1;
        return out;
      },
      advance(seconds) {
        if (!moving) {
          behind = 0;
          return;
        }
        const ws = highSpeed ? WAVE_STEP : WAKE_STEP;
        const ld = highSpeed ? loadDecay : loadDecayWake;
        const wld = highSpeed ? wakeLoadDecay : wakeLoadDecayWake;
        behind += M.min(seconds, MAX_ADVANCE);
        let steps = 0;
        while (behind >= ws && steps < MAX_STEPS_PER_ADVANCE) {
          step(ws, ld, wld);
          behind -= ws;
          steps += 1;
          if (!moving) {
            behind = 0;
            break;
          }
        }
        if (steps >= MAX_STEPS_PER_ADVANCE && behind > ws) {
          behind = 0;
        }
      },
    };
  }
  function parseCssColorToRgb(cssColor) {
    const s = String(cssColor || '').trim();
    if (!s) return null;
    if (s[0] === '#') {
      const hex = s.slice(1);
      if (hex.length === 3) {
        return [parseInt(hex[0] + hex[0], 16), parseInt(hex[1] + hex[1], 16), parseInt(hex[2] + hex[2], 16)];
      }
      if (hex.length >= 6) {
        return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
      }
    }
    const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
    if (m) return [M.round(Number(m[1])), M.round(Number(m[2])), M.round(Number(m[3]))];
    return null;
  }
  const VERTEX_SHADER = `#version 300 es
void main() {
vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

  const FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D cells;
uniform sampler2D atlas;
uniform sampler2D staticCells;
uniform sampler2D noiseTex;
uniform vec2 size;
uniform vec2 grid;
uniform vec2 cellPixels;
uniform vec2 atlasCell;
uniform float glyphCount;
uniform vec3 ink;
uniform vec3 wave;
uniform vec4 aura;
uniform vec4 optics;
uniform float auraLift;
uniform float auraPhase;
uniform float lightMode;
uniform vec4 neb0;
uniform vec4 neb1;
uniform vec4 neb2;
uniform vec4 nebOpt;
uniform float nebulaLift;
uniform vec4 ambientOpt;
uniform float uTick;
uniform float uHasWave;
uniform vec3 uSpec0;
uniform vec3 uSpec1;
uniform vec3 uSpec2;
uniform vec3 uSpec3;
out vec4 color;
vec3 spectrum(float t) {
float f = fract(t) * 4.0;
if (f < 1.0) return mix(uSpec0, uSpec1, f);
if (f < 2.0) return mix(uSpec1, uSpec2, f - 1.0);
if (f < 3.0) return mix(uSpec2, uSpec3, f - 2.0);
return mix(uSpec3, uSpec0, f - 3.0);
}
void main() {
vec2 position = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
vec2 cell = min(floor(position / cellPixels), grid - 1.0);
vec4 st = texelFetch(staticCells, ivec2(cell), 0);
float cellMask = st.r;
if (cellMask <= 0.002) { color = vec4(0.0); return; }
float bPhase = st.g * 6.2831853 + ambientOpt.z;
float breath = 1.0 - 0.12 * (1.0 + sin(bPhase));
vec2 cloudUv = vec2(cell.x * 0.0175 + ambientOpt.w, cell.y * 0.0375);
float cNoise = texture(noiseTex, cloudUv).a;
float cloud = 0.22 + 0.78 * smoothstep(0.595, 0.795, cNoise);
float alpha = ambientOpt.x * cellMask * breath * cloud;
float waveMix = 0.0;
float packed = 0.0;
if (uHasWave > 0.5) {
vec4 wData = texelFetch(cells, ivec2(cell), 0);
if (wData.r > 0.0) {
alpha += wData.r * 0.70 * cellMask * ambientOpt.y;
waveMix = wData.g;
packed = floor(wData.b * 255.0 + 0.5);
}
}
if (alpha < 0.01) { color = vec4(0.0); return; }
uint colU = uint(cell.x);
uint rowU = uint(cell.y);
uint tickU = uint(max(0.0, uTick));
uint h1 = (colU * 7u + tickU * 13u) * 374761393u + (rowU * 11u + tickU * 3u) * 668265263u;
h1 = (h1 ^ (h1 >> 13u)) * 1274126177u;
uint h2 = (colU * 131u + tickU) * 374761393u + (rowU * 197u + tickU * 7u) * 668265263u;
h2 = (h2 ^ (h2 >> 13u)) * 1274126177u;
uint u2 = (h2 ^ (h2 >> 16u)) >> 16u;
float glyph = ((h1 ^ (h1 >> 16u)) < 1288490189u)
? float((u2 * 10u) >> 16u)
: float(10u + ((u2 * 52u) >> 16u));
vec2 local = position - cell * cellPixels;
vec2 inAtlas = vec2(glyph * atlasCell.x + local.x * atlasCell.x / cellPixels.x, local.y * atlasCell.y / cellPixels.y);
float coverage = texture(atlas, inAtlas / vec2(glyphCount * atlasCell.x, atlasCell.y)).a;
if (coverage <= 0.001) { color = vec4(0.0); return; }
vec3 rgb = mix(ink, wave, waveMix);
float level = floor(packed / 32.0);
float prismAmt = level / 7.0;
float hue = (packed - level * 32.0) / 32.0;
float wAura = 0.0;
vec3 auraRgb = uSpec0;
if (aura.w > 0.001) {
vec2 rel = position - aura.xy;
float ar = max(1.0, aura.z);
if (abs(rel.x) < ar && abs(rel.y) < ar) {
float d2 = dot(rel, rel);
if (d2 < ar * ar) {
float rNorm = sqrt(d2) / ar;
float u = 1.0 - rNorm;
float s = u * u * (3.0 - 2.0 * u);
wAura = s * (0.35 + 0.65 * s);
float ang = atan(rel.y, rel.x + 1e-5) * 0.15915494 + 0.5;
auraRgb = spectrum(ang - rNorm * 0.45 + auraPhase);
}
}
}
float wNeb = 0.0;
vec3 nebAcc = vec3(0.0);
for (int i = 0; i < 3; i++) {
vec4 nb = i == 0 ? neb0 : (i == 1 ? neb1 : neb2);
float nh = i == 0 ? nebOpt.x : (i == 1 ? nebOpt.y : nebOpt.z);
if (nb.w > 0.001) {
vec2 nr = position - nb.xy;
float rad = max(1.0, nb.z);
if (abs(nr.x) < rad && abs(nr.y) < rad) {
float nd2 = dot(nr, nr);
if (nd2 < rad * rad) {
float rn = sqrt(nd2) / rad;
float u = 1.0 - rn;
float s = u * u * (3.0 - 2.0 * u);
float wi = s * (0.30 + 0.70 * s) * nb.w;
float nang = atan(nr.y, nr.x + 1e-5) * 0.15915494;
wNeb += wi;
nebAcc += spectrum(nh + nang * 0.22 - rn * 0.26) * wi;
}
}
}
}
vec3 nebRgb = wNeb > 0.0001 ? nebAcc / wNeb : uSpec0;
float wNebC = min(1.0, wNeb);
float nebT = wNebC * nebOpt.w;
float auraT = wAura * optics.x * aura.w;
float prismT = prismAmt * optics.y * optics.w * (0.88 + 0.12 * wAura);
float total = auraT + prismT + nebT;
if (lightMode > 0.5) {
alpha = min(0.88, alpha * (1.0 + (auraLift + 0.72) * wAura * aura.w + prismT * 0.62 + nebulaLift * 0.66 * wNebC));
} else if (wAura > 0.0 || wNebC > 0.0) {
alpha = min(1.0, alpha * (1.0 + auraLift * wAura * aura.w + nebulaLift * wNebC));
}
if (total > 0.0001) {
float capped = min(optics.z, total);
float mixAmt = mix(capped, min(0.96, capped * 1.36), lightMode);
vec3 tintRgb = (auraRgb * auraT + spectrum(hue) * prismT + nebRgb * nebT) / total;
rgb = mix(rgb, tintRgb, mixAmt);
}
float a = alpha * coverage;
color = vec4(rgb * a, a);
}`;
  const GL_SPECTRUM_STOPS = {
    dark: [
      [[66 / 255, 133 / 255, 244 / 255], [155 / 255, 114 / 255, 203 / 255], [234 / 255, 67 / 255, 53 / 255], [251 / 255, 188 / 255, 4 / 255]],
      [[0.580, 0.290, 0.204], [0.851, 0.467, 0.341], [0.933, 0.608, 0.478], [0.965, 0.741, 0.376]],
      [[0.106, 0.286, 0.698], [0.192, 0.525, 1.000], [0.361, 0.776, 0.988], [0.549, 0.878, 1.000]],
      [[0.357, 0.129, 0.714], [0.545, 0.361, 0.965], [0.647, 0.541, 0.973], [0.867, 0.839, 0.996]],
      [[0.573, 0.251, 0.055], [0.851, 0.467, 0.024], [0.949, 0.722, 0.294], [0.992, 0.902, 0.541]],
      [[0.392, 0.455, 0.545], [0.580, 0.639, 0.722], [0.796, 0.835, 0.882], [0.945, 0.961, 0.976]],
    ],
    light: [
      [[37 / 255, 99 / 255, 235 / 255], [124 / 255, 58 / 255, 237 / 255], [234 / 255, 67 / 255, 53 / 255], [217 / 255, 119 / 255, 6 / 255]],
      [[0.604, 0.204, 0.071], [0.761, 0.349, 0.204], [0.851, 0.467, 0.341], [0.851, 0.467, 0.024]],
      [[0.114, 0.306, 0.847], [0.145, 0.388, 0.922], [0.008, 0.518, 0.780], [0.220, 0.741, 0.973]],
      [[0.298, 0.114, 0.584], [0.427, 0.157, 0.851], [0.486, 0.227, 0.929], [0.576, 0.200, 0.918]],
      [[0.471, 0.208, 0.059], [0.706, 0.325, 0.035], [0.851, 0.467, 0.024], [0.918, 0.345, 0.047]],
      [[0.118, 0.161, 0.231], [0.200, 0.255, 0.333], [0.278, 0.333, 0.412], [0.392, 0.455, 0.545]],
    ],
  };
  function readAura(palette) {
    const cfg = palette.aura && palette.aura.active ? palette.aura : null;
    return {
      x: cfg ? Number(cfg.x || 0) : 0,
      y: cfg ? Number(cfg.y || 0) : 0,
      radius: cfg ? M.max(1, Number(cfg.radius || 230)) : 230,
      strength: cfg ? M.max(0, M.min(1, Number(cfg.strength ?? 1))) : 0,
    };
  }
  function isSoftwareWebGL(gl) {
    try {
      let info = String(gl.getParameter(gl.RENDERER) || '');
      const dbg = gl.getExtension && gl.getExtension('WEBGL_debug_renderer_info');
      if (dbg) {
        const unmasked = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
        if (unmasked) info += ' ' + unmasked;
      }
      return /swiftshader|llvmpipe|softpipe|software|basic render driver|mesa offscreen|subzero/i.test(info);
    } catch {
      return false;
    }
  }
  function createWebGL2Renderer(canvas, columns, rows) {
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'low-power' });
    if (!gl || gl.isContextLost?.()) return null;
    const isSoftware = isSoftwareWebGL(gl);
    const atlasCanvas = canvas.ownerDocument.createElement('canvas');
    const atlasContext = atlasCanvas.getContext('2d');
    if (!atlasContext) return null;
    const data = new Uint8Array(columns * rows * 4);
    let program, cellTexture, atlasTexture, staticTexture, noiseTexture, uniforms, atlasKey = '';
    let staticUploaded = false;
    let lastW = -1, lastH = -1, lastDpr = -1, lastDark = -1, lastSpec = -1;
    let lastInkKey = -1, lastWaveKey = -1;
    function compile(type, source) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, source);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || 'shader compile error');
      return sh;
    }
    function createTex(unit, filter, wrap = gl.CLAMP_TO_EDGE) {
      const tex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      return tex;
    }
    function free() {
      if (program) gl.deleteProgram(program);
      if (cellTexture) gl.deleteTexture(cellTexture);
      if (atlasTexture) gl.deleteTexture(atlasTexture);
      if (staticTexture) gl.deleteTexture(staticTexture);
      if (noiseTexture) gl.deleteTexture(noiseTexture);
      program = cellTexture = atlasTexture = staticTexture = noiseTexture = null;
      staticUploaded = false;
    }
    function build() {
      free();
      program = gl.createProgram();
      const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER);
      const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (typeof gl.deleteShader === 'function') {
        gl.deleteShader(vs);
        gl.deleteShader(fs);
      }
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'program link error');
      gl.useProgram(program);
      uniforms = {};
      for (const name of ['cells', 'atlas', 'staticCells', 'noiseTex', 'size', 'grid', 'cellPixels', 'atlasCell', 'glyphCount', 'ink', 'wave', 'aura', 'optics', 'auraLift', 'auraPhase', 'lightMode', 'neb0', 'neb1', 'neb2', 'nebOpt', 'nebulaLift', 'ambientOpt', 'uTick', 'uHasWave', 'uSpec0', 'uSpec1', 'uSpec2', 'uSpec3']) {
        uniforms[name] = gl.getUniformLocation(program, name);
      }
      cellTexture = createTex(0, gl.NEAREST);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, columns, rows);
      atlasTexture = createTex(1, gl.LINEAR);
      staticTexture = createTex(2, gl.NEAREST);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, columns, rows);
      noiseTexture = createTex(3, gl.LINEAR, gl.REPEAT);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, NOISE_TEX_SIZE, NOISE_TEX_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, getSharedNoiseTexData());
      gl.uniform1i(uniforms.cells, 0);
      gl.uniform1i(uniforms.atlas, 1);
      gl.uniform1i(uniforms.staticCells, 2);
      gl.uniform1i(uniforms.noiseTex, 3);
      atlasKey = '';
      staticUploaded = false;
      lastW = lastH = lastDpr = lastDark = lastSpec = -1;
      lastInkKey = lastWaveKey = -1;
    }
    function buildAtlas(font, dpr) {
      const key = font + '|' + dpr;
      if (key === atlasKey) return;
      const width = M.ceil(RIPPLE.cellWidth * dpr);
      const height = M.ceil(RIPPLE.cellHeight * dpr);
      atlasCanvas.width = width * GLYPHS.length;
      atlasCanvas.height = height;
      atlasContext.setTransform(width / RIPPLE.cellWidth, 0, 0, height / RIPPLE.cellHeight, 0, 0);
      atlasContext.clearRect(0, 0, RIPPLE.cellWidth * GLYPHS.length, RIPPLE.cellHeight);
      atlasContext.font = `${RIPPLE.fontSize}px ${font}`;
      atlasContext.textBaseline = 'middle';
      atlasContext.textAlign = 'center';
      atlasContext.fillStyle = '#fff';
      for (let i = 0; i < GLYPHS.length; i++) {
        atlasContext.fillText(GLYPHS[i], i * RIPPLE.cellWidth + RIPPLE.cellWidth / 2, RIPPLE.cellHeight / 2);
      }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, atlasTexture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlasCanvas);
      gl.uniform2f(uniforms.atlasCell, width, height);
      gl.uniform1f(uniforms.glyphCount, GLYPHS.length);
      atlasKey = key;
    }
    try {
      build();
    } catch {
      try { free(); } catch {}
      return null;
    }
    return {
      mode: 'webgl2',
      isSoftware,
      data,
      build,
      isContextLost: () => Boolean(gl.isContextLost?.()),
      draw(palette, dpr, uploadCells = true, dirtyRows = null, gpuParams = null) {
        if (!program || gl.isContextLost?.()) return;
        buildAtlas(palette.fontFamily, dpr);
        const w = canvas.width;
        const h = canvas.height;
        if (w !== lastW || h !== lastH || dpr !== lastDpr) {
          gl.viewport(0, 0, w, h);
          gl.uniform2f(uniforms.size, w, h);
          gl.uniform2f(uniforms.grid, columns, rows);
          gl.uniform2f(uniforms.cellPixels, RIPPLE.cellWidth * dpr, RIPPLE.cellHeight * dpr);
          lastW = w;
          lastH = h;
          lastDpr = dpr;
        }
        const inkKey = ((palette.ink[0] & 255) << 16) | ((palette.ink[1] & 255) << 8) | (palette.ink[2] & 255);
        if (inkKey !== lastInkKey) {
          gl.uniform3f(uniforms.ink, palette.ink[0] / 255, palette.ink[1] / 255, palette.ink[2] / 255);
          lastInkKey = inkKey;
        }
        const waveKey = ((palette.wave[0] & 255) << 16) | ((palette.wave[1] & 255) << 8) | (palette.wave[2] & 255);
        if (waveKey !== lastWaveKey) {
          gl.uniform3f(uniforms.wave, palette.wave[0] / 255, palette.wave[1] / 255, palette.wave[2] / 255);
          lastWaveKey = waveKey;
        }
        const aura = readAura(palette);
        const amb = Number.isFinite(Number(palette.ambientIntensity)) ? M.max(0, M.min(1, Number(palette.ambientIntensity))) : 1;
        const specCode = Number(palette.spectrumCode ?? 0);
        gl.uniform4f(uniforms.aura, aura.x * dpr, aura.y * dpr, aura.radius * dpr, aura.strength * amb);
        gl.uniform4f(uniforms.optics, RIPPLE.auraTint * (specCode === 5 ? 0.55 : 1), RIPPLE.prismTint * (specCode === 5 ? 0.45 : 1), RIPPLE.prismCap, palette.prismStrength);
        gl.uniform1f(uniforms.auraLift, RIPPLE.auraLift * amb * (palette.auraLiftScale ?? 1));
        gl.uniform1f(uniforms.auraPhase, palette.auraPhase || 0);
        const darkVal = palette.dark === false ? 1 : 0;
        if (darkVal !== lastDark || specCode !== lastSpec) {
          if (darkVal !== lastDark) {
            gl.uniform1f(uniforms.lightMode, darkVal);
          }
          const idx = specCode > 4.5 ? 5 : specCode > 3.5 ? 4 : specCode > 2.5 ? 3 : specCode > 1.5 ? 2 : specCode > 0.5 ? 1 : 0;
          const stops = (darkVal > 0.5 ? GL_SPECTRUM_STOPS.light : GL_SPECTRUM_STOPS.dark)[idx];
          gl.uniform3f(uniforms.uSpec0, stops[0][0], stops[0][1], stops[0][2]);
          gl.uniform3f(uniforms.uSpec1, stops[1][0], stops[1][1], stops[1][2]);
          gl.uniform3f(uniforms.uSpec2, stops[2][0], stops[2][1], stops[2][2]);
          gl.uniform3f(uniforms.uSpec3, stops[3][0], stops[3][1], stops[3][2]);
          lastDark = darkVal;
          lastSpec = specCode;
        }
        const neb = palette.nebula;
        const n0 = neb && neb[0];
        const n1 = neb && neb[1];
        const n2 = neb && neb[2];
        gl.uniform4f(uniforms.neb0, n0 ? n0.x * dpr : 0, n0 ? n0.y * dpr : 0, n0 ? n0.radius * dpr : 1, n0 ? n0.strength * amb : 0);
        gl.uniform4f(uniforms.neb1, n1 ? n1.x * dpr : 0, n1 ? n1.y * dpr : 0, n1 ? n1.radius * dpr : 1, n1 ? n1.strength * amb : 0);
        gl.uniform4f(uniforms.neb2, n2 ? n2.x * dpr : 0, n2 ? n2.y * dpr : 0, n2 ? n2.radius * dpr : 1, n2 ? n2.strength * amb : 0);
        const nebL = palette.nebulaLiftScale ?? 1;
        gl.uniform4f(uniforms.nebOpt, n0 ? n0.hue : 0, n1 ? n1.hue : 0, n2 ? n2.hue : 0, RIPPLE.nebulaTint * amb * (specCode === 5 ? 0.45 : 1) * (0.35 + 0.65 * nebL));
        gl.uniform1f(uniforms.nebulaLift, RIPPLE.nebulaLift * amb * nebL);
        if (gpuParams) {
          gl.uniform4f(uniforms.ambientOpt, gpuParams.idleThemeScale, gpuParams.themeScale, gpuParams.breathOmega, gpuParams.cloudDriftUv);
          gl.uniform1f(uniforms.uTick, gpuParams.tick);
          gl.uniform1f(uniforms.uHasWave, gpuParams.hasWave ? 1 : 0);
          if ((!staticUploaded || gpuParams.uploadStatic) && gpuParams.staticData) {
            gl.activeTexture(gl.TEXTURE2);
            gl.bindTexture(gl.TEXTURE_2D, staticTexture);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, columns, rows, gl.RGBA, gl.UNSIGNED_BYTE, gpuParams.staticData);
            staticUploaded = true;
          }
        }
        if (uploadCells === true) {
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, cellTexture);
          if (dirtyRows && dirtyRows.r0 <= dirtyRows.r1 && dirtyRows.r0 >= 0 && dirtyRows.r1 < rows) {
            const r0 = dirtyRows.r0;
            const rowCount = dirtyRows.r1 - r0 + 1;
            if (rowCount < rows) {
              gl.texSubImage2D(
                gl.TEXTURE_2D,
                0,
                0,
                r0,
                columns,
                rowCount,
                gl.RGBA,
                gl.UNSIGNED_BYTE,
                data.subarray(r0 * columns * 4, (dirtyRows.r1 + 1) * columns * 4)
              );
            } else {
              gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, columns, rows, gl.RGBA, gl.UNSIGNED_BYTE, data);
            }
          } else {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, columns, rows, gl.RGBA, gl.UNSIGNED_BYTE, data);
          }
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      },
      dispose(keep) {
        free();
        if (!keep) try { gl.getExtension?.('WEBGL_lose_context')?.loseContext?.(); } catch {}
      },
    };
  }
  const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  function create2DRenderer(canvas, columns, rows) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const doc = canvas.ownerDocument;
    const atlas = doc && doc.createElement ? doc.createElement('canvas') : null;
    const atlasCtx = atlas ? atlas.getContext('2d', { willReadFrequently: true }) : null;
    if (!atlasCtx) return null;
    const data = new Uint8Array(columns * rows * 4);
    const auraTintRgb = [0, 0, 0];
    const prismTintRgb = [0, 0, 0];
    const nebSampleRgb = [0, 0, 0];
    const nebLobeScaled = [
      { x: 0, y: 0, r: 1, r2: 1, s: 0, hue: 0 },
      { x: 0, y: 0, r: 1, r2: 1, s: 0, hue: 0 },
      { x: 0, y: 0, r: 1, r2: 1, s: 0, hue: 0 },
    ];
    let mask = null;
    let atlasKey = '';
    let gw = 1;
    let gh = 1;
    let image = null;
    let pixels = null;
    function buildAtlas(font, dpr) {
      const key = font + '|' + dpr;
      if (key === atlasKey && mask) return;
      const { cellWidth, cellHeight } = RIPPLE;
      gw = M.max(1, M.ceil(cellWidth * dpr));
      gh = M.max(1, M.ceil(cellHeight * dpr));
      atlas.width = gw * GLYPHS.length;
      atlas.height = gh;
      atlasCtx.setTransform(gw / cellWidth, 0, 0, gh / cellHeight, 0, 0);
      atlasCtx.clearRect(0, 0, cellWidth * GLYPHS.length, cellHeight);
      atlasCtx.font = `${RIPPLE.fontSize}px ${font}`;
      atlasCtx.textBaseline = 'middle';
      atlasCtx.textAlign = 'center';
      atlasCtx.fillStyle = '#fff';
      for (let i = 0; i < GLYPHS.length; i++) {
        atlasCtx.fillText(GLYPHS[i], i * cellWidth + cellWidth / 2, cellHeight / 2);
      }
      const src = atlasCtx.getImageData(0, 0, atlas.width, gh).data;
      const stride = atlas.width;
      mask = new Uint8Array(GLYPHS.length * gw * gh);
      for (let g = 0; g < GLYPHS.length; g++) {
        for (let y = 0; y < gh; y++) {
          for (let x = 0; x < gw; x++) {
            mask[(g * gh + y) * gw + x] = src[(y * stride + g * gw + x) * 4 + 3];
          }
        }
      }
      atlasKey = key;
    }
    function ensureImage() {
      if (!image || image.width !== canvas.width || image.height !== canvas.height) {
        image = ctx.createImageData(M.max(1, canvas.width), M.max(1, canvas.height));
        pixels = new Uint32Array(image.data.buffer);
      }
    }
    return {
      mode: '2d',
      isSoftware: true,
      data,
      build() { atlasKey = ''; },
      draw(palette, dpr) {
        buildAtlas(palette.fontFamily, dpr);
        ensureImage();
        pixels.fill(0);
        const W = image.width;
        const H = image.height;
        const ink = palette.ink;
        const wave = palette.wave;
        const isLight = palette.dark === false;
        const amb = Number.isFinite(Number(palette.ambientIntensity)) ? M.max(0, M.min(1, Number(palette.ambientIntensity))) : 1;
        const specCode = Number(palette.spectrumCode ?? 0);
        const aura = readAura(palette);
        const auraStrength = aura.strength * amb;
        const auraOn = auraStrength > 0.001;
        const auraPhase = palette.auraPhase || 0;
        const ax = aura.x * dpr;
        const ay = aura.y * dpr;
        const ar = aura.radius * dpr;
        const ar2 = ar * ar;
        const nebSrc = amb > 0.001 ? palette.nebula : null;
        let nebActiveCount = 0;
        for (let i = 0; i < 3; i++) {
          const srcLobe = nebSrc && nebSrc[i];
          const dstLobe = nebLobeScaled[i];
          if (srcLobe && srcLobe.strength * amb > 0.001) {
            dstLobe.x = srcLobe.x * dpr;
            dstLobe.y = srcLobe.y * dpr;
            dstLobe.r = M.max(1, srcLobe.radius * dpr);
            dstLobe.r2 = dstLobe.r * dstLobe.r;
            dstLobe.s = srcLobe.strength * amb;
            dstLobe.hue = srcLobe.hue;
            nebActiveCount++;
          } else {
            dstLobe.s = 0;
          }
        }
        const auraTintScale = RIPPLE.auraTint * (specCode === 5 ? 0.55 : 1);
        const auraLiftScale = RIPPLE.auraLift * (palette.auraLiftScale ?? 1);
        const nebL = palette.nebulaLiftScale ?? 1;
        const nebTintScale = RIPPLE.nebulaTint * amb * (specCode === 5 ? 0.45 : 1) * (0.35 + 0.65 * nebL);
        const nebLiftScale = RIPPLE.nebulaLift * amb * nebL;
        const prismGain = RIPPLE.prismTint * palette.prismStrength * (specCode === 5 ? 0.45 : 1);
        const stepX = RIPPLE.cellWidth * dpr;
        const stepY = RIPPLE.cellHeight * dpr;
        const cellArea = gw * gh;
        for (let r = 0; r < rows; r++) {
          const dy0 = M.round(r * stepY);
          if (dy0 >= H) break;
          const hRows = M.min(gh, H - dy0);
          const cyPx = r * stepY + stepY / 2;
          const py = cyPx - ay;
          const py2 = py * py;
          const ndy0 = cyPx - nebLobeScaled[0].y;
          const ndy1 = cyPx - nebLobeScaled[1].y;
          const ndy2 = cyPx - nebLobeScaled[2].y;
          const ndy02 = ndy0 * ndy0;
          const ndy12 = ndy1 * ndy1;
          const ndy22 = ndy2 * ndy2;
          for (let c = 0; c < columns; c++) {
            const at = (r * columns + c) * 4;
            let alpha = data[at + 1] / 255;
            if (alpha <= 0) continue;
            const mixT = data[at + 2] / 255;
            let cr = ink[0] + (wave[0] - ink[0]) * mixT;
            let cg = ink[1] + (wave[1] - ink[1]) * mixT;
            let cb = ink[2] + (wave[2] - ink[2]) * mixT;
            const packed = data[at + 3];
            const cxPx = c * stepX + stepX / 2;
            let wAura = 0;
            let auraT = 0;
            let auraHue = 0;
            if (auraOn) {
              const px = cxPx - ax;
              const d2 = px * px + py2;
              if (d2 < ar2) {
                const rNorm = M.sqrt(d2) / ar;
                const u = 1 - rNorm;
                const s = u * u * (3 - 2 * u);
                wAura = s * (0.35 + 0.65 * s);
                auraT = wAura * auraTintScale * auraStrength;
                const ang = M.atan2(py, px + 1e-5) / TAU + 0.5;
                auraHue = ang - rNorm * 0.45 + auraPhase;
              }
            }
            let wNeb = 0;
            let nebR = 0;
            let nebG = 0;
            let nebB = 0;
            if (nebActiveCount > 0) {
              for (let i = 0; i < 3; i++) {
                const lb = nebLobeScaled[i];
                if (lb.s <= 0) continue;
                const ndx = cxPx - lb.x;
                const ndy = i === 0 ? ndy0 : (i === 1 ? ndy1 : ndy2);
                const nd2 = ndx * ndx + (i === 0 ? ndy02 : (i === 1 ? ndy12 : ndy22));
                if (nd2 < lb.r2) {
                  const rn = M.sqrt(nd2) / lb.r;
                  const u = 1 - rn;
                  const s = u * u * (3 - 2 * u);
                  const wi = s * (0.30 + 0.70 * s) * lb.s;
                  const nang = M.atan2(ndy, ndx + 1e-5) / TAU;
                  spectrumRgb(lb.hue + nang * 0.22 - rn * 0.26, nebSampleRgb, !isLight, specCode);
                  wNeb += wi;
                  nebR += nebSampleRgb[0] * wi;
                  nebG += nebSampleRgb[1] * wi;
                  nebB += nebSampleRgb[2] * wi;
                }
              }
            }
            const wNebC = wNeb > 1 ? 1 : wNeb;
            const nebT = wNebC * nebTintScale;
            const prismT = packed > 31 ? ((packed >> 5) / PRISM_LEVELS) * prismGain * (0.88 + 0.12 * wAura) : 0;
            if (isLight) {
              alpha = M.min(0.88, alpha * (1 + (auraLiftScale + 0.72) * wAura * auraStrength + prismT * 0.62 + nebLiftScale * 0.66 * wNebC));
            } else if (wAura > 0 || wNebC > 0) {
              alpha = M.min(1, alpha * (1 + auraLiftScale * wAura * auraStrength + nebLiftScale * wNebC));
            }
            const total = auraT + prismT + nebT;
            if (total > 0.0001) {
              const capped = M.min(RIPPLE.prismCap, total);
              const mixAmt = isLight ? M.min(0.96, capped * 1.36) : capped;
              if (auraT > 0) spectrumRgb(auraHue, auraTintRgb, !isLight, specCode);
              if (prismT > 0) spectrumRgb((packed & 31) / HUE_LEVELS, prismTintRgb, !isLight, specCode);
              const nr = wNeb > 0.0001 ? nebR / wNeb : 0;
              const ng = wNeb > 0.0001 ? nebG / wNeb : 0;
              const nb = wNeb > 0.0001 ? nebB / wNeb : 0;
              const tr = (auraTintRgb[0] * auraT + prismTintRgb[0] * prismT + nr * nebT) / total;
              const tg = (auraTintRgb[1] * auraT + prismTintRgb[1] * prismT + ng * nebT) / total;
              const tb = (auraTintRgb[2] * auraT + prismTintRgb[2] * prismT + nb * nebT) / total;
              cr += (tr - cr) * mixAmt;
              cg += (tg - cg) * mixAmt;
              cb += (tb - cb) * mixAmt;
            }
            const a8 = M.round(alpha * 256);
            const R = M.round(cr) & 255;
            const G = M.round(cg) & 255;
            const B = M.round(cb) & 255;
            const rgb = LITTLE_ENDIAN ? (B << 16) | (G << 8) | R : (R << 24) | (G << 16) | (B << 8);
            const dx0 = M.round(c * stepX);
            if (dx0 >= W) continue;
            const wCols = M.min(gw, W - dx0);
            const m0 = (data[at] % GLYPHS.length) * cellArea;
            let o = dy0 * W + dx0;
            for (let y = 0, m = m0; y < hRows; y++, m += gw, o += W) {
              for (let x = 0; x < wCols; x++) {
                const v = mask[m + x];
                if (v === 0) continue;
                const av = (v * a8) >> 8;
                pixels[o + x] = LITTLE_ENDIAN ? ((av << 24) | rgb) >>> 0 : (rgb | av) >>> 0;
              }
            }
          }
        }
        ctx.putImageData(image, 0, 0);
      },
      dispose() {},
    };
  }
  function normalizeZones(zones) {
    if (!Array.isArray(zones)) return [];
    const out = [];
    for (const z of zones) {
      if (!z) continue;
      const x = Number(z.x);
      const y = Number(z.y);
      const w = Number(z.w ?? z.width);
      const h = Number(z.h ?? z.height);
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
      out.push({
        x,
        y,
        w,
        h,
        alpha: Number.isFinite(Number(z.alpha)) ? M.max(0, M.min(1, Number(z.alpha))) : RIPPLE.calmAlpha,
        feather: Number.isFinite(Number(z.feather)) ? M.max(1, Number(z.feather)) : RIPPLE.calmFeather,
      });
    }
    return out;
  }
  function zonesKey(list) {
    let key = '';
    for (const z of list) key += `${Math.round(z.x)},${Math.round(z.y)},${Math.round(z.w)},${Math.round(z.h)},${z.alpha},${z.feather};`;
    return key;
  }
  function clampFinite(val, fallback, min, max) {
    const n = Number(val);
    return Number.isFinite(n) ? M.max(min, M.min(max, n)) : fallback;
  }
  function isCanvasDocHidden(canvas) {
    const owner = canvas && canvas.ownerDocument;
    if (owner && typeof owner.hidden === 'boolean') return owner.hidden;
    return typeof document !== 'undefined' && Boolean(document && document.hidden === true);
  }
  function createGlyphField(canvas, columns, rows, waves, options) {
    columns = clampDim(columns);
    rows = clampDim(rows);
    const force2D = Boolean(options && (options.prefer2D || options.force2D)) || (typeof globalThis !== 'undefined' && globalThis.__agRippleForce2D === true);
    const renderer = (columns > 0 && rows > 0)
      ? ((force2D ? null : createWebGL2Renderer(canvas, columns, rows)) || create2DRenderer(canvas, columns, rows))
      : null;
    const { cellWidth, cellHeight } = RIPPLE;
    const cells = columns * rows;
    const isGl2 = Boolean(renderer && renderer.mode === 'webgl2');
    const glow = new Float32Array(cells);
    const patch = new Float32Array(cells);
    const glyphs = isGl2 ? null : new Uint8Array(cells);
    const edge = new Float32Array(cells);
    const mask = new Float32Array(cells);
    const breathSin = isGl2 ? null : new Float32Array(cells);
    const breathCos = isGl2 ? null : new Float32Array(cells);
    const staticData = isGl2 ? new Uint8Array(cells * 4) : null;
    const wasLit = new Uint8Array(cells);
    let staticDirty = isGl2;
    let lastIdleRefreshMs = -Infinity;
    let lastIdleDark = null;
    let lastIdleAlphaScale = -1;
    const noiseData2D = isGl2 ? null : getSharedNoiseTexData();
    const nebulaState = [
      { x: 0, y: 0, radius: 1, strength: 0, hue: 0 },
      { x: 0, y: 0, radius: 1, strength: 0, hue: 0 },
      { x: 0, y: 0, radius: 1, strength: 0, hue: 0 },
    ];
    const effective = { dark: true, ink: [0, 0, 0], wave: [0, 0, 0], fontFamily: 'monospace', aura: null, nebula: nebulaState, prismStrength: 1, auraPhase: 0, ambientIntensity: 1, spectrumCode: 0, alphaScale: 1, nebulaLiftScale: 1, auraLiftScale: 1 };
    const gpuParamsScratch = { idleThemeScale: 0, themeScale: 1, breathOmega: 0, cloudDriftUv: 0, tick: 0, hasWave: false, staticData, uploadStatic: false };
    let lastNebulaEnabled = true;
    let instanceZones = normalizeZones(options && options.calmZones);
    let appliedKey = null;
    let lastZonesRef = null;
    let lastZonesNormalized = [];
    let lastTick = -1;
    let lastDraw = -Infinity;
    let glowing = false;
    let prismBurst = 0;
    let stale = true;
    let lastDrift = -Infinity;
    let litR0 = rows;
    let litR1 = -1;
    let litC0 = columns;
    let litC1 = -1;
    const wBounds = [0, -1, 0, -1];
    const dirtyRowRange = { r0: 0, r1: -1 };
    const cloudFlat = isGl2 ? null : new Float32Array(cells);
    const cloudMask = isGl2 ? null : new Float32Array(cells);
    let cloudMaskDirty = !isGl2;
    const featherCols = M.max(1, columns * RIPPLE.edgeFeather);
    const featherRows = M.max(1, rows * RIPPLE.edgeFeather);
    const invTau = 1 / TAU;
    for (let row = 0; row < rows; row++) {
      const y = row * cellHeight + cellHeight / 2;
      const ey = smooth((M.min(row, rows - 1 - row) + 0.5) / featherRows);
      const rowBase = row * columns;
      for (let column = 0; column < columns; column++) {
        const cell = rowBase + column;
        const x = column * cellWidth + cellWidth / 2;
        patch[cell] = patchClear(x, y);
        const ex = smooth((M.min(column, columns - 1 - column) + 0.5) / featherCols);
        edge[cell] = ex * ey;
        mask[cell] = edge[cell];
        const phase = fractalNoise(x / RIPPLE.breathScale + 53, y / RIPPLE.breathScale + 71) * TAU * 1.7;
        if (isGl2) {
          const at = cell << 2;
          const pNorm = phase * invTau;
          staticData[at] = M.max(0, M.min(255, (mask[cell] * 255 + 0.5) | 0));
          staticData[at + 1] = M.max(0, M.min(255, ((pNorm - M.floor(pNorm)) * 255 + 0.5) | 0));
          staticData[at + 2] = 255;
          staticData[at + 3] = 255;
        } else {
          breathSin[cell] = M.sin(phase);
          breathCos[cell] = M.cos(phase);
        }
      }
    }
    function applyZones(list) {
      const key = zonesKey(list);
      if (key === appliedKey) return;
      appliedKey = key;
      for (let row = 0; row < rows; row++) {
        const y = row * cellHeight + cellHeight / 2;
        for (let column = 0; column < columns; column++) {
          const cell = row * columns + column;
          const x = column * cellWidth + cellWidth / 2;
          let calm = 1;
          for (let i = 0; i < list.length; i++) {
            const z = list[i];
            const dx = M.max(z.x - x, 0, x - (z.x + z.w));
            const dy = M.max(z.y - y, 0, y - (z.y + z.h));
            const signed = dx > 0 || dy > 0
              ? M.sqrt(dx * dx + dy * dy)
              : -M.min(x - z.x, z.x + z.w - x, y - z.y, z.y + z.h - y);
            if (signed >= z.feather) continue;
            const inset = z.feather * 0.35;
            const t = smooth((signed + inset) / (z.feather + inset));
            const f = z.alpha + (1 - z.alpha) * t;
            if (f < calm) calm = f;
          }
          mask[cell] = edge[cell] * calm;
          if (isGl2) staticData[cell << 2] = M.max(0, M.min(255, (mask[cell] * 255 + 0.5) | 0));
        }
      }
      if (isGl2) staticDirty = true;
      else cloudMaskDirty = true;
      stale = true;
    }
    function resolveZones(palette) {
      const source = palette && Array.isArray(palette.calmZones) ? palette.calmZones : null;
      if (!source) return instanceZones;
      if (source !== lastZonesRef) {
        lastZonesRef = source;
        lastZonesNormalized = normalizeZones(source);
      }
      return lastZonesNormalized;
    }
    const onContextLost = (e) => { e?.preventDefault?.(); try { options?.onContextLost?.(e); } catch {} };
    const onContextRestored = () => { try { renderer?.build?.(); } catch {} if (isGl2) staticDirty = true; stale = true; };
    if (canvas && canvas.addEventListener) {
      canvas.addEventListener('webglcontextlost', onContextLost);
      canvas.addEventListener('webglcontextrestored', onContextRestored);
    }
    function tickAt(now, still) {
      return still ? 0 : M.floor((now / 1000) * RIPPLE.changeRate);
    }
    function prepareEffective(palette, seconds, still) {
      const dark = palette.dark !== false;
      const rawSpec = palette.spectrum ?? palette.accentTone ?? palette.accent;
      const specCode =
        rawSpec !== undefined && rawSpec !== null
          ? resolveHorizonSpectrumCode(rawSpec)
          : detectHostSpectrumCode(canvas, dark);
      const ambient =
        palette.ambientIntensity !== undefined
          ? clampFinite(palette.ambientIntensity, 1, 0, 1)
          : 1;
      const ink = palette.ink || [146, 148, 156];
      const wave = palette.wave || [214, 218, 228];
      const useCoolLightMix = !dark && (specCode === 0 || specCode === 2);
      const mix = useCoolLightMix ? RIPPLE.lightCoolMix : 0;
      for (let i = 0; i < 3; i++) {
        effective.ink[i] = M.round(ink[i] + (RIPPLE.lightInkCool[i] - ink[i]) * mix);
        effective.wave[i] = M.round(wave[i] + (RIPPLE.lightWaveCool[i] - wave[i]) * mix * 0.65);
      }
      const c = palette.conv === true, cl01 = (v, d) => (v !== undefined ? clampFinite(v, 1, 0, 1) : d);
      effective.dark = dark;
      effective.fontFamily = palette.fontFamily || 'monospace';
      effective.aura = ambient <= 0.001 ? null : (palette.aura || null);
      effective.ambientIntensity = ambient;
      effective.spectrumCode = specCode;
      effective.alphaScale = cl01(palette.alphaScale, c ? (ambient <= 0.001 ? 0 : 0.85) : 1);
      effective.nebulaLiftScale = cl01(palette.nebulaLiftScale, c ? 0.75 : 1);
      effective.auraLiftScale = cl01(palette.auraLiftScale, c ? 0.75 : 1);
      if (palette.nebula === false || ambient <= 0.001) {
        effective.nebula = null;
        lastNebulaEnabled = false;
      } else {
        effective.nebula = computeNebulaLobes(seconds, columns * cellWidth, rows * cellHeight, Boolean(still), nebulaState);
        lastNebulaEnabled = true;
      }
      const ps = Number(palette.prismStrength ?? (palette.aura && palette.aura.active ? palette.aura.strength : 1));
      effective.prismStrength = (Number.isFinite(ps) ? M.max(0, M.min(1, ps)) : 1) * ambient;
      const ph = Number.isFinite(Number(palette.auraPhase)) ? Number(palette.auraPhase) : seconds * 0.12;
      effective.auraPhase = ph - M.floor(ph);
      return effective;
    }
    function isFieldBusy() {
      return Boolean(waves && waves.active()) || glowing || prismBurst > 0;
    }
    return {
      mode: renderer ? renderer.mode : 'none',
      isSoftware: Boolean(renderer && renderer.isSoftware),
      isContextLost: () => Boolean(renderer && renderer.isContextLost && renderer.isContextLost()),
      invalidate() { stale = true; },
      setCalmZones(zones) {
        instanceZones = normalizeZones(zones);
        stale = true;
      },
      busy: isFieldBusy,
      isSettled: () => !isFieldBusy(),
      triggerLiftoffBurst(normX = 0.5, normY = 0.62) {
        if (!waves || typeof waves.disturb !== 'function' || columns <= 0 || rows <= 0) return false;
        const nx = clampFinite(normX, 0.5, 0, 1);
        const ny = clampFinite(normY, 0.62, 0, 1);
        const col = M.max(0, M.min(columns - 1, M.round(nx * (columns - 1))));
        const row = M.max(0, M.min(rows - 1, M.round(ny * (rows - 1))));
        waves.disturb(col, row, {
          amplitudeScale: 1.55,
          radiusScale: 1.45,
          duration: 0.42,
          frequency: 6.4,
          loadWeight: 0.22,
        });
        waves.disturb(col, M.max(0, row - 1), {
          amplitudeScale: 1.28,
          radiusScale: 2.35,
          duration: 0.56,
          frequency: 4.5,
          delay: 0.035,
          loadWeight: 0.22,
        });
        prismBurst = 1;
        stale = true;
        return true;
      },
      triggerTideSwell() {
        if (!waves || typeof waves.disturb !== 'function' || columns <= 0 || rows <= 0) return false;
        const baseRow = M.max(0, rows - 1 - M.min(2, M.floor(rows * 0.06)));
        const anchors = [
          { nx: 0.5, delay: 0, amp: 0.78, rad: 1.32, dur: 0.62, freq: 3.2 },
          { nx: 0.22, delay: 0.07, amp: 0.66, rad: 1.18, dur: 0.6, freq: 3.1 },
          { nx: 0.78, delay: 0.14, amp: 0.66, rad: 1.18, dur: 0.6, freq: 3.1 },
        ];
        for (let i = 0; i < anchors.length; i++) {
          const a = anchors[i];
          const col = M.max(0, M.min(columns - 1, M.round(a.nx * (columns - 1))));
          waves.disturb(col, baseRow, {
            amplitudeScale: a.amp,
            radiusScale: a.rad,
            duration: a.dur,
            frequency: a.freq,
            delay: a.delay,
            loadWeight: 0.16,
          });
        }
        stale = true;
        return true;
      },
      needsDraw(now, still) {
        if (isCanvasDocHidden(canvas)) return false;
        if (stale || isFieldBusy() || tickAt(now, still) !== lastTick) return true;
        if (still || !lastNebulaEnabled) return false;
        return M.abs(now - lastDraw) >= RIPPLE.nebulaFrameMs;
      },
      draw(now, palette, still) {
        if (columns <= 0 || rows <= 0 || isCanvasDocHidden(canvas)) return;
        const rawDt = lastDraw > -Infinity ? M.max(0, (now - lastDraw) / 1000) : 0;
        if (!renderer) {
          // 无渲染上下文时依然准确推进尾迹与爆发增益衰减，防止 busy() 永久卡 true
          if (!waves.active()) {
            glowing = false;
            prismBurst = 0;
          } else if (prismBurst > 0) {
            prismBurst = still ? 0 : prismBurst * M.exp(-M.max(0.016, rawDt) / 0.38);
            if (prismBurst < 0.015) prismBurst = 0;
          }
          lastDraw = now;
          stale = false;
          return;
        }
        applyZones(resolveZones(palette || {}));
        const seconds = still ? 0 : now / 1000;
        const eff = prepareEffective(palette || {}, seconds, still);
        const burst = prismBurst;
        if (burst > 0) {
          eff.prismStrength = M.min(1.35, M.max(eff.prismStrength, 0.96) + 0.34 * burst);
        }
        const tick = tickAt(now, still);
        const waveActive = waves.active();
        const idleAlpha = eff.dark ? RIPPLE.idleAlphaDark : RIPPLE.idleAlphaLight;
        const themeScale = (eff.dark ? 1 : RIPPLE.lightAlphaScale) * eff.alphaScale;
        const idleThemeScale = idleAlpha * themeScale;
        const omega = (TAU / RIPPLE.breathPeriod) * seconds;

        // WebGL2 GPU-resident fast path: breathing, cloud drift, static mask, and 2Hz glyph hashing run 100% in fragment shader
        if (isGl2) {
          gpuParamsScratch.idleThemeScale = idleThemeScale;
          gpuParamsScratch.themeScale = themeScale;
          gpuParamsScratch.breathOmega = omega;
          gpuParamsScratch.cloudDriftUv = (seconds * RIPPLE.cloudDrift) / 400;
          gpuParamsScratch.tick = tick;
          gpuParamsScratch.uploadStatic = staticDirty;
          const hadLit = litR0 <= litR1;
          if (!waveActive && !glowing && !hadLit && burst <= 0) {
            gpuParamsScratch.hasWave = false;
            renderer.draw(eff, canvas.width / (columns * cellWidth), false, null, gpuParamsScratch);
            staticDirty = false;
            lastTick = tick;
            lastDraw = now;
            stale = false;
            return;
          }
          const decay = still
            ? 0
            : (rawDt > 0 ? M.exp(-rawDt / RIPPLE.glowDecay) : (waveActive ? 1 : 0.88));
          const cap = RIPPLE.waveAlphaCap;
          const slopeScale = RIPPLE.prismSlopeScale;
          const prismThreshold = M.min(0.95, M.max(0, RIPPLE.prismThreshold * (1 - 0.38 * burst)));
          const crestScale = 0.78 + 0.34 * burst;
          const bandScale = RIPPLE.prismBands / TAU;
          const invCap = 1 / cap;
          const inv2CellW = 1 / (2 * cellWidth);
          const inv2CellH = 1 / (2 * cellHeight);
          const invPrismSpan = 1 / M.max(1e-4, 1 - prismThreshold);
          const height = waves.height;
          const { data } = renderer;
          let rStart = rows, rEnd = -1, cStart = columns, cEnd = -1;
          if (typeof waves.getBounds === 'function') {
            waves.getBounds(wBounds);
            const wR0 = wBounds[0] <= wBounds[1] ? M.max(0, wBounds[0] - 1) : rows;
            const wR1 = wBounds[0] <= wBounds[1] ? M.min(rows - 1, wBounds[1] + 1) : -1;
            const wC0 = wBounds[2] <= wBounds[3] ? M.max(0, wBounds[2] - 1) : columns;
            const wC1 = wBounds[2] <= wBounds[3] ? M.min(columns - 1, wBounds[3] + 1) : -1;
            rStart = litR0 < wR0 ? litR0 : wR0;
            rEnd = litR1 > wR1 ? litR1 : wR1;
            cStart = litC0 < wC0 ? litC0 : wC0;
            cEnd = litC1 > wC1 ? litC1 : wC1;
          } else {
            rStart = 0; rEnd = rows - 1; cStart = 0; cEnd = columns - 1;
          }
          let nLitR0 = rows, nLitR1 = -1, nLitC0 = columns, nLitC1 = -1;
          let brightest = 0;
          const computePrism = eff.prismStrength > 0.001;
          const waveGain = RIPPLE.waveGain;
          const glowAlpha = RIPPLE.glowAlpha;
          const waveAlpha = RIPPLE.waveAlpha;
          for (let row = rStart; row <= rEnd; row++) {
            const rowBase = row * columns;
            const hasAbove = row > 0;
            const hasBelow = row < rows - 1;
            for (let column = cStart; column <= cEnd; column++) {
              const cell = rowBase + column;
              const here = height[cell];
              const prevG = glow[cell];
              if (here === 0 && prevG === 0) {
                if (wasLit[cell] === 0) continue;
                wasLit[cell] = 0;
                const at = cell << 2;
                data[at] = 0;
                data[at + 1] = 0;
                data[at + 2] = 0;
                data[at + 3] = 0;
                continue;
              }
              let strength = 0;
              if (here !== 0) {
                const wx = waveGain * (here < 0 ? -here : here);
                if (wx >= 3.5) strength = 1;
                else {
                  const wx2 = wx * wx;
                  strength = (wx * (27 + wx2)) / (27 + 9 * wx2);
                }
              }
              const decayed = prevG * decay;
              const shown = decayed > strength ? decayed : strength;
              const lit = shown < 0.01 ? 0 : shown;
              glow[cell] = lit;
              const at = cell << 2;
              if (lit <= 0) {
                wasLit[cell] = 0;
                data[at] = 0;
                data[at + 1] = 0;
                data[at + 2] = 0;
                data[at + 3] = 0;
                continue;
              }
              wasLit[cell] = 1;
              if (row < nLitR0) nLitR0 = row;
              if (row > nLitR1) nLitR1 = row;
              if (column < nLitC0) nLitC0 = column;
              if (column > nLitC1) nLitC1 = column;
              if (lit > brightest) brightest = lit;
              const rawRatio = (patch[cell] * (lit * glowAlpha + strength * waveAlpha)) * invCap;
              let rawTanh;
              if (rawRatio >= 3.5) rawTanh = 1;
              else if (rawRatio <= -3.5) rawTanh = -1;
              else {
                const r2 = rawRatio * rawRatio;
                rawTanh = (rawRatio * (27 + r2)) / (27 + 9 * r2);
              }
              const sBoost = strength * 1.15;
              const lBoost = lit * 0.42;
              const mixRaw = sBoost > lBoost ? sBoost : lBoost;
              const waveMix = mixRaw > 1 ? 1 : mixRaw;
              let packed = 0;
              if (computePrism) {
                const left = column > 0 ? height[cell - 1] : here;
                const right = column < columns - 1 ? height[cell + 1] : here;
                const above = hasAbove ? height[cell - columns] : here;
                const below = hasBelow ? height[cell + columns] : here;
                const gx = (right - left) * inv2CellW;
                const gy = (below - above) * inv2CellH;
                const slopeG = M.sqrt(gx * gx + gy * gy) * slopeScale;
                const crestG = strength * crestScale;
                const g = slopeG > crestG ? slopeG : crestG;
                if (g > prismThreshold) {
                  const amt = smooth((g - prismThreshold) * invPrismSpan);
                  const level = M.round(amt * PRISM_LEVELS);
                  if (level > 0) {
                    const hx = here * 2.4;
                    let hTanh;
                    if (hx >= 3.5) hTanh = 1;
                    else if (hx <= -3.5) hTanh = -1;
                    else {
                      const h2 = hx * hx;
                      hTanh = (hx * (27 + h2)) / (27 + 9 * h2);
                    }
                    let hue = M.atan2(gy, gx + 1e-6) * bandScale + hTanh * 0.3;
                    hue -= M.floor(hue);
                    packed = (level << 5) | (M.floor(hue * HUE_LEVELS) & 31);
                  }
                }
              }
              data[at] = rawTanh <= 0 ? 0 : (rawTanh >= 1 ? 255 : (rawTanh * 255 + 0.5) | 0);
              data[at + 1] = (waveMix * 255 + 0.5) | 0;
              data[at + 2] = packed;
              data[at + 3] = 255;
            }
          }
          litR0 = nLitR0;
          litR1 = nLitR1;
          litC0 = nLitC0;
          litC1 = nLitC1;
          gpuParamsScratch.hasWave = brightest > 0;
          if (rStart <= rEnd) {
            dirtyRowRange.r0 = rStart;
            dirtyRowRange.r1 = rEnd;
            renderer.draw(eff, canvas.width / (columns * cellWidth), true, dirtyRowRange, gpuParamsScratch);
          } else {
            renderer.draw(eff, canvas.width / (columns * cellWidth), false, null, gpuParamsScratch);
          }
          staticDirty = false;
          if (burst > 0) {
            prismBurst = still ? 0 : burst * M.exp(-M.max(0.016, rawDt) / 0.38);
            if (prismBurst < 0.015) prismBurst = 0;
          }
          glowing = brightest > 0;
          if (!glowing && !waves.active()) {
            glow.fill(0);
            prismBurst = 0;
          }
          lastTick = tick;
          lastDraw = now;
          stale = false;
          return;
        }

        const needIdleRefresh =
          stale ||
          tick !== lastTick ||
          eff.dark !== lastIdleDark ||
          eff.alphaScale !== lastIdleAlphaScale ||
          M.abs(now - lastIdleRefreshMs) >= 1000;

        if (!needIdleRefresh && !waveActive && !glowing && burst <= 0) {
          renderer.draw(eff, canvas.width / (columns * cellWidth));
          lastDraw = now;
          return;
        }

        const tickChanged = tick !== lastTick;
        const tick13 = tick * 13;
        const tick3 = tick * 3;
        const tick7 = tick * 7;
        const drift = M.floor((seconds * RIPPLE.cloudDrift) / cellWidth);
        if (needIdleRefresh) {
          lastIdleRefreshMs = now;
          lastIdleDark = eff.dark;
          lastIdleAlphaScale = eff.alphaScale;
        }
        const decay = still
          ? 0
          : (rawDt > 0 ? M.exp(-rawDt / RIPPLE.glowDecay) : (waveActive ? 1 : 0.88));
        const bs = M.sin(omega);
        const bc = M.cos(omega);
        const breathHalf = RIPPLE.breathDepth * 0.5;
        const cap = RIPPLE.waveAlphaCap;
        const slopeScale = RIPPLE.prismSlopeScale;
        const prismThreshold = M.min(0.95, M.max(0, RIPPLE.prismThreshold * (1 - 0.38 * burst)));
        const crestScale = 0.78 + 0.34 * burst;
        const bandScale = RIPPLE.prismBands / TAU;
        const invCap = 1 / cap;
        const inv2CellW = 1 / (2 * cellWidth);
        const inv2CellH = 1 / (2 * cellHeight);
        const invPrismSpan = 1 / M.max(1e-4, 1 - prismThreshold);
        const height = waves.height;
        const { data } = renderer;
        if (drift !== lastDrift || cloudMaskDirty) {
          lastDrift = drift;
          const driftUv = (drift * cellWidth) / 400;
          for (let r = 0; r < rows; r++) {
            const rb = r * columns;
            const vUv = (r * cellHeight) / 400;
            for (let c = 0; c < columns; c++) {
              const cn = sampleNoiseTex2D(noiseData2D, (c * cellWidth) / 400 + driftUv, vUv, 3);
              const cf = 0.22 + 0.78 * smooth((cn - 0.595) * 5);
              const idx = rb + c;
              cloudFlat[idx] = cf;
              cloudMask[idx] = cf * mask[idx];
            }
          }
          cloudMaskDirty = false;
        }
        let rStart = 0, rEnd = rows - 1, cStart = 0, cEnd = columns - 1;
        if (!needIdleRefresh && typeof waves.getBounds === 'function') {
          waves.getBounds(wBounds);
          const wR0 = wBounds[0] <= wBounds[1] ? M.max(0, wBounds[0] - 1) : rows;
          const wR1 = wBounds[0] <= wBounds[1] ? M.min(rows - 1, wBounds[1] + 1) : -1;
          const wC0 = wBounds[2] <= wBounds[3] ? M.max(0, wBounds[2] - 1) : columns;
          const wC1 = wBounds[2] <= wBounds[3] ? M.min(columns - 1, wBounds[3] + 1) : -1;
          rStart = litR0 < wR0 ? litR0 : wR0;
          rEnd = litR1 > wR1 ? litR1 : wR1;
          cStart = litC0 < wC0 ? litC0 : wC0;
          cEnd = litC1 > wC1 ? litC1 : wC1;
        }
        let nLitR0 = rows, nLitR1 = -1, nLitC0 = columns, nLitC1 = -1;
        let brightest = 0;
        const computePrism = eff.prismStrength > 0.001;
        const waveGain = RIPPLE.waveGain;
        const glowAlpha = RIPPLE.glowAlpha;
        const waveAlpha = RIPPLE.waveAlpha;
        for (let row = rStart; row <= rEnd; row++) {
          const rowBase = row * columns;
          const hasAbove = row > 0;
          const hasBelow = row < rows - 1;
          const rHash1 = ((row * 11 + tick3) * 668265263) | 0;
          const rHash2 = ((row * 197 + tick7) * 668265263) | 0;
          for (let column = cStart; column <= cEnd; column++) {
            const cell = rowBase + column;
            const here = height[cell];
            const prevG = glow[cell];
            if (here === 0 && prevG === 0) {
              if (!needIdleRefresh && wasLit[cell] === 0) continue;
              wasLit[cell] = 0;
              const at = cell << 2;
              const cm = cloudMask[cell];
              if (cm <= 0) {
                if (data[at + 1] !== 0 || data[at + 2] !== 0 || data[at + 3] !== 0) {
                  data[at + 1] = 0;
                  data[at + 2] = 0;
                  data[at + 3] = 0;
                }
                continue;
              }
              let gIdx;
              if (tickChanged) {
                let h1 = (((column * 7 + tick13) * 374761393) + rHash1) | 0;
                h1 = M.imul(h1 ^ (h1 >>> 13), 1274126177) | 0;
                let h2 = (((column * 131 + tick) * 374761393) + rHash2) | 0;
                h2 = M.imul(h2 ^ (h2 >>> 13), 1274126177) | 0;
                const u2 = ((h2 ^ (h2 >>> 16)) >>> 16);
                gIdx = ((h1 ^ (h1 >>> 16)) >>> 0) < 1288490189 ? ((u2 * 10) >>> 16) : 10 + ((u2 * 52) >>> 16);
                glyphs[cell] = gIdx;
              } else {
                gIdx = glyphs[cell];
              }
              const breath = 1 - breathHalf * (1 + bs * breathCos[cell] + bc * breathSin[cell]);
              const alpha = idleThemeScale * cm * breath;
              data[at] = gIdx;
              data[at + 1] = alpha < INVISIBLE_ALPHA ? 0 : (alpha >= 1 ? 255 : (alpha * 255 + 0.5) | 0);
              data[at + 2] = 0;
              data[at + 3] = 0;
              continue;
            }
            if (tickChanged) {
              let h1 = (((column * 7 + tick13) * 374761393) + rHash1) | 0;
              h1 = M.imul(h1 ^ (h1 >>> 13), 1274126177) | 0;
              let h2 = (((column * 131 + tick) * 374761393) + rHash2) | 0;
              h2 = M.imul(h2 ^ (h2 >>> 13), 1274126177) | 0;
              const u2 = ((h2 ^ (h2 >>> 16)) >>> 16);
              glyphs[cell] = ((h1 ^ (h1 >>> 16)) >>> 0) < 1288490189 ? ((u2 * 10) >>> 16) : 10 + ((u2 * 52) >>> 16);
            }
            const breath = 1 - breathHalf * (1 + bs * breathCos[cell] + bc * breathSin[cell]);
            let strength = 0;
            if (here !== 0) {
              const wx = waveGain * (here < 0 ? -here : here);
              if (wx >= 3.5) {
                strength = 1;
              } else {
                const wx2 = wx * wx;
                strength = (wx * (27 + wx2)) / (27 + 9 * wx2);
              }
            }
            const decayed = prevG * decay;
            const shown = decayed > strength ? decayed : strength;
            const lit = shown < 0.01 ? 0 : shown;
            glow[cell] = lit;
            wasLit[cell] = lit > 0 ? 1 : 0;
            if (lit > 0) {
              if (row < nLitR0) nLitR0 = row;
              if (row > nLitR1) nLitR1 = row;
              if (column < nLitC0) nLitC0 = column;
              if (column > nLitC1) nLitC1 = column;
            }
            let alpha = idleAlpha * cloudFlat[cell] * breath;
            let packed = 0;
            let waveMix = strength;
            if (lit > 0) {
              if (lit > brightest) brightest = lit;
              const rawRatio = (patch[cell] * (lit * glowAlpha + strength * waveAlpha)) * invCap;
              let rawTanh;
              if (rawRatio >= 3.5) rawTanh = 1;
              else if (rawRatio <= -3.5) rawTanh = -1;
              else {
                const r2 = rawRatio * rawRatio;
                rawTanh = (rawRatio * (27 + r2)) / (27 + 9 * r2);
              }
              alpha += cap * rawTanh;
              const sBoost = strength * 1.15;
              const lBoost = lit * 0.42;
              const mixRaw = sBoost > lBoost ? sBoost : lBoost;
              waveMix = mixRaw > 1 ? 1 : mixRaw;
              if (computePrism) {
                const left = column > 0 ? height[cell - 1] : here;
                const right = column < columns - 1 ? height[cell + 1] : here;
                const above = hasAbove ? height[cell - columns] : here;
                const below = hasBelow ? height[cell + columns] : here;
                const gx = (right - left) * inv2CellW;
                const gy = (below - above) * inv2CellH;
                const slopeG = M.sqrt(gx * gx + gy * gy) * slopeScale;
                const crestG = strength * crestScale;
                const g = slopeG > crestG ? slopeG : crestG;
                if (g > prismThreshold) {
                  const amt = smooth((g - prismThreshold) * invPrismSpan);
                  const level = M.round(amt * PRISM_LEVELS);
                  if (level > 0) {
                    const hx = here * 2.4;
                    let hTanh;
                    if (hx >= 3.5) hTanh = 1;
                    else if (hx <= -3.5) hTanh = -1;
                    else {
                      const h2 = hx * hx;
                      hTanh = (hx * (27 + h2)) / (27 + 9 * h2);
                    }
                    let hue = M.atan2(gy, gx + 1e-6) * bandScale + hTanh * 0.3;
                    hue -= M.floor(hue);
                    packed = (level << 5) | (M.floor(hue * HUE_LEVELS) & 31);
                  }
                }
              }
            }
            alpha *= mask[cell] * themeScale;
            const at = cell << 2;
            data[at] = glyphs[cell];
            data[at + 1] = alpha < INVISIBLE_ALPHA ? 0 : (alpha >= 1 ? 255 : (alpha * 255 + 0.5) | 0);
            data[at + 2] = lit > 0 ? ((waveMix * 255 + 0.5) | 0) : 0;
            data[at + 3] = packed;
          }
        }
        litR0 = nLitR0;
        litR1 = nLitR1;
        litC0 = nLitC0;
        litC1 = nLitC1;
        if (!needIdleRefresh && renderer.mode === 'webgl2') {
          if (rStart <= rEnd) {
            dirtyRowRange.r0 = rStart;
            dirtyRowRange.r1 = rEnd;
            renderer.draw(eff, canvas.width / (columns * cellWidth), true, dirtyRowRange);
          } else {
            renderer.draw(eff, canvas.width / (columns * cellWidth), false);
          }
        } else {
          renderer.draw(eff, canvas.width / (columns * cellWidth));
        }
        if (burst > 0) {
          prismBurst = still ? 0 : burst * M.exp(-M.max(0.016, rawDt) / 0.38);
          if (prismBurst < 0.015) prismBurst = 0;
        }
        glowing = brightest > 0;
        if (!glowing && !waves.active()) {
          glow.fill(0);
          prismBurst = 0;
        }
        lastTick = tick;
        lastDraw = now;
        stale = false;
      },
      dispose(keep) {
        if (canvas && canvas.removeEventListener) {
          canvas.removeEventListener('webglcontextlost', onContextLost);
          canvas.removeEventListener('webglcontextrestored', onContextRestored);
        }
        if (renderer) renderer.dispose(keep);
      },
    };
  }
  const DEFAULT_HORIZON_AURA = Object.freeze({
    reach: 0.47,
    prism: 0,
    surge: 0,
    speed: 1,
  });

  const HORIZON_SPECTRUM_MODES = Object.freeze({
    default: 0,
    follow: 0,
    warm: 1,
    alabaster: 1,
    claude: 1,
    cobalt: 2,
    iris: 3,
    amber: 4,
    mono: 5,
    graphite: 5,
    neon: 6,
  });

  const HORIZON_SEMANTIC_MODES = Object.freeze({
    none: 0,
    'awaiting-decision': 1,
    decision: 1,
    'error-halted': 2,
    error: 2,
    'long-task-complete': 3,
    'complete-jade': 3,
  });

  function resolveHorizonSpectrumCode(mode) {
    if (typeof mode === 'number' && Number.isFinite(mode)) {
      return M.max(0, M.min(6, M.round(mode)));
    }
    const key = String(mode || '').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(HORIZON_SPECTRUM_MODES, key)
      ? HORIZON_SPECTRUM_MODES[key]
      : 0;
  }

  function resolveHorizonSemanticCode(sem) {
    if (typeof sem === 'number' && Number.isFinite(sem)) {
      return M.max(0, M.min(3, M.round(sem)));
    }
    const key = String(sem || '').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(HORIZON_SEMANTIC_MODES, key)
      ? HORIZON_SEMANTIC_MODES[key]
      : 0;
  }

  function resolveHorizonDpr(devicePixelRatio = 1, baseScale = 0.72) {
    const raw = Number.isFinite(Number(devicePixelRatio)) && Number(devicePixelRatio) > 0 ? Number(devicePixelRatio) : 1;
    const sc = Number.isFinite(Number(baseScale)) && Number(baseScale) > 0 ? Number(baseScale) : 0.72;
    if (raw <= 1) return M.max(0.5, +(raw * sc).toFixed(3));
    return M.max(0.72, M.min(1.35, +(raw * M.min(0.68, sc * 0.9)).toFixed(3)));
  }

  function detectHostSpectrumCode(canvas, dark = true) {
    try {
      const doc = (canvas && canvas.ownerDocument) || (typeof document !== 'undefined' ? document : null);
      const html = doc && doc.documentElement;
      if (!html || typeof html.getAttribute !== 'function') return 0;
      const ac = resolveHorizonSpectrumCode(html.getAttribute('data-ag-cs-accent'));
      if (ac) return ac;
      const pal = String(html.getAttribute('data-ag-cs-palette') || '').trim().toLowerCase();
      if (pal === 'warm' || pal === 'claude') return 1;
      if (!dark && String(html.getAttribute('data-ag-cs-light-preset') || '').trim().toLowerCase() === 'alabaster') {
        return 1;
      }
      if (dark && html.getAttribute('data-ag-cs-dark-aura-style') === 'neon') return 6;
    } catch {}
    return 0;
  }

  const HORIZON_PRISM_STOPS = [
    [66, 133, 244],
    [155, 114, 203],
    [234, 67, 53],
    [251, 188, 4],
    [92, 198, 252],
  ];
  const HORIZON_NEON_STOPS = [
    [86, 196, 248],
    [142, 108, 235],
    [220, 92, 224],
    [67, 130, 246],
  ];
  // 白昼高透水彩棱镜折射五阶闭合光谱（Royal Cobalt #2563EB / Iris #7C3AED / Coral #EA4335 / Amber #D97706 / Cerulean #0284C7）
  const HORIZON_DAYLIGHT_STOPS = [
    [37, 99, 235],
    [124, 58, 237],
    [234, 67, 53],
    [217, 119, 6],
    [2, 132, 199],
  ];
  function horizonPrismRgb(t, out, dark = true) {
    const stops = dark === 2 ? HORIZON_NEON_STOPS : dark === false ? HORIZON_DAYLIGHT_STOPS : HORIZON_PRISM_STOPS;
    const idx = dark && dark !== 2 ? [0, 1, 2, 3, 2, 1, 4] : 0;
    const n = idx ? 7 : stops.length;
    let f = (t - M.floor(t)) * n;
    const i = M.min(n - 1, M.floor(f));
    f = smooth(f - i);
    const a = stops[idx ? idx[i] : i];
    const b = stops[idx ? idx[(i + 1) % n] : (i + 1) % n];
    for (let k = 0; k < 3; k++) out[k] = a[k] + (b[k] - a[k]) * f;
    return out;
  }
  const NOISE_TEX_SIZE = 128;
  let cachedNoiseTexData = null;
  function periodicSmoothNoise(x, y, period, seed) {
    const x0 = M.floor(x);
    const y0 = M.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const sx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
    const sy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    const ix0 = ((x0 % period) + period) % period;
    const iy0 = ((y0 % period) + period) % period;
    const ix1 = ix0 + 1 === period ? 0 : ix0 + 1;
    const iy1 = iy0 + 1 === period ? 0 : iy0 + 1;
    const ox = seed * 31;
    const oy = seed * 17;
    const a = hash(ix0 + ox, iy0 + oy);
    const b = hash(ix1 + ox, iy0 + oy);
    const c = hash(ix0 + ox, iy1 + oy);
    const d = hash(ix1 + ox, iy1 + oy);
    const top = a + (b - a) * sx;
    const bot = c + (d - c) * sx;
    return top + (bot - top) * sy;
  }
  function getSharedNoiseTexData() {
    if (cachedNoiseTexData) return cachedNoiseTexData;
    const sz = NOISE_TEX_SIZE;
    const inv = 1 / sz;
    const out = new Uint8Array(sz * sz * 4);
    for (let y = 0; y < sz; y++) {
      const v = y * inv;
      const rowOff = y * sz * 4;
      for (let x = 0; x < sz; x++) {
        const u = x * inv;
        const r = 0.68 * periodicSmoothNoise(u * 4, v * 4, 4, 1) + 0.32 * periodicSmoothNoise(u * 8, v * 8, 8, 2);
        const g = 0.68 * periodicSmoothNoise(u * 4, v * 4, 4, 5) + 0.32 * periodicSmoothNoise(u * 8, v * 8, 8, 6);
        const b = 0.56 * periodicSmoothNoise(u * 6, v * 6, 6, 9) + 0.29 * periodicSmoothNoise(u * 12, v * 12, 12, 10) + 0.15 * periodicSmoothNoise(u * 24, v * 24, 24, 11);
        const a = 0.57 * periodicSmoothNoise(u * 4, v * 4, 4, 13) + 0.29 * periodicSmoothNoise(u * 8, v * 8, 8, 14) + 0.14 * periodicSmoothNoise(u * 16, v * 16, 16, 15);
        const i = rowOff + (x << 2);
        out[i] = M.max(0, M.min(255, M.round(r * 255)));
        out[i + 1] = M.max(0, M.min(255, M.round(g * 255)));
        out[i + 2] = M.max(0, M.min(255, M.round(b * 255)));
        out[i + 3] = M.max(0, M.min(255, M.round(a * 255)));
      }
    }
    cachedNoiseTexData = out;
    return out;
  }
  function sampleNoiseTex2D(data, u, v, ch) {
    const sz = NOISE_TEX_SIZE;
    const mask = sz - 1;
    const fx = (u - M.floor(u)) * sz;
    const fy = (v - M.floor(v)) * sz;
    const x0 = fx | 0;
    const y0 = fy | 0;
    const tx = fx - x0;
    const ty = fy - y0;
    const x1 = (x0 + 1) & mask;
    const y1 = (y0 + 1) & mask;
    const r0 = (y0 & mask) * sz;
    const r1 = y1 * sz;
    const c00 = data[((r0 + (x0 & mask)) << 2) + ch];
    const c10 = data[((r0 + x1) << 2) + ch];
    const c01 = data[((r1 + (x0 & mask)) << 2) + ch];
    const c11 = data[((r1 + x1) << 2) + ch];
    const top = c00 + (c10 - c00) * tx;
    const bot = c01 + (c11 - c01) * tx;
    return (top + (bot - top) * ty) * (1 / 255);
  }
  const GLOW_VERT_SHADER = `#version 300 es
void main() {
vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;
  const HORIZON_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D uNoise;
uniform vec2 uRes;
uniform float uDpr;
uniform float uTime;
uniform float uDark;
uniform float uReach;
uniform float uIntensity;
uniform float uStretch;
uniform float uPresence;
uniform float uPrism;
uniform float uSurge;
uniform float uSpeed;
uniform float uSpectrum;
uniform float uSemantic;
out vec4 outColor;

float ign(vec2 p) {
return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}
float halftone(vec2 px, vec2 res, float y, float t, float cell, float msk) {
float persp = 1.0 / (0.55 + y);
vec2 g = vec2((px.x - res.x * 0.5) * persp, res.y * log(0.55 + y));
g.y += 10.0 * sin(g.x * 0.007 + t * 0.42) + 3.2 * sin(g.x * 0.019 - t * 0.28) - t * 1.5;
vec2 uvCell = g / cell;
vec2 c = fract(uvCell) - 0.5;
float dist = length(c);
float aa = clamp(1.15 * persp / (max(uDpr, 0.2) * cell), 0.035, 0.14);
float r = 0.08 + 0.16 * msk;
return (1.0 - smoothstep(r - aa, r + aa * 0.35, dist)) * msk;
}
const vec3 DEEP_SPACE_BLUE = vec3(0.059, 0.090, 0.227);
const vec3 ZENITH_BLUE = vec3(0.192, 0.525, 1.000);
const vec3 SKY_BLUE = vec3(0.361, 0.776, 0.988);
const vec3 HAZE_BLUE = vec3(0.733, 0.886, 1.000);
const vec3 PRISM_COBALT = vec3(0.259, 0.522, 0.957);
const vec3 PRISM_IRIS = vec3(0.608, 0.447, 0.796);
const vec3 ICE_MIST = vec3(0.839, 0.933, 1.000);
const vec3 DAY_COBALT = vec3(0.145, 0.388, 0.922);
const vec3 DAY_IRIS = vec3(0.486, 0.227, 0.929);
const vec3 DAY_CORAL = vec3(0.918, 0.263, 0.208);
const vec3 DAY_AMBER = vec3(0.851, 0.467, 0.024);
const vec3 DAY_CERULEAN = vec3(0.008, 0.518, 0.780);
const vec3 WARM_DARK_A = vec3(0.580, 0.290, 0.204);
const vec3 WARM_DARK_B = vec3(0.851, 0.467, 0.341);
const vec3 WARM_DARK_C = vec3(0.933, 0.682, 0.365);
const vec3 DAY_TERRACOTTA = vec3(0.761, 0.349, 0.204);
const vec3 DAY_SIENNA = vec3(0.635, 0.247, 0.141);
const vec3 MONO_DARK_LO = vec3(0.620, 0.659, 0.725);
const vec3 MONO_DARK_HI = vec3(0.847, 0.878, 0.929);
const vec3 MONO_LIGHT_LO = vec3(0.267, 0.318, 0.400);
const vec3 MONO_LIGHT_HI = vec3(0.416, 0.475, 0.569);
const vec3 SEM_AMBER_D = vec3(0.949, 0.722, 0.294);
const vec3 SEM_AMBER_L = vec3(0.851, 0.467, 0.024);
const vec3 SEM_CORAL_D = vec3(0.851, 0.345, 0.365);
const vec3 SEM_CORAL_L = vec3(0.863, 0.149, 0.149);
const vec3 SEM_JADE_D = vec3(0.314, 0.745, 0.576);
const vec3 SEM_JADE_L = vec3(0.020, 0.588, 0.412);
float sf(float t){return smoothstep(0.,1.,fract(t));}
vec3 blueLoop(float x){
float t=fract(x)*4.,f=sf(t);
vec3 i=mix(DEEP_SPACE_BLUE,ZENITH_BLUE,.84),c=mix(SKY_BLUE,HAZE_BLUE,.35);
return t<1.?mix(ZENITH_BLUE,i,f):t<2.?mix(i,SKY_BLUE,f):t<3.?mix(SKY_BLUE,c,f):mix(c,ZENITH_BLUE,f);
}
vec3 prismLoop(float x){
float t=fract(x)*7.,f=sf(t);
vec3 cr=vec3(.94,.4,.48),am=vec3(.95,.64,.32);
return t<1.?mix(PRISM_COBALT,PRISM_IRIS,f):t<2.?mix(PRISM_IRIS,cr,f):t<3.?mix(cr,am,f):t<4.?mix(am,cr,f):t<5.?mix(cr,PRISM_IRIS,f):t<6.?mix(PRISM_IRIS,SKY_BLUE,f):mix(SKY_BLUE,PRISM_COBALT,f);
}
vec3 neonLoop(float x){
float t=fract(x)*4.,f=sf(t);
vec3 m=vec3(.863,.361,.878);
return t<1.?mix(SKY_BLUE,PRISM_IRIS,f):t<2.?mix(PRISM_IRIS,m,f):t<3.?mix(m,PRISM_COBALT,f):mix(PRISM_COBALT,SKY_BLUE,f);
}
vec3 daylightInkLoop(float x){
float t=fract(x)*5.,f=sf(t);
return t<1.?mix(DAY_COBALT,DAY_IRIS,f):t<2.?mix(DAY_IRIS,DAY_CORAL,f):t<3.?mix(DAY_CORAL,DAY_AMBER,f):t<4.?mix(DAY_AMBER,DAY_CERULEAN,f):mix(DAY_CERULEAN,DAY_COBALT,f);
}
vec3 spectrumBaseDark(float spec,float ph){
float w=.5+.5*sin(ph*6.2831853);
return spec>5.5?blueLoop(ph):spec>4.5?mix(MONO_DARK_LO,MONO_DARK_HI,w):spec>3.5?mix(vec3(.82,.545,.2),SEM_AMBER_D,w):spec>2.5?mix(vec3(.44,.36,.82),PRISM_IRIS,w):spec>1.5?blueLoop(ph):spec>.5?mix(WARM_DARK_A,WARM_DARK_B,.35+.65*w):blueLoop(ph);
}
vec3 spectrumPrismDark(float spec,float ph){
float w=.5+.5*sin(ph*6.2831853+1.1);
return spec>5.5?neonLoop(ph):spec>4.5?mix(MONO_DARK_LO,MONO_DARK_HI,w):spec>3.5?mix(SEM_AMBER_D,WARM_DARK_C,w):spec>2.5?mix(PRISM_IRIS,vec3(.71,.56,.96),w):spec>1.5?mix(PRISM_COBALT,SKY_BLUE,w):spec>.5?mix(WARM_DARK_B,WARM_DARK_C,w):prismLoop(ph);
}
vec3 spectrumInkLight(float spec,float ph,float washPhase){
float w=.5+.5*sin(ph*6.2831853),sw=.5+.5*sin(washPhase);
return abs(spec-5.)<.5?mix(MONO_LIGHT_LO,MONO_LIGHT_HI,.5*(w+sw)):spec>3.5?mix(DAY_AMBER,vec3(.706,.325,.035),w):spec>2.5?mix(DAY_IRIS,vec3(.31,.275,.898),w):spec>1.5?mix(DAY_COBALT,DAY_CERULEAN,sw):spec>.5?mix(DAY_TERRACOTTA,mix(DAY_AMBER,DAY_SIENNA,sw),.45+.45*w):daylightInkLoop(ph);
}
vec3 semanticColor(float sem,float dark,float ph){
float w=.5+.5*sin(ph*6.2831853);
if(sem<1.5)return dark>.5?mix(SEM_AMBER_D,vec3(.98,.835,.48),.35*w):mix(SEM_AMBER_L,vec3(.706,.325,.035),.4*w);
if(sem<2.5)return dark>.5?mix(SEM_CORAL_D,vec3(.69,.235,.265),.4*w):mix(SEM_CORAL_L,vec3(.62,.11,.12),.35*w);
return dark>.5?mix(SEM_JADE_D,SKY_BLUE,.38*w):mix(SEM_JADE_L,DAY_CERULEAN,.42*w);
}
vec3 sm(vec3 a,float d,float p,float i,float w){return w>.001?mix(a,semanticColor(i,d,p),w):a;}
void main() {
vec2 uv = gl_FragCoord.xy / max(uRes, vec2(1.0));
float reach = max(uReach, 0.01);
float stretch = uStretch * (1.0 + 0.08 * (uSpeed - 1.0));
float surgeUp = max(uSurge, 0.0);
float yCut = uv.y / reach - 0.25 * stretch;
if (yCut > 1.6 + 0.22 * surgeUp) {
outColor = vec4(0.0);
return;
}
float topFeather = 1.0 - smoothstep(1.15 + 0.14 * surgeUp, 1.58 + 0.22 * surgeUp, yCut);
float dprSafe = max(uDpr, 0.2);
vec2 px = gl_FragCoord.xy / dprSafe;
vec2 res = uRes / dprSafe;
float t = uTime;
float y = uv.y / reach;
float waveA = sin(uv.x * 5.2 - t * 0.68 + y * 0.45);
float waveB = sin(uv.x * 8.6 + t * 0.46 - y * 0.35 + 1.4);
float curtain = 0.5 + 0.32 * waveA + 0.18 * waveB;
vec2 n1Uv = vec2(px.x * 0.00085 + t * 0.034 + y * 0.065, y * 0.105 + t * 0.022);
vec2 n2Uv = vec2(px.x * 0.00145 - t * 0.038 - y * 0.048, y * 0.115 - t * 0.026 + 0.37);
float curA = texture(uNoise, n1Uv).r;
float curB = texture(uNoise, n2Uv).g;
float jut = (curA - 0.5) * 0.64 + (waveA * 0.65 + waveB * 0.35) * 0.22;
float h = y + stretch * (0.35 * jut + 0.10 * (curB - 0.5));
float hp = 0.5 * (h + sqrt(h * h + 0.036));
float glow = exp(-hp * hp * 4.0) * (0.76 + 0.42 * curtain) * mix(0.35, 1.0, smoothstep(0.0, 0.3, uv.x) * (1.0 - smoothstep(0.7, 1.0, uv.x)));
if (glow < 0.001 && abs(uSurge) <= 0.0001) {
outColor = vec4(0.0);
return;
}
vec2 p = (px - res * 0.5) / max(res.y, 1.0);
vec2 wSample = texture(uNoise, p * 0.28 + vec2(t * 0.024, -t * 0.019)).rg;
vec2 q = p + 0.09 * (wSample - 0.5);
vec4 qTex = texture(uNoise, q * 0.36 + vec2(t * 0.021, t * 0.015));
float basePhase = px.x / max(res.x, 1.0) * 0.9 + t * 0.15 + 0.22 * qTex.r;
float semId = floor(uSemantic + 0.001);
float semW = semId > 0.5 ? clamp(1.0 - (uSemantic - semId) / 0.98, 0.0, 1.0) : 0.0;
vec3 base = sm(spectrumBaseDark(uSpectrum, basePhase), 1.0, basePhase, semId, semW);
float n = qTex.b;
float field = (1.0 - exp(-1.8 * glow * (0.75 + 0.45 * n))) / (1.0 - exp(-1.8 * 1.2));
vec3 dotPrismTint = vec3(0.0);
float dotPrismMix = 0.0;
float dotBoost = 0.0;
float surgeArc = 0.0;
float surgeDy = 0.0;
float chimeWave = 0.0;
float chimePhase = 0.0;
bool M = abs(uSpectrum - 5.0) < 0.5;
float effPrism = M ? uPrism * 0.28 : uPrism;
float pPhase = (uDark <= 0.5 || effPrism > 0.0001 || abs(uSurge) > 0.0001)
? (uv.x * 1.18 - t * 0.18 + 0.28 * qTex.g + 0.14 * y)
: 0.0;
if (effPrism > 0.0001 || abs(uSurge) > 0.0001) {
vec3 pCol = sm(spectrumPrismDark(uSpectrum, pPhase), 1.0, pPhase, semId, semW);
if (effPrism > 0.0001) {
float wing=smoothstep(.04,.34,field)*(1.-.18*smoothstep(.76,.99,field)),caustics=.62+.38*smoothstep(-.24,.26,jut);
base = mix(base, pCol, clamp(effPrism * 1.45, 0.0, 1.0)) * (0.86 + 0.28 * wing * caustics);
dotPrismTint=pCol;dotPrismMix=clamp(effPrism*1.25*(.45+.55*caustics),0.,.78);
}
if (uSurge > 0.0001) {
float sp = clamp(uSurge, 0.0, 1.0), sEnv = sin(sp * 3.14159265) * (1.0 - 0.32 * sp), xRel = (uv.x - 0.5) * 2.0, xSpan = smoothstep(0.0, 0.22, uv.x) * (1.0 - smoothstep(0.78, 1.0, uv.x)), frontY = 1.15 * (1.0 - pow(1.0 - sp, 1.45)) - 0.15 * xRel * xRel + 0.06 * jut, dy = y - frontY, arc = (dy >= 0.0 ? exp(-dy * dy * 24.0) : exp(-dy * dy * 5.2)) * sEnv * xSpan;
surgeArc = arc; surgeDy = dy - sp * 0.35;
vec3 surgeLead = sm(M ? MONO_DARK_HI : (uSpectrum > 0.5 && uSpectrum < 1.5 ? WARM_DARK_C : SKY_BLUE), 1.0, pPhase + 0.2, semId, semW), surgeTrail = sm(spectrumPrismDark(uSpectrum, pPhase + surgeDy * 1.3), 1.0, pPhase + surgeDy * 1.3, semId, semW), surgeCol = mix(surgeLead, surgeTrail, 0.62);
field = clamp(field + arc * 0.52, 0.0, 1.0);
base = mix(base, surgeCol, clamp(arc * 0.78, 0.0, 0.85));
dotBoost += arc * 0.58; dotPrismTint = mix(dotPrismTint, surgeCol, clamp(arc * 0.85, 0.0, 1.0)); dotPrismMix = max(dotPrismMix, clamp(arc * 0.82, 0.0, 0.85));
} else if (uSurge < -0.0001) {
float cp = clamp(-uSurge, 0.0, 1.0), cEnv = sin(cp * 3.14159265) * (1.0 - 0.28 * cp), rx = abs(uv.x - 0.5), ringR = 0.04 + 0.43 * (1.0 - pow(1.0 - cp, 1.35)), dr = (rx - ringR) / 0.135, hRip = exp(-dr * dr) + 0.32 * (1.0 - cp) * exp(-rx * rx * 18.0), setY = 0.70 * pow(1.0 - cp, 1.35) + 0.04, dsy = y - setY, vSet = exp(-dsy * dsy * 13.5) * (1.0 - smoothstep(1.05, 1.35, y)), chime = hRip * vSet * cEnv;
chimeWave = chime; chimePhase = uv.x * 1.5 + rx * 2.0 - cp * 0.35;
vec3 chimeLead = sm(M ? MONO_DARK_HI : (uSpectrum > 0.5 && uSpectrum < 1.5 ? WARM_DARK_C : ICE_MIST), 1.0, chimePhase, semId, semW), chimeCol = mix(mix(chimeLead, spectrumPrismDark(uSpectrum, chimePhase), 0.22), chimeLead, semW);
field = clamp(field + chime * 0.46, 0.0, 1.0);
base = mix(base, chimeCol, clamp(chime * 0.82, 0.0, 0.88));
dotBoost += chime * 0.42; dotPrismTint = mix(dotPrismTint, chimeCol, clamp(chime * 0.8, 0.0, 1.0)); dotPrismMix = max(dotPrismMix, clamp(chime * 0.75, 0.0, 0.82));
}
}
float hot = 0.75 * smoothstep(0.65, 1.0, field);
field *= topFeather;
dotBoost *= topFeather;
float band = smoothstep(0.3, 0.55, field) * (1.0 - smoothstep(0.7, 0.98, field));
float dotMsk = clamp(band * 0.8 * smoothstep(0.12, 0.32, -jut) + dotBoost, 0.0, 1.0);
float dA = dotMsk > 0.001 ? halftone(px, res, uv.y, t, 7.0, dotMsk) : 0.0;
float grain = ign(gl_FragCoord.xy + fract(t * 3.7) * 53.0) - 0.5;
vec3 c,dc;float a,da;
if(uDark>.5){
vec3 fill=base*(1.+.28*hot)*mix(.92,1.24,uIntensity);
c=fill+grain*.018;dc=min(fill*1.6,1.);
if(dotPrismMix>.0001)dc=mix(dc,min(dotPrismTint*1.22+.08,1.),dotPrismMix);
float breathMod=mix(.68,1.24,clamp(uIntensity,0.,1.));
a=clamp(field*.56*breathMod*uPresence,0.,1.);
da=clamp(dA*sqrt(a)*.78,0.,1.);
}else{
float washPh = uv.x * 3.1 + t * 0.48 + 1.3 * n;
vec3 prismInk = sm(spectrumInkLight(uSpectrum, pPhase, washPh), 0.0, pPhase, semId, semW);
vec3 washBase = sm(uSpectrum > 0.5 ? spectrumInkLight(uSpectrum, basePhase, washPh) : mix(DAY_COBALT, DAY_CERULEAN, 0.5 + 0.5 * sin(washPh)), 0.0, basePhase, semId, semW);
float causticsL = 0.48 + 0.52 * smoothstep(-0.24, 0.26, jut);
float dichroicW = clamp((0.48 + 0.46 * effPrism) * (0.58 + 0.42 * causticsL), 0.0, 0.94);
vec3 inkRgb = mix(washBase, prismInk, dichroicW);
if (surgeArc > 0.0001) {
vec3 surgeInk = sm(mix(washBase, spectrumInkLight(uSpectrum, pPhase + surgeDy * 1.3, washPh), 0.68), 0.0, pPhase + surgeDy * 1.3, semId, semW);
inkRgb = mix(inkRgb, surgeInk, clamp(surgeArc * 0.85, 0.0, 0.90));
} else if (chimeWave > 0.0001) {
vec3 chimeInk = sm(mix(washBase, spectrumInkLight(uSpectrum, chimePhase, washPh), 0.45), 0.0, chimePhase, semId, semW);
inkRgb = mix(inkRgb, chimeInk, clamp(chimeWave * 0.86, 0.0, 0.90));
}
vec3 hotAnchor = mix(M ? MONO_LIGHT_LO : (uSpectrum > 0.5 && uSpectrum < 1.5 ? DAY_SIENNA : DAY_COBALT * 0.84 + DAY_IRIS * 0.16), washBase * 0.88, semW);
inkRgb = mix(inkRgb, hotAnchor, hot * 0.24);
c = clamp(inkRgb + grain * 0.018, 0.0, 1.0);
dc = clamp(mix(washBase * 0.86, prismInk * 0.92, clamp(0.26 + dotPrismMix * 0.68, 0.0, 0.90)), 0.0, 1.0);
float effPres = pow(clamp(uPresence, 0.0, 1.0), 0.68);
float washGain = mix(1.02, 1.62, clamp(uIntensity, 0.0, 1.0));
a = clamp(field * 0.66 * washGain * effPres, 0.0, 0.84);
da = clamp(dA * (0.52 + 0.44 * sqrt(a)) * effPres, 0.0, 0.88);
}
float outAlpha = clamp(a + da * (1.0 - a), 0.0, 1.0);
vec3 premulRgb = clamp(c, 0.0, 1.0) * a * (1.0 - da) + clamp(dc, 0.0, 1.0) * da;
// 3-channel decorrelated triangular PDF dither to prevent 8-bit banding
if (outAlpha > 0.0006) {
vec2 dp = gl_FragCoord.xy + fract(t * 1.7) * vec2(37.0, 19.0);
vec3 d3 = vec3(ign(dp) - ign(dp.yx + vec2(11.3, 27.1)), ign(dp + vec2(17.1, 31.7)) - ign(dp.yx + vec2(43.9, 7.3)), ign(dp + vec2(53.3, 13.9)) - ign(dp.yx + vec2(29.7, 61.1)));
float dF = smoothstep(0.0006, 0.008, outAlpha);
outAlpha = clamp(outAlpha + d3.x * (1.0 / 255.0) * dF, 0.0, 1.0);
premulRgb = clamp(premulRgb + d3 * (1.35 / 255.0) * dF, vec3(0.0), vec3(outAlpha));
}
outColor = clamp(vec4(premulRgb, outAlpha), 0.0, 1.0);
}`;
  const GLOW_FRAG_SHADER = HORIZON_FRAGMENT_SHADER;
  function createBrandHorizonGLRenderer(canvas) {
    const gl = canvas && canvas.getContext
      ? canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'low-power' })
      : null;
    if (!gl || gl.isContextLost?.()) return null;
    const isSoftware = isSoftwareWebGL(gl);
    let program = null;
    let noiseTex = null;
    let lastW = -1;
    let lastH = -1;
    let lastDpr = -1;
    let lastDark = -1;
    let lastSpectrum = -1;
    const u = {};
    function compile(type, source) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, source);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(sh) || 'glow shader compile error';
        gl.deleteShader(sh);
        throw new Error(log);
      }
      return sh;
    }
    function free() {
      if (program) gl.deleteProgram(program);
      if (noiseTex) gl.deleteTexture(noiseTex);
      program = null;
      noiseTex = null;
    }
    function build() {
      free();
      const vs = compile(gl.VERTEX_SHADER, GLOW_VERT_SHADER);
      const fs = compile(gl.FRAGMENT_SHADER, HORIZON_FRAGMENT_SHADER);
      program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program) || 'glow program link error');
      }
      gl.useProgram(program);
      for (const name of ['uNoise', 'uRes', 'uDpr', 'uTime', 'uDark', 'uReach', 'uIntensity', 'uStretch', 'uPresence', 'uPrism', 'uSurge', 'uSpeed', 'uSpectrum', 'uSemantic']) {
        u[name] = gl.getUniformLocation(program, name);
      }
      noiseTex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, noiseTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, NOISE_TEX_SIZE, NOISE_TEX_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, getSharedNoiseTexData());
      gl.uniform1i(u.uNoise, 0);
      gl.uniform1f(u.uStretch, 0.6);
      lastW = -1;
      lastH = -1;
      lastDpr = -1;
      lastDark = -1;
      lastSpectrum = -1;
    }
    try {
      build();
    } catch {
      try { free(); } catch {}
      return null;
    }
    return {
      mode: 'webgl2',
      isSoftware,
      build,
      isContextLost: () => Boolean(gl.isContextLost?.()),
      clear() {
        if (!program || gl.isContextLost?.()) return;
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      },
      draw(w, h, dpr, timeSec, dark, intensity, presence, reach = DEFAULT_HORIZON_AURA.reach, prism = 0, surge = 0, speed = 1, spectrumCode = 0, semanticCode = 0) {
        if (!program || gl.isContextLost?.()) return;
        if (w !== lastW || h !== lastH) {
          gl.viewport(0, 0, w, h);
          gl.uniform2f(u.uRes, w, h);
          lastW = w;
          lastH = h;
        }
        if (dpr !== lastDpr) {
          gl.uniform1f(u.uDpr, dpr);
          lastDpr = dpr;
        }
        const darkNum = dark ? 1 : 0;
        if (darkNum !== lastDark) {
          gl.uniform1f(u.uDark, darkNum);
          lastDark = darkNum;
        }
        gl.uniform1f(u.uTime, timeSec);
        gl.uniform1f(u.uReach, reach);
        gl.uniform1f(u.uIntensity, intensity);
        gl.uniform1f(u.uPresence, presence);
        gl.uniform1f(u.uPrism, prism);
        gl.uniform1f(u.uSurge, surge);
        gl.uniform1f(u.uSpeed, speed);
        if (u.uSpectrum && spectrumCode !== lastSpectrum) {
          gl.uniform1f(u.uSpectrum, spectrumCode);
          lastSpectrum = spectrumCode;
        }
        if (u.uSemantic) gl.uniform1f(u.uSemantic, semanticCode);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      },
      dispose(keep) {
        free();
        if (!keep) try { gl.getExtension?.('WEBGL_lose_context')?.loseContext?.(); } catch {}
      },
    };
  }
  function sampleHorizonTone2D(spectrumCode, semanticCode, dark, phase, out) {
    const w = 0.5 + 0.5 * M.sin(phase * TAU);
    const s = (r, g, b) => { out[0] = r; out[1] = g; out[2] = b; return out; };
    if (semanticCode === 1) return dark ? s(242 + 8 * w, 184 + 28 * w, 75 + 47 * w) : s(217 - 37 * w, 119 - 36 * w, 6 + 3 * w);
    if (semanticCode === 2) return dark ? s(217 - 41 * w, 88 - 28 * w, 93 - 25 * w) : s(220 - 62 * w, 38 - 10 * w, 38 - 8 * w);
    if (semanticCode >= 3) return dark ? s(80 + 12 * w, 190 + 8 * w, 147 + 105 * w) : s(5 - 3 * w, 150 - 18 * w, 105 + 94 * w);
    if (spectrumCode === 6) return horizonPrismRgb(phase, out, 2);
    if (spectrumCode === 5) return dark ? s(158 + 58 * w, 168 + 56 * w, 185 + 52 * w) : s(68 + 38 * w, 81 + 40 * w, 102 + 43 * w);
    if (spectrumCode === 4) return dark ? s(209 + 33 * w, 139 + 45 * w, 51 + 24 * w) : s(217 - 37 * w, 119 - 36 * w, 6 + 3 * w);
    if (spectrumCode === 3) return dark ? s(112 + 69 * w, 92 + 51 * w, 209 + 36 * w) : s(124 - 45 * w, 58 + 12 * w, 237 - 8 * w);
    if (spectrumCode === 2) return dark ? s(49 + 43 * w, 134 + 64 * w, 255 - 3 * w) : s(37 - 35 * w, 99 + 33 * w, 235 - 36 * w);
    if (spectrumCode === 1) return dark ? s(168 + 64 * w, 86 + 72 * w, 58 + 35 * w) : s(194 - 28 * w, 89 + 16 * w, 52 - 22 * w);
    return horizonPrismRgb(phase, out, dark);
  }
  function createBrandHorizon2DRenderer(canvas) {
    const ctx = canvas && canvas.getContext ? canvas.getContext('2d') : null;
    if (!ctx) return null;
    const doc = canvas.ownerDocument;
    const offCanvas = doc && typeof doc.createElement === 'function' ? doc.createElement('canvas') : null;
    const offCtx = offCanvas && typeof offCanvas.getContext === 'function' ? offCanvas.getContext('2d') : null;
    const canOffscreen = Boolean(offCtx && typeof ctx.drawImage === 'function' && typeof ctx.clearRect === 'function');
    const noiseData = getSharedNoiseTexData();
    let image = null;
    let pixels = null;
    let bufW = 0;
    let bufH = 0;
    const prismRgb = [0, 0, 0];
    const surgeRgb = [0, 0, 0];
    const toneRgb = [0, 0, 0];
    function ensureImage(targetCtx, w, h) {
      if (!image || bufW !== w || bufH !== h) {
        if (canOffscreen && targetCtx === offCtx) {
          offCanvas.width = w;
          offCanvas.height = h;
        }
        image = targetCtx.createImageData(w, h);
        pixels = new Uint32Array(image.data.buffer);
        bufW = w;
        bufH = h;
      }
    }
    return {
      mode: '2d',
      isSoftware: true,
      build() {},
      clear() {
        if (typeof ctx.clearRect === 'function') {
          ctx.clearRect(0, 0, canvas.width || 0, canvas.height || 0);
        } else if (canvas.width > 0 && canvas.height > 0) {
          ensureImage(ctx, canvas.width, canvas.height);
          pixels.fill(0);
          ctx.putImageData(image, 0, 0);
        }
      },
      draw(w, h, dpr, timeSec, dark, intensity, presence, reach = DEFAULT_HORIZON_AURA.reach, prism = 0, surge = 0, speed = 1, spectrumCode = 0, semanticCode = 0) {
        if (!w || !h) return;
        const targetCtx = canOffscreen ? offCtx : ctx;
        const bw = canOffscreen ? M.max(48, M.min(160, M.round(w / 3.5))) : w;
        const bh = canOffscreen ? M.max(32, M.min(96, M.round(h / 3.5))) : h;
        ensureImage(targetCtx, bw, bh);
        pixels.fill(0);
        const { max, min, sin, exp, pow, round, abs, sqrt } = M;
        const cl01 = (v) => (v <= 0 ? 0 : v >= 1 ? 1 : v);
        const cl255 = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0);
        const sTone = (dk, ph, out) => sampleHorizonTone2D(spectrumCode, semanticCode, dk, ph, out);
        const rEff = max(0.01, reach);
        const stretchScale = 0.6 * (1 + 0.08 * (speed - 1));
        const surgeUp = max(0, surge);
        const effPrism = spectrumCode === 5 ? prism * 0.28 : prism;
        const hasPrism = effPrism > 0.0001;
        const hasSurge = abs(surge) > 0.0001;
        const customMode = spectrumCode > 0 || semanticCode > 0;
        const dprS = max(0.2, dpr);
        const cssW = w / dprS;
        const invBw = 1 / bw;
        const invBh = 1 / bh;
        const effPresL = dark ? presence : pow(cl01(presence), 0.68);
        const washGainL = dark ? 1 : (1.02 + 0.60 * cl01(intensity));
        const darkBreathMod = dark ? (0.68 + 0.56 * cl01(intensity)) : 1;
        const maxYNorm = 1.56 + 0.22 * surgeUp;
        const invNorm = 1 / (1 - exp(-1.8 * 1.2));
        for (let py = 0; py < bh; py++) {
          const uvY = 1 - (py + 0.5) * invBh;
          const yNorm = uvY / rEff;
          if (yNorm > maxYNorm) continue;
          const topFeather = 1 - smooth((yNorm - (1.15 + 0.14 * surgeUp)) / (0.43 + 0.08 * surgeUp));
          if (topFeather <= 0.001) continue;
          const rowOff = py * bw;
          const ny1 = yNorm * 0.105 + timeSec * 0.022;
          const ny2 = yNorm * 0.115 - timeSec * 0.026 + 0.37;
          for (let px = 0; px < bw; px++) {
            const uvX = (px + 0.5) * invBw;
            const cssX = uvX * cssW;
            const waveA = sin(uvX * 5.2 - timeSec * 0.68 + yNorm * 0.45);
            const waveB = sin(uvX * 8.6 + timeSec * 0.46 - yNorm * 0.35 + 1.4);
            const curtain = 0.5 + 0.32 * waveA + 0.18 * waveB;
            const curA = sampleNoiseTex2D(noiseData, cssX * 0.00085 + timeSec * 0.034 + yNorm * 0.065, ny1, 0);
            const curB = sampleNoiseTex2D(noiseData, cssX * 0.00145 - timeSec * 0.038 - yNorm * 0.048, ny2, 1);
            const jut = (curA - 0.5) * 0.64 + (waveA * 0.65 + waveB * 0.35) * 0.22;
            const hRaw = yNorm + stretchScale * (0.35 * jut + 0.10 * (curB - 0.5));
            const hp = 0.5 * (hRaw + sqrt(hRaw * hRaw + 0.036));
            const edgeFade = uvX < 0.3 ? 0.35 + 0.65 * smooth(uvX / 0.3) : uvX > 0.7 ? 0.35 + 0.65 * smooth((1 - uvX) / 0.3) : 1;
            const gVal = exp(-hp * hp * 4.0) * (0.76 + 0.42 * curtain) * edgeFade;
            if (!hasSurge && gVal < 0.002) continue;
            const nCloud = sampleNoiseTex2D(noiseData, uvX * 0.55 + timeSec * 0.021, uvY * 0.55 + timeSec * 0.015, 2);
            let field = ((1 - exp(-1.8 * gVal * (0.75 + 0.45 * nCloud))) * invNorm) * topFeather;
            if (!hasSurge && (dark ? field < 0.006 : field * effPresL < 0.006)) continue;
            const mixSky = 0.5 + 0.5 * sin(uvX * 3.2 + timeSec * 0.48 + nCloud * 0.9);
            const pPhase = uvX * 1.18 - timeSec * 0.18 + 0.28 * curB + 0.14 * yNorm;
            let baseR, baseG, baseB;
            if (dark) {
              if (customMode) {
                sTone(true, uvX * 0.8 + timeSec * 0.12, toneRgb);
                baseR = toneRgb[0];
                baseG = toneRgb[1];
                baseB = toneRgb[2];
              } else {
                baseR = 49 + 43 * mixSky;
                baseG = 134 + 64 * mixSky;
                baseB = 255 - 3 * mixSky;
              }
            } else {
              if (customMode) {
                sTone(false, pPhase, prismRgb);
                sTone(false, uvX * 0.5 + timeSec * 0.08, toneRgb);
              } else {
                horizonPrismRgb(pPhase, prismRgb, false);
                toneRgb[0] = 37 - 35 * mixSky;
                toneRgb[1] = 99 + 33 * mixSky;
                toneRgb[2] = 235 - 36 * mixSky;
              }
              const causticsL = 0.48 + 0.52 * smooth((jut + 0.24) / 0.5);
              const ep2 = customMode ? effPrism : prism;
              const dichroicW = min(0.94, (0.48 + 0.46 * ep2) * (0.58 + 0.42 * causticsL));
              baseR = toneRgb[0] + (prismRgb[0] - toneRgb[0]) * dichroicW;
              baseG = toneRgb[1] + (prismRgb[1] - toneRgb[1]) * dichroicW;
              baseB = toneRgb[2] + (prismRgb[2] - toneRgb[2]) * dichroicW;
            }
            if (hasPrism || hasSurge) {
              if (dark && hasPrism) {
                sTone(true, pPhase + 0.18, prismRgb);
                const wing = smooth((field - 0.04) / 0.32) * (1 - 0.18 * smooth((field - 0.72) / 0.27));
                const caustics = 0.62 + 0.38 * smooth((jut + 0.24) / 0.5);
                const wPrism = min(0.92, (0.35 + 0.65 * effPrism) * wing * caustics);
                baseR += (prismRgb[0] - baseR) * wPrism;
                baseG += (prismRgb[1] - baseG) * wPrism;
                baseB += (prismRgb[2] - baseB) * wPrism;
              }
              if (surge > 0.0001) {
                const sp = min(1, surge);
                const sEnv = sin(sp * M.PI) * (1 - 0.32 * sp);
                const xRel = (uvX - 0.5) * 2;
                const xSpan = smooth(uvX / 0.22) * (1 - smooth((uvX - 0.78) / 0.22));
                const frontY = 1.15 * (1 - pow(1 - sp, 1.45)) - 0.15 * xRel * xRel + 0.06 * jut;
                const dy = yNorm - frontY;
                const arc = (dy >= 0 ? exp(-dy * dy * 24) : exp(-dy * dy * 5.2)) * sEnv * xSpan * topFeather;
                field = min(1, field + arc * 0.52);
                sTone(dark, pPhase + dy * 1.3 - sp * 0.35, surgeRgb);
                const leadR = customMode ? surgeRgb[0] : (dark ? 92 : 37);
                const leadG = customMode ? surgeRgb[1] : (dark ? 198 : 99);
                const leadB = customMode ? surgeRgb[2] : (dark ? 252 : 235);
                const wArc = min(0.88, arc * 0.82);
                baseR += (leadR * 0.34 + surgeRgb[0] * 0.66 - baseR) * wArc;
                baseG += (leadG * 0.34 + surgeRgb[1] * 0.66 - baseG) * wArc;
                baseB += (leadB * 0.34 + surgeRgb[2] * 0.66 - baseB) * wArc;
              } else if (surge < -0.0001) {
                const cp = min(1, -surge);
                const cEnv = sin(cp * M.PI) * (1 - 0.28 * cp);
                const rx = abs(uvX - 0.5);
                const ringR = 0.04 + 0.43 * (1 - pow(1 - cp, 1.35));
                const dr = (rx - ringR) / 0.135;
                const hRip = exp(-dr * dr) + 0.32 * (1 - cp) * expClamp(rx * rx * 18);
                const setY = 0.70 * pow(1 - cp, 1.35) + 0.04;
                const dsy = yNorm - setY;
                const vSet = exp(-dsy * dsy * 13.5) * (1 - smooth((yNorm - 1.05) / 0.3));
                const chime = hRip * vSet * cEnv * topFeather;
                field = min(1, field + chime * 0.46);
                sTone(dark, uvX * 1.5 + rx * 2 - cp * 0.35, surgeRgb);
                const cr = customMode ? surgeRgb[0] : (dark ? (214 * 0.78 + surgeRgb[0] * 0.22) : (2 * 0.55 + surgeRgb[0] * 0.45));
                const cg = customMode ? surgeRgb[1] : (dark ? (238 * 0.78 + surgeRgb[1] * 0.22) : (132 * 0.55 + surgeRgb[1] * 0.45));
                const cb = customMode ? surgeRgb[2] : (dark ? (255 * 0.78 + surgeRgb[2] * 0.22) : (199 * 0.55 + surgeRgb[2] * 0.45));
                const wChime = min(0.88, chime * 0.84);
                baseR += (cr - baseR) * wChime;
                baseG += (cg - baseG) * wChime;
                baseB += (cb - baseB) * wChime;
              }
            }
            let outA, R, G, B;
            const dither = (((px * 73 + py * 149) & 15) / 15 - 0.5) * 1.4;
            if (dark) {
              const hot = 0.75 * smooth((field - 0.65) / 0.35);
              const gain = (1 + 0.28 * hot) * (0.92 + 0.32 * cl01(intensity));
              outA = cl01(field * 0.56 * darkBreathMod * presence);
              R = cl255(baseR * gain + dither);
              G = cl255(baseG * gain + dither);
              B = cl255(baseB * gain + dither);
            } else {
              outA = min(0.84, field * 0.66 * washGainL * effPresL);
              const hotL = 0.24 * smooth((field - 0.65) / 0.35);
              const ancR = customMode ? baseR * 0.85 : 46;
              const ancG = customMode ? baseG * 0.85 : 92;
              const ancB = customMode ? baseB * 0.85 : 235;
              R = cl255(baseR * (1 - hotL) + ancR * hotL + dither);
              G = cl255(baseG * (1 - hotL) + ancG * hotL + dither);
              B = cl255(baseB * (1 - hotL) + ancB * hotL + dither);
            }
            const A = round(cl01(outA + dither * (0.6 / 255)) * 255) & 255;
            if (A === 0) continue;
            pixels[rowOff + px] = LITTLE_ENDIAN ? ((A << 24) | (B << 16) | (G << 8) | R) >>> 0 : ((R << 24) | (G << 16) | (B << 8) | A) >>> 0;
          }
        }
        targetCtx.putImageData(image, 0, 0);
        if (canOffscreen) {
          ctx.clearRect(0, 0, w, h);
          ctx.imageSmoothingEnabled = true;
          try { ctx.imageSmoothingQuality = 'high'; } catch {}
          ctx.drawImage(offCanvas, 0, 0, bw, bh, 0, 0, w, h);
        }
      },
      dispose() {
        if (offCanvas) {
          offCanvas.width = 0;
          offCanvas.height = 0;
        }
        image = null;
        pixels = null;
      },
    };
  }
  function expClamp(v) {
    return v > 40 ? 0 : M.exp(-v);
  }

  function parseAmbientScale(raw) {
    if (raw === null || raw === undefined || raw === '') return 1;
    const n = Number(raw);
    if (!Number.isFinite(n)) return 1;
    return n <= 0 ? 0 : n > 1 ? M.max(0, M.min(1, n / 100)) : M.max(0, M.min(1, n));
  }

  function mountBrandHorizonGlow(canvas, options = {}) {
    if (!canvas) {
      return {
        mode: 'none',
        isSoftware: false,
        resize() {},
        invalidate() {},
        clear() {},
        setAuraParams() { return { ...DEFAULT_HORIZON_AURA }; },
        getAuraParams() { return { ...DEFAULT_HORIZON_AURA }; },
        getExtendedState() {
          return { ...DEFAULT_HORIZON_AURA, spectrum: 'default', semantic: 'none', ambientIntensity: 1, sleeping: true };
        },
        draw() {},
        drawStaticSnapshot() { return false; },
        isSleeping() { return true; },
        isContextLost() { return false; },
        dispose() {},
      };
    }
    const force2D = Boolean(options.prefer2D || options.force2D) || (typeof globalThis !== 'undefined' && globalThis.__agRippleForce2D === true);
    const renderer = (force2D ? null : createBrandHorizonGLRenderer(canvas)) || createBrandHorizon2DRenderer(canvas);
    let cssW = M.max(0, Number(options.width ?? canvas.clientWidth ?? 0));
    let cssH = M.max(0, Number(options.height ?? canvas.clientHeight ?? 0));
    let dpr = M.max(0.2, M.min(1.75, Number(options.dpr || 1)));
    const effDpr = (d) => (renderer && renderer.isSoftware ? M.max(0.2, +(d * 0.55).toFixed(3)) : d);
    const baseAura = {
      reach: clampFinite(options.reach, DEFAULT_HORIZON_AURA.reach, 0.05, 1),
      prism: clampFinite(options.prism, DEFAULT_HORIZON_AURA.prism, 0, 1),
      surge: clampFinite(options.surge, DEFAULT_HORIZON_AURA.surge, -1, 1),
      speed: clampFinite(options.speed, DEFAULT_HORIZON_AURA.speed, 0, 3),
    };
    const activeAura = { ...baseAura };
    let baseSpectrum = options.spectrum !== undefined ? String(options.spectrum) : (options.accent !== undefined ? String(options.accent) : null);
    let baseSemantic = options.semantic !== undefined ? String(options.semantic) : 'none';
    let baseAmbient = clampFinite(options.ambientIntensity, 1, 0, 1);
    let activeSpectrum = baseSpectrum || 'default';
    let activeSemantic = baseSemantic;
    let activeAmbient = baseAmbient;
    let hasCustom = options.reach !== undefined || options.prism !== undefined || options.surge !== undefined || options.speed !== undefined;
    let startMs = null;
    let lastClockMs = null;
    let lastRawNow = null;
    let flowSec = 0;
    let lastDrawMs = -Infinity;
    let lastDark = null;
    let lastStrength = -1;
    let lastReach = -1;
    let lastPrism = -1;
    let lastSurge = -9;
    let lastSpeed = -1;
    let lastSpectrum = -1;
    let lastSemantic = -1;
    let semMix = 0;
    let holdSem = 0;
    let clearedZero = false;
    let stale = true;
    let sleeping = false;
    const onContextLost = (e) => { e?.preventDefault?.(); try { options?.onContextLost?.(e); } catch {} };
    const onContextRestored = () => { try { renderer?.build?.(); } catch {} stale = true; };
    if (canvas.addEventListener) {
      canvas.addEventListener('webglcontextlost', onContextLost);
      canvas.addEventListener('webglcontextrestored', onContextRestored);
    }
    function syncSize(w, h, nextDpr) {
      const nw = M.max(0, M.round(Number(w || 0)));
      const nh = M.max(0, M.round(Number(h || 0)));
      const nd = M.max(0.2, M.min(1.75, Number(nextDpr || dpr || 1)));
      const ed = effDpr(nd);
      const pw = M.max(1, M.round(nw * ed));
      const ph = M.max(1, M.round(nh * ed));
      if (nw !== cssW || nh !== cssH || nd !== dpr || canvas.width !== pw || canvas.height !== ph) {
        cssW = nw;
        cssH = nh;
        dpr = nd;
        if (nw > 0 && nh > 0) {
          canvas.width = pw;
          canvas.height = ph;
        }
        clearedZero = false;
        stale = true;
      }
    }
    if (cssW > 0 && cssH > 0 && (!canvas.width || !canvas.height)) {
      syncSize(cssW, cssH, dpr);
    }
    function setAuraParams(extra) {
      if (!extra || typeof extra !== 'object') {
        baseAura.reach = DEFAULT_HORIZON_AURA.reach;
        baseAura.prism = DEFAULT_HORIZON_AURA.prism;
        baseAura.surge = DEFAULT_HORIZON_AURA.surge;
        baseAura.speed = DEFAULT_HORIZON_AURA.speed;
        baseSpectrum = null;
        baseSemantic = 'none';
        baseAmbient = 1;
        activeSpectrum = 'default';
        activeSemantic = 'none';
        activeAmbient = 1;
        hasCustom = false;
      } else {
        if (extra.reach !== undefined) baseAura.reach = clampFinite(extra.reach, baseAura.reach, 0.05, 1);
        if (extra.prism !== undefined) baseAura.prism = clampFinite(extra.prism, baseAura.prism, 0, 1);
        if (extra.surge !== undefined) baseAura.surge = clampFinite(extra.surge, baseAura.surge, -1, 1);
        if (extra.speed !== undefined) baseAura.speed = clampFinite(extra.speed, baseAura.speed, 0, 3);
        if (extra.spectrum !== undefined || extra.accent !== undefined) {
          baseSpectrum = String(extra.spectrum ?? extra.accent);
          activeSpectrum = baseSpectrum;
        }
        if (extra.semantic !== undefined) {
          baseSemantic = String(extra.semantic);
          activeSemantic = baseSemantic;
        }
        if (extra.ambientIntensity !== undefined) {
          baseAmbient = clampFinite(extra.ambientIntensity, baseAmbient, 0, 1);
          activeAmbient = baseAmbient;
        }
        hasCustom = true;
      }
      Object.assign(activeAura, baseAura);
      stale = true;
      return { ...activeAura };
    }
    function clearCanvas() {
      if (renderer && typeof renderer.clear === 'function') {
        renderer.clear();
      }
      clearedZero = true;
      sleeping = true;
    }
    function renderInternal(nowInput, isDarkOrOpts = {}, strengthArg, extraArg, forceStatic = false) {
      if (!renderer || canvas.width <= 0 || canvas.height <= 0 || isCanvasDocHidden(canvas)) return false;
      // 支持 drawStaticSnapshot({ dark, strength, ... }) 单对象简写
      if (forceStatic && nowInput && typeof nowInput === 'object') {
        extraArg = strengthArg;
        strengthArg = isDarkOrOpts;
        isDarkOrOpts = nowInput;
        nowInput = 0;
      }
      const isObjOpts = typeof isDarkOrOpts === 'object' && isDarkOrOpts !== null;
      let still = forceStatic;
      let dark = true;
      let rawStrength = 1;
      let extra = null;
      if (isObjOpts) {
        still = forceStatic || Boolean(isDarkOrOpts.still || isDarkOrOpts.staticSnapshot);
        dark = isDarkOrOpts.dark !== false;
        rawStrength = isDarkOrOpts.strength ?? isDarkOrOpts.prismStrength ?? 1;
        const nested = (strengthArg && typeof strengthArg === 'object')
          ? strengthArg
          : (isDarkOrOpts.extra && typeof isDarkOrOpts.extra === 'object' ? isDarkOrOpts.extra : null);
        if (
          nested ||
          isDarkOrOpts.reach !== undefined ||
          isDarkOrOpts.prism !== undefined ||
          isDarkOrOpts.surge !== undefined ||
          isDarkOrOpts.speed !== undefined ||
          isDarkOrOpts.spectrum !== undefined ||
          isDarkOrOpts.accent !== undefined ||
          isDarkOrOpts.semantic !== undefined ||
          isDarkOrOpts.ambientIntensity !== undefined
        ) {
          extra = nested ? { ...isDarkOrOpts, ...nested } : isDarkOrOpts;
        }
      } else {
        dark = isDarkOrOpts !== false;
        rawStrength = strengthArg ?? 1;
        extra = extraArg && typeof extraArg === 'object' ? extraArg : null;
        still = forceStatic || Boolean(extra && (extra.still || extra.staticSnapshot));
      }
      const ambient = extra && extra.ambientIntensity !== undefined
        ? clampFinite(extra.ambientIntensity, baseAmbient, 0, 1)
        : baseAmbient;
      activeAmbient = ambient;
      const strength = clampFinite(rawStrength, 1, 0, 1) * ambient;
      if (ambient <= 0 || (forceStatic && strength <= 0)) {
        if (!clearedZero) clearCanvas();
        else sleeping = true;
        return false;
      }
      const reach = extra && extra.reach !== undefined ? clampFinite(extra.reach, baseAura.reach, 0.05, 1) : baseAura.reach;
      const prism = extra && extra.prism !== undefined ? clampFinite(extra.prism, baseAura.prism, 0, 1) : baseAura.prism;
      const surge = extra && extra.surge !== undefined ? clampFinite(extra.surge, baseAura.surge, -1, 1) : baseAura.surge;
      const speed = extra && extra.speed !== undefined ? clampFinite(extra.speed, baseAura.speed, 0, 3) : baseAura.speed;
      const rawSpec = extra && (extra.spectrum !== undefined || extra.accent !== undefined)
        ? (extra.spectrum ?? extra.accent)
        : baseSpectrum;
      const spectrumCode = rawSpec !== null && rawSpec !== undefined
        ? resolveHorizonSpectrumCode(rawSpec)
        : detectHostSpectrumCode(canvas, dark);
      const rawSem = extra && extra.semantic !== undefined ? extra.semantic : baseSemantic;
      const semanticCode = resolveHorizonSemanticCode(rawSem);
      activeAura.reach = reach;
      activeAura.prism = prism;
      activeAura.surge = surge;
      activeAura.speed = speed;
      activeSpectrum = rawSpec || (spectrumCode === 1 ? 'warm' : 'default');
      activeSemantic = String(rawSem || 'none');

      const rawNow = Number(nowInput || 0);
      const inSec = Boolean(extra && extra.timeUnit === 'sec') || (!isObjOpts && lastRawNow !== null && rawNow > 0 && rawNow < 1e4 && M.abs(rawNow - lastRawNow) > 0 && M.abs(rawNow - lastRawNow) < 0.5);
      lastRawNow = rawNow;
      const nowMs = inSec ? rawNow * 1000 : rawNow;
      if (startMs === null) startMs = nowMs;
      const ext = Boolean(extra) || hasCustom;
      const realSec = still ? 0 : M.max(0, (nowMs - startMs) / 1000);
      const ramp = (still || forceStatic || ext) ? 1 : -(M.cos(M.PI * M.min(1, M.max(0, realSec / 1.4))) - 1) * 0.5;
      const basePresence = M.max(0.22, ramp);
      const dirty = forceStatic
        || dark !== lastDark
        || spectrumCode !== lastSpectrum
        || semanticCode !== lastSemantic
        || M.abs((semanticCode > 0 ? 1 : 0) - semMix) > 0.005
        || M.abs(strength - lastStrength) >= 0.005
        || M.abs(reach - lastReach) >= 0.002
        || M.abs(prism - lastPrism) >= 0.002
        || M.abs(surge - lastSurge) >= 0.001
        || M.abs(speed - lastSpeed) >= 0.005;
      const isGpuGlow = Boolean(renderer && renderer.mode === 'webgl2');
      const fastGlow = M.abs(surge) > 0.001 || M.abs((semanticCode > 0 ? 1 : 0) - semMix) > 0.005 || speed > 1.05;
      const hostMinGap = extra && extra.minFrameGapMs !== undefined && Number.isFinite(Number(extra.minFrameGapMs))
        ? M.max(0, Number(extra.minFrameGapMs))
        : null;
      const frameGap = isGpuGlow
        ? (renderer.isSoftware ? (fastGlow ? 66 : 120) : (hostMinGap !== null ? hostMinGap : (fastGlow ? 8 : 50)))
        : (fastGlow ? 24 : (basePresence < 1 ? 33 : 66));
      if (!stale && !dirty && (still || (frameGap > 0 && M.abs(nowMs - lastDrawMs) < frameGap))) {
        if (forceStatic) sleeping = true;
        return false;
      }
      let dtSec = 0;
      if (forceStatic) {
        if (flowSec === 0) flowSec = 2.4;
        lastClockMs = nowMs;
        sleeping = true;
      } else if (still) {
        lastClockMs = nowMs;
        sleeping = true;
      } else {
        sleeping = false;
        if (lastClockMs === null || nowMs < lastClockMs) {
          if (lastClockMs === null) flowSec = M.min(2.4, realSec * speed);
          lastClockMs = nowMs;
        } else {
          dtSec = M.min(0.35, M.max(0, (nowMs - lastClockMs) / 1000));
          lastClockMs = nowMs;
          flowSec += dtSec * speed;
        }
      }
      if (semanticCode > 0) holdSem = semanticCode;
      if (forceStatic || still) {
        semMix = semanticCode > 0 ? 1 : 0;
      } else {
        const tgt = semanticCode > 0 ? 1 : 0;
        const step = M.min(1, M.max(0.04, dtSec / 0.45));
        semMix += (tgt - semMix) * step;
        if (M.abs(tgt - semMix) < 0.01) semMix = tgt;
      }
      const effSem = holdSem > 0 && semMix > 0.005 ? holdSem + (1 - semMix) * 0.98 : 0;
      const breath = forceStatic
        ? 0.64
        : (still ? 0.58 : 0.46 + 0.24 * M.sin(flowSec * 1.15) + 0.06 * M.sin(flowSec * 2.05 + 0.9));
      const isDefaultHome = !ext && strength >= 0.999;
      const intensity = isDefaultHome ? breath * (0.2 + 0.8 * strength) : breath * (0.55 + 0.45 * strength);
      const strengthGain = strength <= 0 ? 0 : (strength >= 0.999 ? 1 : M.pow(strength, 0.78));
      const presence = basePresence * strengthGain;
      renderer.draw(canvas.width, canvas.height, effDpr(dpr), 12 + flowSec, dark, intensity, presence, reach, prism, surge, speed, spectrumCode, effSem);
      clearedZero = false;
      lastDrawMs = nowMs;
      lastDark = dark;
      lastStrength = strength;
      lastReach = reach;
      lastPrism = prism;
      lastSurge = surge;
      lastSpeed = speed;
      lastSpectrum = spectrumCode;
      lastSemantic = semanticCode;
      stale = false;
      return true;
    }
    return {
      mode: renderer ? renderer.mode : 'none',
      isSoftware: Boolean(renderer && renderer.isSoftware),
      isContextLost: () => Boolean(renderer && renderer.isContextLost && renderer.isContextLost()),
      resize(w, h, nextDpr) {
        syncSize(w, h, nextDpr);
      },
      invalidate() {
        stale = true;
      },
      clear: clearCanvas,
      setAuraParams,
      getAuraParams() {
        return { ...activeAura };
      },
      getExtendedState() {
        return {
          ...activeAura,
          spectrum: activeSpectrum,
          semantic: activeSemantic,
          ambientIntensity: activeAmbient,
          sleeping,
        };
      },
      isSleeping() {
        return sleeping;
      },
      draw(nowInput, isDarkOrOpts = {}, strengthArg, extraArg) {
        return renderInternal(nowInput, isDarkOrOpts, strengthArg, extraArg, false);
      },
      drawStaticSnapshot(nowInput, isDarkOrOpts = {}, strengthArg, extraArg) {
        stale = true;
        return renderInternal(nowInput, isDarkOrOpts, strengthArg, extraArg, true);
      },
      dispose(keep) {
        sleeping = true;
        if (canvas.removeEventListener) {
          canvas.removeEventListener('webglcontextlost', onContextLost);
          canvas.removeEventListener('webglcontextrestored', onContextRestored);
        }
        if (renderer) renderer.dispose(keep);
      },
    };
  }
  return {
    RIPPLE,
    SPECTRUM,
    SPECTRUM_LIGHT,
    HORIZON_SPECTRUM,
    HORIZON_PRISM_STOPS,
    HORIZON_DAYLIGHT_STOPS,
    HORIZON_SPECTRUM_MODES,
    HORIZON_SEMANTIC_MODES,
    HORIZON_FRAGMENT_SHADER,
    GLOW_FRAG_SHADER,
    DEFAULT_HORIZON_AURA,
    GLYPHS,
    hash,
    valueNoise,
    fractalNoise,
    glyphIndex,
    cloudClear,
    patchClear,
    spectrumRgb,
    horizonPrismRgb,
    resolveHorizonSpectrumCode,
    resolveHorizonSemanticCode,
    resolveHorizonDpr,
    computeNebulaLobes,
    createWaveField,
    parseCssColorToRgb,
    parseAmbientScale,
    createGlyphField,
    mountBrandHorizonGlow,
  };
});
