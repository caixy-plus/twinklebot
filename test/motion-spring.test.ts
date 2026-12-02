import assert from "node:assert/strict";
import test from "node:test";
import {
  animateSpringParallel,
  animateSpringTransform,
  applyRubberBand,
  evaluateSpring,
  PAGE_SPRING,
  readCurrentTranslate,
  SHEET_SPRING,
  shouldDismissBySpring,
  solveSpringTrajectory,
  TAB_SPRING,
  TouchVelocityTracker,
  type SpringConfig,
} from "../src/web/motion-spring.js";

test("evaluateSpring & solveSpringTrajectory converge cleanly across damping regimes", () => {
  const overdamped: SpringConfig = { stiffness: 300, damping: 55, mass: 1 };
  for (const cfg of [PAGE_SPRING, SHEET_SPRING, TAB_SPRING, overdamped]) {
    const start = evaluateSpring(390, 0, 0, 0, cfg);
    assert.equal(start.value, 390);
    assert.equal(start.velocity, 0);

    const end = evaluateSpring(390, 0, 0, 1.5, cfg);
    assert.ok(Math.abs(end.value) < 0.05, `expected settle near 0, got ${end.value}`);
    assert.ok(Math.abs(end.velocity) < 1, `expected velocity near 0, got ${end.velocity}`);

    const traj = solveSpringTrajectory(390, 0, 0, cfg);
    assert.ok(traj.durationMs >= 140 && traj.durationMs <= 520);
    assert.equal(traj.values.length, 40);
    assert.equal(traj.values[0], 390);
    assert.equal(traj.values[traj.values.length - 1], 0);
  }
});

test("solveSpringTrajectory preserves initial velocity continuity", () => {
  const still = solveSpringTrajectory(160, 390, 0, PAGE_SPRING);
  const fastFlick = solveSpringTrajectory(160, 390, 2200, PAGE_SPRING);
  assert.ok(
    fastFlick.values[3] > still.values[3],
    `expected positive release velocity to launch ahead early (${fastFlick.values[3]} vs ${still.values[3]})`
  );
  assert.ok(
    fastFlick.durationMs <= still.durationMs,
    `expected fast flick settle duration (${fastFlick.durationMs}) <= zero-velocity (${still.durationMs})`
  );

  // Reverse flick moving away from target before returning bends smoothly past origin
  const reverse = solveSpringTrajectory(20, 0, 900, TAB_SPRING, { sampleCount: 30 });
  assert.ok(reverse.values[1] > 20, "positive initial velocity bends upward before springing back to 0");
});

test("shouldDismissBySpring evaluates distance, flick velocity, momentum projection, and reverse cancel", () => {
  const span = 390;
  assert.equal(shouldDismissBySpring(130, 0, span), true);
  assert.equal(shouldDismissBySpring(70, 0, span), false);
  assert.equal(shouldDismissBySpring(32, 650, span), true);
  assert.equal(shouldDismissBySpring(95, 620, span), true);
  assert.equal(shouldDismissBySpring(200, -450, span), false);
});

test("applyRubberBand exhibits odd symmetry, monotonicity, and asymptotic upper bound", () => {
  const maxStretch = 76;
  const p1 = applyRubberBand(40, maxStretch, 0.55);
  const p2 = applyRubberBand(160, maxStretch, 0.55);
  const p3 = applyRubberBand(1000, maxStretch, 0.55);
  const n1 = applyRubberBand(-40, maxStretch, 0.55);

  assert.equal(applyRubberBand(0, maxStretch), 0);
  assert.ok(p1 > 0 && p1 < p2 && p2 < p3 && p3 < maxStretch);
  assert.ok(Math.abs(n1 + p1) < 1e-9);
});

test("TouchVelocityTracker measures px/s, decays paused fingers to 0, and clamps spikes", () => {
  const tracker = new TouchVelocityTracker();
  tracker.reset(0, 1000);
  tracker.addSample(25, 1025);
  tracker.addSample(60, 1050);
  const v = tracker.getVelocity(1055);
  assert.ok(v > 1000 && v < 1400, `expected ~1200 px/s, got ${v}`);

  // Holding finger still > 75ms clears flick momentum
  assert.equal(tracker.getVelocity(1200), 0);

  // Extreme delta clamps cleanly
  tracker.reset(0, 2000);
  tracker.addSample(500, 2002);
  assert.equal(tracker.getVelocity(2002), 4200);
});

test("animateSpringTransform, animateSpringParallel & readCurrentTranslate fall back cleanly without DOM/WAAPI", () => {
  let finished = 0;
  let parallelFinished = 0;
  const fakeEl = {
    getAnimations: () => [],
  } as unknown as HTMLElement;

  const h = animateSpringTransform(fakeEl, {
    axis: "x",
    fromPx: 300,
    toPx: 0,
    onFinish: () => {
      finished += 1;
    },
  });
  assert.equal(h.animation, null);
  assert.equal(finished, 1);

  const p = animateSpringParallel(fakeEl, {
    axis: "x",
    fromPx: -80,
    toPx: 0,
    durationMs: 300,
    normalizedProgress: [0, 0.5, 1],
    onFinish: () => {
      parallelFinished += 1;
    },
  });
  assert.equal(p, null);
  assert.equal(parallelFinished, 1);
  assert.equal(readCurrentTranslate(null, "x"), 0);
});
