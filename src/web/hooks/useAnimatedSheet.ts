import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { isMobileViewport } from "../mobile-ui.js";
import {
  animateSpringParallel,
  animateSpringTransform,
  applyRubberBand,
  PAGE_JUMP_EASING,
  PAGE_JUMP_ENTER_MS,
  PAGE_JUMP_ENTER_OFFSET_PX,
  PAGE_JUMP_EXIT_EASING,
  PAGE_JUMP_EXIT_MS,
  PAGE_SPRING,
  prefersReducedMotion,
  readCurrentTranslate,
  SHEET_SPRING,
  shouldDismissBySpring,
  TouchVelocityTracker,
  type SpringConfig,
} from "../motion-spring.js";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface AnimatedSheetOptions {
  /** Dismissal gesture axis: "y" for bottom sheets (drag down), "x" for fullscreen push pages (left-edge swipe back). */
  axis?: "y" | "x";
  /** Transition style: "slide" (1:1 horizontal/vertical push) or "page-jump" (lightweight new-page fade+slide). */
  transitionMode?: "slide" | "page-jump";
  /** Safety fallback duration cap in ms when WAAPI animations are unavailable. */
  closeDurationMs?: number;
  /** Spring physics preset overriding the axis default. */
  spring?: SpringConfig;
  /** Optional sibling underlay resolver for synchronized push/pop parallax (x-axis pages). */
  getUnderlayElement?: () => HTMLElement | null;
  /** Parallax shift ratio relative to foreground width (default -0.22). */
  underlayParallaxRatio?: number;
  /** Hide underlying workspace layers only once this fullscreen sheet is settled open & idle on mobile. */
  occludeWorkspace?: boolean;
}

const settledOccludingTokens = new Set<symbol>();

function syncWorkspaceOcclusion(): void {
  if (typeof document === "undefined") return;
  const shell = document.getElementById("app-shell");
  if (!shell) return;
  if (settledOccludingTokens.size > 0 && isMobileViewport()) {
    shell.setAttribute("data-mobile-sheet-occluded", "true");
  } else {
    shell.removeAttribute("data-mobile-sheet-occluded");
  }
}

interface CloseMotionSeed {
  fromPx: number;
  velocityPxPerSec: number;
}

function measurePanelSpan(panel: HTMLElement | null, axis: "x" | "y"): number {
  if (axis === "x") {
    const winW = typeof window !== "undefined" ? window.innerWidth : 0;
    if (winW > 0) return Math.max(160, winW);
    return Math.max(160, panel?.offsetWidth || 390);
  }
  const h =
    panel?.offsetHeight ||
    (typeof window !== "undefined" ? Math.round(window.innerHeight * 0.72) : 520);
  return Math.max(160, h);
}

function clearElementMotionStyles(el: HTMLElement | null, clearOpacity = false): void {
  if (!el) return;
  el.style.transition = "";
  el.style.transform = "";
  el.style.willChange = "";
  if (clearOpacity) {
    el.style.opacity = "";
  }
}

function clearBackdropScrimStyles(backdrop: HTMLElement | null): void {
  if (!backdrop) return;
  backdrop.classList.remove("is-animating");
  backdrop.style.transition = "";
  backdrop.style.backgroundColor = "";
  backdrop.style.removeProperty("--sheet-scrim-opacity");
  const exchangeScrim = backdrop.querySelector<HTMLElement>(".exchange-sheet-backdrop");
  if (exchangeScrim) {
    exchangeScrim.style.transition = "";
    exchangeScrim.style.opacity = "";
  }
}

function setBackdropAnimating(backdrop: HTMLElement | null, animating: boolean): void {
  if (!backdrop) return;
  backdrop.classList.toggle("is-animating", animating);
}

function setBackdropScrimDrag(
  backdrop: HTMLElement | null,
  axis: "x" | "y",
  progress: number
): void {
  if (!backdrop) return;
  const clamped = Math.max(0, Math.min(1, progress));
  const scrimAlpha = Math.max(0, Math.min(1, 1 - clamped)).toFixed(3);
  const exchangeScrim = backdrop.querySelector<HTMLElement>(".exchange-sheet-backdrop");
  if (exchangeScrim) {
    exchangeScrim.style.transition = "none";
    exchangeScrim.style.opacity = scrimAlpha;
    return;
  }
  if (axis === "x") {
    backdrop.style.setProperty("--sheet-scrim-opacity", scrimAlpha);
    return;
  }
  backdrop.style.transition = "none";
  backdrop.style.backgroundColor = `rgba(0, 0, 0, ${(0.48 * (1 - clamped)).toFixed(3)})`;
}

function formatAxisTranslate(axis: "x" | "y", px: number): string {
  const val = Math.abs(px) < 0.01 ? 0 : Number(px.toFixed(2));
  return axis === "x" ? `translate3d(${val}px, 0, 0)` : `translate3d(0, ${val}px, 0)`;
}

export function useAnimatedSheet(
  open: boolean,
  onClose: () => void,
  options?: AnimatedSheetOptions
) {
  const axis = options?.axis || "y";
  const transitionMode = options?.transitionMode || "slide";
  const closeDurationMs = options?.closeDurationMs ?? 340;
  const springConfig = options?.spring ?? (axis === "x" ? PAGE_SPRING : SHEET_SPRING);
  const underlayParallaxRatio = options?.underlayParallaxRatio ?? -0.22;
  const occludeWorkspace = Boolean(options?.occludeWorkspace);

  const [phase, setPhase] = useState<"closed" | "opening" | "open" | "closing">(
    open ? "open" : "closed"
  );
  const prevPhaseRef = useRef(phase);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const activeUnderlayRef = useRef<HTMLElement | null>(null);
  const getUnderlayRef = useRef(options?.getUnderlayElement);
  getUnderlayRef.current = options?.getUnderlayElement;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const openRef = useRef(open);
  openRef.current = open;
  const occludeWorkspaceRef = useRef(occludeWorkspace);
  occludeWorkspaceRef.current = occludeWorkspace;
  const occludeTokenRef = useRef<symbol | null>(null);

  const setWorkspaceOccluded = useCallback((occluded: boolean) => {
    if (!occludeTokenRef.current) {
      occludeTokenRef.current = Symbol("sheet-occlude");
    }
    const token = occludeTokenRef.current;
    if (occluded && occludeWorkspaceRef.current && isMobileViewport()) {
      settledOccludingTokens.add(token);
    } else {
      settledOccludingTokens.delete(token);
    }
    syncWorkspaceOcclusion();
  }, []);

  useEffect(() => {
    if (!occludeWorkspace) {
      setWorkspaceOccluded(false);
    }
  }, [occludeWorkspace, setWorkspaceOccluded]);

  useEffect(() => () => {
    setWorkspaceOccluded(false);
  }, [setWorkspaceOccluded]);

  const dragStateRef = useRef<{
    active: boolean;
    locked: boolean;
    hasMoved: boolean;
    startX: number;
    startY: number;
    baseOffset: number;
    currentOffset: number;
    span: number;
  }>({
    active: false,
    locked: false,
    hasMoved: false,
    startX: 0,
    startY: 0,
    baseOffset: 0,
    currentOffset: 0,
    span: 390,
  });

  const dragRafRef = useRef<number>(0);
  const velocityTrackerRef = useRef(new TouchVelocityTracker());
  const pendingCloseMotionRef = useRef<CloseMotionSeed | null>(null);
  const openStartOffsetRef = useRef<number | null>(null);

  const cancelPendingDragRaf = useCallback(() => {
    if (dragRafRef.current && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = 0;
    }
  }, []);

  useEffect(() => cancelPendingDragRaf, [cancelPendingDragRaf]);

  const resolveUnderlay = useCallback((): HTMLElement | null => {
    if (axis !== "x") return null;
    const candidate = getUnderlayRef.current?.() ?? null;
    if (!candidate || candidate === panelRef.current) return null;
    return candidate;
  }, [axis]);

  const cancelActiveAnimations = useCallback((el: HTMLElement | null) => {
    if (!el || typeof el.getAnimations !== "function") return;
    for (const anim of el.getAnimations()) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
  }, []);

  // Phase state machine driven by `open`
  useEffect(() => {
    const panel = panelRef.current;
    if (open) {
      pendingCloseMotionRef.current = null;
      if (!isMobileViewport()) {
        setWorkspaceOccluded(false);
        cancelPendingDragRaf();
        cancelActiveAnimations(panel);
        clearElementMotionStyles(panel, true);
        clearElementMotionStyles(activeUnderlayRef.current, true);
        clearBackdropScrimStyles(backdropRef.current);
        activeUnderlayRef.current = null;
        openStartOffsetRef.current = null;
        setPhase("open");
        return;
      }

      if (phase === "closing" && panel) {
        const current = readCurrentTranslate(panel, axis);
        if (current > 1) {
          openStartOffsetRef.current = current;
        }
      } else {
        openStartOffsetRef.current = null;
      }

      if (panel) {
        cancelActiveAnimations(panel);
        clearElementMotionStyles(panel, true);
      }
      clearBackdropScrimStyles(backdropRef.current);

      if (phase === "open") {
        // Already open on initial mount: mark occluded if idle with no running transition.
        if (!dragStateRef.current.active) {
          setWorkspaceOccluded(true);
        }
        return;
      }

      setWorkspaceOccluded(false);
      let raf1 = 0;
      let raf2 = 0;
      setPhase((prev) => (prev === "open" ? "open" : "opening"));
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          setPhase("open");
        });
      });
      return () => {
        if (raf1) cancelAnimationFrame(raf1);
        if (raf2) cancelAnimationFrame(raf2);
      };
    }

    setWorkspaceOccluded(false);
    if (!isMobileViewport()) {
      cancelPendingDragRaf();
      cancelActiveAnimations(panel);
      clearElementMotionStyles(panel, true);
      clearElementMotionStyles(activeUnderlayRef.current, true);
      clearBackdropScrimStyles(backdropRef.current);
      activeUnderlayRef.current = null;
      openStartOffsetRef.current = null;
      pendingCloseMotionRef.current = null;
      setPhase("closed");
      return;
    }

    setPhase((prev) => {
      if (prev === "closed") return "closed";
      return "closing";
    });
  }, [open, axis, cancelActiveAnimations, cancelPendingDragRaf, setWorkspaceOccluded]);

  // Synchronized WAAPI spring / page-jump playback on phase commits (opening->open, *->closing)
  useIsomorphicLayoutEffect(() => {
    const prevPhase = prevPhaseRef.current;
    prevPhaseRef.current = phase;
    const panel = panelRef.current;
    const backdrop = backdropRef.current;

    if (!isMobileViewport() || !panel) return;

    if (prevPhase === "opening" && phase === "open") {
      // Keep underlying workspace visible during the enter spring / parallax sweep.
      setWorkspaceOccluded(false);
      if (transitionMode === "page-jump" && openStartOffsetRef.current == null) {
        openStartOffsetRef.current = null;
        panel.style.willChange = "transform, opacity";
        panel.style.transition = "none";
        panel.style.transform = "";
        panel.style.opacity = "";

        if (prefersReducedMotion() || typeof panel.animate !== "function") {
          clearElementMotionStyles(panel, true);
          setBackdropAnimating(backdrop, false);
          if (phaseRef.current === "open" && !dragStateRef.current.active) {
            setWorkspaceOccluded(true);
          }
          return;
        }

        setBackdropAnimating(backdrop, true);
        const anim = panel.animate(
          [
            { transform: `translate3d(${PAGE_JUMP_ENTER_OFFSET_PX}px, 0, 0)`, opacity: 0 },
            { transform: "translate3d(0, 0, 0)", opacity: 1 },
          ],
          {
            duration: PAGE_JUMP_ENTER_MS,
            easing: PAGE_JUMP_EASING,
            fill: "none",
          }
        );
        const finishJumpOpen = () => {
          clearElementMotionStyles(panel, true);
          setBackdropAnimating(backdropRef.current, false);
          if (phaseRef.current === "open" && !dragStateRef.current.active) {
            setWorkspaceOccluded(true);
          }
        };
        anim.onfinish = finishJumpOpen;
        anim.oncancel = () => {
          setBackdropAnimating(backdropRef.current, false);
        };
        return;
      }

      const span = measurePanelSpan(panel, axis);
      const fromPx = openStartOffsetRef.current ?? span;
      openStartOffsetRef.current = null;
      const underlay = resolveUnderlay();
      activeUnderlayRef.current = underlay;

      panel.style.willChange = "transform";
      panel.style.transition = "none";
      panel.style.transform = "";
      setBackdropAnimating(backdrop, true);

      const handle = animateSpringTransform(panel, {
        axis,
        fromPx,
        toPx: 0,
        config: springConfig,
        onFinish: () => {
          clearElementMotionStyles(panel, true);
          setBackdropAnimating(backdropRef.current, false);
          if (phaseRef.current === "open" && !dragStateRef.current.active) {
            setWorkspaceOccluded(true);
          }
        },
      });

      if (underlay && handle.durationMs > 0) {
        const startRatio = Math.max(0, Math.min(1, 1 - fromPx / span));
        const fromUnderlay = span * underlayParallaxRatio * startRatio;
        const toUnderlay = span * underlayParallaxRatio;
        underlay.style.willChange = "transform";
        underlay.style.transition = "none";
        animateSpringParallel(underlay, {
          axis: "x",
          fromPx: fromUnderlay,
          toPx: toUnderlay,
          durationMs: handle.durationMs,
          normalizedProgress: handle.normalizedProgress,
          onFinish: () => {
            clearElementMotionStyles(underlay);
          },
        });
      } else if (!handle.animation) {
        setBackdropAnimating(backdrop, false);
        if (phaseRef.current === "open" && !dragStateRef.current.active) {
          setWorkspaceOccluded(true);
        }
      }
      return;
    }

    if (phase === "closing" && prevPhase !== "closing") {
      setWorkspaceOccluded(false);
      cancelPendingDragRaf();
      const seed = pendingCloseMotionRef.current;
      pendingCloseMotionRef.current = null;
      const liveTranslate = readCurrentTranslate(panel, axis);
      const fromPx = seed ? seed.fromPx : Math.max(0, liveTranslate);
      const velocityPxPerSec = seed ? seed.velocityPxPerSec : 0;
      const span = measurePanelSpan(panel, axis);
      const underlay = resolveUnderlay() ?? activeUnderlayRef.current;
      activeUnderlayRef.current = underlay;

      cancelActiveAnimations(panel);
      panel.style.willChange = "transform";
      panel.style.transition = "none";
      panel.style.transform = "";
      clearBackdropScrimStyles(backdropRef.current);

      let closedSettled = false;
      const finishClose = () => {
        if (closedSettled) return;
        closedSettled = true;
        cancelActiveAnimations(panelRef.current);
        clearElementMotionStyles(panelRef.current, true);
        clearElementMotionStyles(underlay);
        clearBackdropScrimStyles(backdropRef.current);
        activeUnderlayRef.current = null;
        setPhase("closed");
      };

      if (transitionMode === "page-jump" && !seed && fromPx < 2) {
        if (prefersReducedMotion() || typeof panel.animate !== "function") {
          const timer = setTimeout(finishClose, PAGE_JUMP_EXIT_MS);
          return () => clearTimeout(timer);
        }
        panel.style.willChange = "transform, opacity";
        setBackdropAnimating(backdropRef.current, true);
        const anim = panel.animate(
          [
            { transform: "translate3d(0, 0, 0)", opacity: 1 },
            { transform: `translate3d(${PAGE_JUMP_ENTER_OFFSET_PX}px, 0, 0)`, opacity: 0 },
          ],
          {
            duration: PAGE_JUMP_EXIT_MS,
            easing: PAGE_JUMP_EXIT_EASING,
            fill: "forwards",
          }
        );
        anim.onfinish = finishClose;
        const safetyTimer = setTimeout(finishClose, PAGE_JUMP_EXIT_MS + 75);
        return () => clearTimeout(safetyTimer);
      }

      setBackdropAnimating(backdropRef.current, true);
      const handle = animateSpringTransform(panel, {
        axis,
        fromPx,
        toPx: span,
        velocityPxPerSec,
        config: springConfig,
        onFinish: finishClose,
      });

      if (underlay && handle.durationMs > 0) {
        const progress = Math.max(0, Math.min(1, fromPx / span));
        const fromUnderlay = span * underlayParallaxRatio * (1 - progress);
        underlay.style.willChange = "transform";
        underlay.style.transition = "none";
        animateSpringParallel(underlay, {
          axis: "x",
          fromPx: fromUnderlay,
          toPx: 0,
          durationMs: handle.durationMs,
          normalizedProgress: handle.normalizedProgress,
          onFinish: () => {
            clearElementMotionStyles(underlay);
          },
        });
      }

      if (!handle.animation) {
        const timer = setTimeout(finishClose, closeDurationMs);
        return () => clearTimeout(timer);
      }

      const safetyTimer = setTimeout(
        finishClose,
        Math.max(closeDurationMs, handle.durationMs + 60)
      );
      return () => clearTimeout(safetyTimer);
    }
  }, [
    phase,
    axis,
    transitionMode,
    springConfig,
    underlayParallaxRatio,
    closeDurationMs,
    resolveUnderlay,
    cancelActiveAnimations,
    cancelPendingDragRaf,
    setWorkspaceOccluded,
  ]);

  const applyDragFrame = useCallback(() => {
    dragRafRef.current = 0;
    const st = dragStateRef.current;
    if (!st.active) return;
    const panel = panelRef.current;
    const backdrop = backdropRef.current;
    const underlay = activeUnderlayRef.current;
    const offset = st.currentOffset;

    if (axis === "x") {
      const progress = Math.max(0, Math.min(1, offset / st.span));
      if (panel) {
        panel.style.willChange = "transform";
        panel.style.transition = "none";
        panel.style.transform = formatAxisTranslate("x", offset);
      }
      if (underlay) {
        const underlayPx = st.span * underlayParallaxRatio * (1 - progress);
        underlay.style.willChange = "transform";
        underlay.style.transition = "none";
        underlay.style.transform = formatAxisTranslate("x", underlayPx);
      }
      setBackdropScrimDrag(backdrop, "x", progress);
      return;
    }

    if (panel) {
      panel.style.willChange = "transform";
      panel.style.transition = "none";
      panel.style.transform = formatAxisTranslate("y", offset);
    }
    const progress = offset > 0 ? Math.max(0, Math.min(1, offset / st.span)) : 0;
    setBackdropScrimDrag(backdrop, "y", progress);
  }, [axis, underlayParallaxRatio]);

  const touchHandlersRef = useRef({
    onTouchStart: (_e: ReactTouchEvent<HTMLDivElement>) => {},
    onTouchMove: (_e: ReactTouchEvent<HTMLDivElement>) => {},
    onTouchEnd: () => {},
  });

  touchHandlersRef.current = {
    onTouchStart: (e: ReactTouchEvent<HTMLDivElement>) => {
      const touch = e.touches?.[0];
      if (!touch || !openRef.current || phaseRef.current === "closing") return;
      if (axis === "x") {
        if (touch.clientX > 36) {
          dragStateRef.current.active = false;
          return;
        }
        const targetEl = e.target as HTMLElement | null;
        if (
          targetEl?.closest?.(
            "pre, code, table, .msg-code-pre, .msg-table-scroll, input[type='range']"
          )
        ) {
          dragStateRef.current.active = false;
          return;
        }
      }

      cancelPendingDragRaf();
      const panel = panelRef.current;
      const liveOffset = readCurrentTranslate(panel, axis);
      const hasInterruptOffset = Math.abs(liveOffset) > 0.5;
      if (panel) {
        cancelActiveAnimations(panel);
        if (hasInterruptOffset) {
          panel.style.transition = "none";
          panel.style.transform = formatAxisTranslate(axis, liveOffset);
        }
      }
      const underlay = resolveUnderlay() ?? activeUnderlayRef.current;
      if (underlay) {
        cancelActiveAnimations(underlay);
      }
      activeUnderlayRef.current = underlay;

      const span = measurePanelSpan(panel, axis);
      if (hasInterruptOffset) {
        setBackdropAnimating(backdropRef.current, true);
        setWorkspaceOccluded(false);
      }
      dragStateRef.current = {
        active: true,
        locked: axis === "y" || hasInterruptOffset,
        hasMoved: hasInterruptOffset,
        startX: touch.clientX,
        startY: touch.clientY,
        baseOffset: hasInterruptOffset ? liveOffset : 0,
        currentOffset: hasInterruptOffset ? liveOffset : 0,
        span,
      };
      velocityTrackerRef.current.reset(axis === "x" ? touch.clientX : touch.clientY);
    },
    onTouchMove: (e: ReactTouchEvent<HTMLDivElement>) => {
      const st = dragStateRef.current;
      if (!st.active) return;
      const touch = e.touches?.[0];
      if (!touch) return;

      if (axis === "x") {
        const rawDx = st.baseOffset + (touch.clientX - st.startX);
        const dy = Math.abs(touch.clientY - st.startY);
        if (!st.locked) {
          if (dy > Math.max(12, Math.abs(touch.clientX - st.startX) * 1.15)) {
            if (dy > 16) {
              st.active = false;
              st.hasMoved = false;
              if (!panelRef.current?.getAnimations?.().length) {
                clearBackdropScrimStyles(backdropRef.current);
              }
            }
            return;
          }
          if (touch.clientX - st.startX > 4 || st.baseOffset > 0) {
            st.locked = true;
            st.hasMoved = true;
            setBackdropAnimating(backdropRef.current, true);
            setWorkspaceOccluded(false);
          } else {
            return;
          }
        } else if (!st.hasMoved) {
          st.hasMoved = true;
          setBackdropAnimating(backdropRef.current, true);
          setWorkspaceOccluded(false);
        }
        st.currentOffset = Math.max(0, rawDx);
        velocityTrackerRef.current.addSample(touch.clientX);
      } else {
        const rawDy = st.baseOffset + (touch.clientY - st.startY);
        if (!st.hasMoved) {
          if (Math.abs(touch.clientY - st.startY) <= 2 && Math.abs(st.baseOffset) <= 0.5) {
            return;
          }
          st.hasMoved = true;
          setBackdropAnimating(backdropRef.current, true);
          setWorkspaceOccluded(false);
        }
        st.currentOffset = rawDy >= 0 ? rawDy : applyRubberBand(rawDy, 28, 0.45);
        velocityTrackerRef.current.addSample(touch.clientY);
      }

      if (!dragRafRef.current) {
        if (typeof requestAnimationFrame === "function") {
          dragRafRef.current = requestAnimationFrame(applyDragFrame);
        } else {
          applyDragFrame();
        }
      }
    },
    onTouchEnd: () => {
      const st = dragStateRef.current;
      if (!st.active) return;
      st.active = false;
      cancelPendingDragRaf();

      if (!st.locked || !st.hasMoved) {
        st.hasMoved = false;
        if (!panelRef.current?.getAnimations?.().length) {
          clearBackdropScrimStyles(backdropRef.current);
          if (phaseRef.current === "open") {
            setWorkspaceOccluded(true);
          }
        }
        return;
      }
      st.hasMoved = false;

      const panel = panelRef.current;
      const backdrop = backdropRef.current;
      const underlay = activeUnderlayRef.current;
      const offset = st.currentOffset;
      const velocity = velocityTrackerRef.current.getVelocity();
      const dismissed =
        st.locked && offset > 0 && shouldDismissBySpring(offset, velocity, st.span);

      if (dismissed) {
        setWorkspaceOccluded(false);
        pendingCloseMotionRef.current = {
          fromPx: offset,
          velocityPxPerSec: velocity,
        };
        if (panel) {
          panel.style.transition = "none";
          panel.style.transform = formatAxisTranslate(axis, offset);
        }
        onCloseRef.current();
        return;
      }

      if (panel) {
        panel.style.willChange = "transform";
        panel.style.transition = "none";
        panel.style.transform = "";
        const handle = animateSpringTransform(panel, {
          axis,
          fromPx: offset,
          toPx: 0,
          velocityPxPerSec: velocity,
          config: springConfig,
          onFinish: () => {
            clearElementMotionStyles(panel, true);
            clearBackdropScrimStyles(backdrop);
            if (phaseRef.current === "open" && !dragStateRef.current.active) {
              setWorkspaceOccluded(true);
            }
          },
        });
        if (underlay && handle.durationMs > 0) {
          const progress = Math.max(0, Math.min(1, offset / st.span));
          const fromUnderlay = st.span * underlayParallaxRatio * (1 - progress);
          const toUnderlay = st.span * underlayParallaxRatio;
          underlay.style.willChange = "transform";
          underlay.style.transition = "none";
          animateSpringParallel(underlay, {
            axis: "x",
            fromPx: fromUnderlay,
            toPx: toUnderlay,
            durationMs: handle.durationMs,
            normalizedProgress: handle.normalizedProgress,
            onFinish: () => {
              clearElementMotionStyles(underlay);
            },
          });
        }
      } else {
        clearBackdropScrimStyles(backdrop);
        if (phaseRef.current === "open") {
          setWorkspaceOccluded(true);
        }
      }
    },
  };

  // Referentially stable so memoized sheet/modal bodies never re-render when `phase` flips
  const handleProps = useMemo(
    () => ({
      onTouchStart: (e: ReactTouchEvent<HTMLDivElement>) =>
        touchHandlersRef.current.onTouchStart(e),
      onTouchMove: (e: ReactTouchEvent<HTMLDivElement>) =>
        touchHandlersRef.current.onTouchMove(e),
      onTouchEnd: () => touchHandlersRef.current.onTouchEnd(),
      onTouchCancel: () => touchHandlersRef.current.onTouchEnd(),
    }),
    []
  );

  const hidden = phase === "closed";
  const stateClass =
    phase === "open"
      ? "is-open"
      : phase === "closing"
        ? "is-closing"
        : phase === "opening"
          ? "is-opening"
          : "";

  return {
    hidden,
    stateClass,
    panelRef,
    backdropRef,
    handleProps,
  };
}
