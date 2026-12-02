export interface SpringConfig {
  stiffness: number;
  damping: number;
  mass?: number;
}

/** Critically damped, silky & crisp deceleration matched to Settings/Skills page-jump (~192ms 98% arrival). */
export const PAGE_SPRING: SpringConfig = {
  stiffness: 960,
  damping: 62.0,
  mass: 1,
};

/** Snappy lightly underdamped cushion for bottom sheets. */
export const SHEET_SPRING: SpringConfig = {
  stiffness: 920,
  damping: 58.2,
  mass: 1,
};

/** Snappy horizontal tab transitions & edge rebound. */
export const TAB_SPRING: SpringConfig = {
  stiffness: 1050,
  damping: 64.0,
  mass: 1,
};

/** Shared page-jump / subview transition tokens so every screen shares one rhythm. */
export const PAGE_JUMP_ENTER_MS = 200;
export const PAGE_JUMP_EXIT_MS = 165;
export const PAGE_JUMP_EASING = "cubic-bezier(0.2, 0.9, 0.2, 1)";
export const PAGE_JUMP_EXIT_EASING = "cubic-bezier(0.4, 0, 1, 1)";
export const PAGE_JUMP_ENTER_OFFSET_PX = 28;
export const PAGE_JUMP_BACK_OFFSET_PX = -22;
export const SUBVIEW_FILTER_MS = 190;

export interface SpringSample {
  value: number;
  velocity: number;
}

export interface SpringTrajectory {
  durationMs: number;
  values: number[];
}

export interface TouchVelocitySample {
  pos: number;
  time: number;
}

/**
 * Solve the analytical damped harmonic oscillator x(t) relative to target `to`.
 * Handles underdamped (zeta < 1), critically damped (zeta ~= 1), and overdamped (zeta > 1).
 */
export function evaluateSpring(
  from: number,
  to: number,
  velocity: number,
  tSec: number,
  config: SpringConfig = PAGE_SPRING
): SpringSample {
  const mass = Math.max(0.01, config.mass ?? 1);
  const stiffness = Math.max(1, config.stiffness);
  const damping = Math.max(0, config.damping);
  const x0 = from - to;
  const v0 = velocity;

  if (tSec <= 0) {
    return { value: from, velocity: v0 };
  }
  if (Math.abs(x0) < 1e-6 && Math.abs(v0) < 1e-6) {
    return { value: to, velocity: 0 };
  }

  const omega0 = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));

  if (zeta < 0.9999) {
    // Underdamped
    const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
    const decay = Math.exp(-zeta * omega0 * tSec);
    const A = x0;
    const B = (zeta * omega0 * x0 + v0) / omegaD;
    const cos = Math.cos(omegaD * tSec);
    const sin = Math.sin(omegaD * tSec);
    const disp = decay * (A * cos + B * sin);
    const vel =
      decay *
      (-zeta * omega0 * (A * cos + B * sin) +
        omegaD * (-A * sin + B * cos));
    return { value: to + disp, velocity: vel };
  }

  if (zeta <= 1.0001) {
    // Critically damped
    const decay = Math.exp(-omega0 * tSec);
    const A = x0;
    const B = v0 + omega0 * x0;
    const disp = decay * (A + B * tSec);
    const vel = decay * (B - omega0 * (A + B * tSec));
    return { value: to + disp, velocity: vel };
  }

  // Overdamped
  const sqrtTerm = omega0 * Math.sqrt(zeta * zeta - 1);
  const r1 = -zeta * omega0 + sqrtTerm;
  const r2 = -zeta * omega0 - sqrtTerm;
  const c2 = (v0 - r1 * x0) / (r2 - r1);
  const c1 = x0 - c2;
  const e1 = Math.exp(r1 * tSec);
  const e2 = Math.exp(r2 * tSec);
  const disp = c1 * e1 + c2 * e2;
  const vel = c1 * r1 * e1 + c2 * r2 * e2;
  return { value: to + disp, velocity: vel };
}

export interface SolveSpringOptions {
  sampleCount?: number;
  minDurationMs?: number;
  maxDurationMs?: number;
}

/**
 * Sample an analytical spring trajectory from `from` -> `to` carrying initial `velocity`.
 * Dynamically determines settle duration from oscillation amplitude and velocity.
 */
export function solveSpringTrajectory(
  from: number,
  to: number,
  velocity = 0,
  config: SpringConfig = PAGE_SPRING,
  opts: SolveSpringOptions = {}
): SpringTrajectory {
  const sampleCount = Math.max(8, Math.round(opts.sampleCount ?? 40));
  const minDurationMs = Math.max(40, opts.minDurationMs ?? 140);
  const maxDurationMs = Math.max(minDurationMs, opts.maxDurationMs ?? 340);

  let settleMs = maxDurationMs;
  let settledConsecutive = 0;
  const stepMs = 8;

  for (let ms = stepMs; ms <= maxDurationMs; ms += stepMs) {
    const s = evaluateSpring(from, to, velocity, ms / 1000, config);
    if (Math.abs(s.value - to) <= 0.5 && Math.abs(s.velocity) <= 12) {
      settledConsecutive += 1;
      if (settledConsecutive >= 2) {
        settleMs = ms;
        break;
      }
    } else {
      settledConsecutive = 0;
    }
  }

  const durationMs = Math.min(maxDurationMs, Math.max(minDurationMs, settleMs));
  const values: number[] = new Array(sampleCount);
  const denom = sampleCount - 1;
  const durSec = durationMs / 1000;

  for (let i = 0; i < sampleCount; i++) {
    if (i === 0) {
      values[i] = from;
    } else if (i === denom) {
      values[i] = to;
    } else {
      const tSec = (i / denom) * durSec;
      values[i] = evaluateSpring(from, to, velocity, tSec, config).value;
    }
  }

  return { durationMs, values };
}

/**
 * Tracks finger release velocity (px/s) over a short rolling window so fast flicks
 * launch cleanly while paused touches settle to zero velocity.
 */
export class TouchVelocityTracker {
  private samples: TouchVelocitySample[] = [];
  private readonly maxSamples = 6;
  private readonly windowMs = 95;
  private readonly stalePauseMs = 75;
  private readonly maxSpeed = 4200;

  reset(pos: number, now = Date.now()): void {
    this.samples = [{ pos, time: now }];
  }

  addSample(pos: number, now = Date.now()): void {
    this.samples.push({ pos, time: now });
    const cutoff = now - this.windowMs;
    while (this.samples.length > 2 && this.samples[0].time < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length > this.maxSamples) {
      this.samples.splice(0, this.samples.length - this.maxSamples);
    }
  }

  getVelocity(now = Date.now()): number {
    if (this.samples.length < 2) return 0;
    const latest = this.samples[this.samples.length - 1];
    if (now - latest.time > this.stalePauseMs) {
      return 0;
    }
    const oldest = this.samples[0];
    const dtMs = latest.time - oldest.time;
    if (dtMs <= 1) return 0;
    const raw = ((latest.pos - oldest.pos) / dtMs) * 1000;
    return Math.max(-this.maxSpeed, Math.min(this.maxSpeed, raw));
  }
}

/**
 * Velocity-aware swipe dismissal decision matching native projection momentum.
 */
export function shouldDismissBySpring(
  offsetPx: number,
  velocityPxPerSec: number,
  spanPx: number
): boolean {
  const safeSpan = Math.max(120, spanPx);
  if (velocityPxPerSec < -380) return false;
  const projected = offsetPx + velocityPxPerSec * 0.14;
  return (
    offsetPx > safeSpan * 0.30 ||
    (velocityPxPerSec > 480 && offsetPx > 18) ||
    (projected > safeSpan * 0.45 && velocityPxPerSec >= 0)
  );
}

/**
 * Hyperbolic iOS-style rubber-band resistance for overscroll / edge drag.
 */
export function applyRubberBand(
  deltaPx: number,
  maxStretchPx: number,
  resistance = 0.55
): number {
  if (maxStretchPx <= 0 || deltaPx === 0) return 0;
  const absDelta = Math.abs(deltaPx);
  const damped = (1 - 1 / ((absDelta * resistance) / maxStretchPx + 1)) * maxStretchPx;
  return deltaPx < 0 ? -damped : damped;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  } catch {
    return false;
  }
}

/**
 * Read live computed translateX / translateY offset (in px) from an element,
 * capturing mid-animation WAAPI or CSS transition positions accurately.
 */
export function readCurrentTranslate(
  el: HTMLElement | null,
  axis: "x" | "y"
): number {
  if (!el || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return 0;
  }
  const hasInline = Boolean(el.style?.transform);
  const hasRunningAnim =
    typeof el.getAnimations === "function" && el.getAnimations().length > 0;
  if (!hasInline && !hasRunningAnim) {
    return 0;
  }
  try {
    const transform = window.getComputedStyle(el).transform;
    if (!transform || transform === "none") return 0;
    if (typeof DOMMatrix === "function") {
      const matrix = new DOMMatrix(transform);
      const val = axis === "x" ? matrix.m41 : matrix.m42;
      return Number.isFinite(val) ? val : 0;
    }
    const match2d = transform.match(/^matrix\(([^)]+)\)$/);
    if (match2d) {
      const parts = match2d[1].split(",").map((s) => Number(s.trim()));
      const val = axis === "x" ? parts[4] : parts[5];
      return Number.isFinite(val) ? val : 0;
    }
    const match3d = transform.match(/^matrix3d\(([^)]+)\)$/);
    if (match3d) {
      const parts = match3d[1].split(",").map((s) => Number(s.trim()));
      const val = axis === "x" ? parts[12] : parts[13];
      return Number.isFinite(val) ? val : 0;
    }
  } catch {
    // Ignore parse errors in non-DOM test shims
  }
  return 0;
}

export interface AnimateSpringTransformOptions {
  axis: "x" | "y";
  fromPx: number;
  toPx: number;
  velocityPxPerSec?: number;
  config?: SpringConfig;
  sampleCount?: number;
  onFinish?: () => void;
}

export interface SpringAnimationHandle {
  animation: Animation | null;
  durationMs: number;
  normalizedProgress: number[];
}

function formatTranslateKeyframe(axis: "x" | "y", px: number): string {
  const rounded = Math.abs(px) < 0.01 ? 0 : Number(px.toFixed(2));
  return axis === "x"
    ? `translate3d(${rounded}px, 0, 0)`
    : `translate3d(0, ${rounded}px, 0)`;
}

/**
 * Run a GPU-composited WAAPI transform animation sampled from the analytical spring.
 * Cancels any existing WAAPI animations on the target element before starting.
 */
export function animateSpringTransform(
  el: HTMLElement,
  opts: AnimateSpringTransformOptions
): SpringAnimationHandle {
  const {
    axis,
    fromPx,
    toPx,
    velocityPxPerSec = 0,
    config = PAGE_SPRING,
    sampleCount = 40,
    onFinish,
  } = opts;

  if (typeof el.getAnimations === "function") {
    for (const anim of el.getAnimations()) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
  }

  const nearTarget = Math.abs(fromPx - toPx) < 0.5 && Math.abs(velocityPxPerSec) < 20;
  if (prefersReducedMotion() || typeof el.animate !== "function" || nearTarget) {
    onFinish?.();
    return { animation: null, durationMs: 0, normalizedProgress: [0, 1] };
  }

  const trajectory = solveSpringTrajectory(fromPx, toPx, velocityPxPerSec, config, {
    sampleCount,
  });
  const totalDelta = toPx - fromPx;
  const normalizedProgress = trajectory.values.map((v, idx) => {
    if (idx === 0) return 0;
    if (idx === trajectory.values.length - 1) return 1;
    if (Math.abs(totalDelta) < 1e-4) return idx / (trajectory.values.length - 1);
    return (v - fromPx) / totalDelta;
  });

  const keyframes: Keyframe[] = trajectory.values.map((v) => ({
    transform: formatTranslateKeyframe(axis, v),
  }));

  const animation = el.animate(keyframes, {
    duration: trajectory.durationMs,
    easing: "linear",
    fill: "none",
  });

  let settled = false;
  animation.onfinish = () => {
    if (settled) return;
    settled = true;
    onFinish?.();
  };
  animation.oncancel = () => {
    settled = true;
  };

  return {
    animation,
    durationMs: trajectory.durationMs,
    normalizedProgress,
  };
}

export interface AnimateSpringParallelOptions {
  axis: "x" | "y";
  fromPx: number;
  toPx: number;
  fromOpacity?: number;
  toOpacity?: number;
  durationMs: number;
  normalizedProgress: number[];
  onFinish?: () => void;
}

/**
 * Drive an underlay sibling element along the exact normalized spring progress curve
 * and duration of the foreground panel so push/pop parallax stays phase-locked at 120Hz.
 */
export function animateSpringParallel(
  el: HTMLElement | null,
  opts: AnimateSpringParallelOptions
): Animation | null {
  if (!el) {
    opts.onFinish?.();
    return null;
  }

  if (typeof el.getAnimations === "function") {
    for (const anim of el.getAnimations()) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
  }

  const {
    axis,
    fromPx,
    toPx,
    fromOpacity,
    toOpacity,
    durationMs,
    normalizedProgress,
    onFinish,
  } = opts;

  if (
    prefersReducedMotion() ||
    typeof el.animate !== "function" ||
    durationMs <= 0 ||
    normalizedProgress.length < 2
  ) {
    onFinish?.();
    return null;
  }

  const hasOpacity =
    typeof fromOpacity === "number" && typeof toOpacity === "number";
  const deltaPx = toPx - fromPx;
  const deltaOpacity = hasOpacity ? toOpacity! - fromOpacity! : 0;

  const keyframes: Keyframe[] = normalizedProgress.map((p) => {
    const frame: Keyframe = {
      transform: formatTranslateKeyframe(axis, fromPx + deltaPx * p),
    };
    if (hasOpacity) {
      const op = Math.max(0, Math.min(1, fromOpacity! + deltaOpacity * p));
      frame.opacity = Number(op.toFixed(3));
    }
    return frame;
  });

  const animation = el.animate(keyframes, {
    duration: durationMs,
    easing: "linear",
    fill: "none",
  });

  let settled = false;
  animation.onfinish = () => {
    if (settled) return;
    settled = true;
    onFinish?.();
  };
  animation.oncancel = () => {
    settled = true;
  };

  return animation;
}
