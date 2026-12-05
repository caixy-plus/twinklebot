import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type TouchEvent,
} from "react";
import {
  REMOTE_ZOOM_MAX,
  REMOTE_ZOOM_MIN,
  clampRemoteViewportPan,
  computeFocusViewportForAnchor,
  computeFocusZoomScale,
  cycleNextZoomPreset,
  type RemoteFocusAnchor,
  type RemoteViewportState,
} from "/shared/computer-status.js";
import { resolveBotAvatar } from "../../avatars.js";
import {
  closeBotScreenOverlay,
  refreshComputerDisplays,
  setNovncMode,
  showToast,
  stopCurrentSessionTask,
} from "../../services/actions.js";
import { apiJson } from "../../services/api-client.js";
import { hasConnectedNodeCapability } from "../../services/ota-updater.js";
import { useI18n } from "../../services/i18n.js";
import {
  buildNovncSrc,
  isImeConfirmEnter,
  isSessionCurrentlyBusy,
} from "../../state/helpers.js";
import {
  getActiveSessionFromState,
  setState,
  useStore,
} from "../../state/store.js";
import { AvatarNode } from "../common/AvatarView.js";
import { AppSelect } from "../common/AppSelect.js";
import { DialogCloseButton, dismissOnBackdrop } from "../common/DialogControls.js";

const DEFAULT_FOCUS_ANCHOR: RemoteFocusAnchor = { nx: 0.5, ny: 0.48 };

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

export function BotComputerOverlay() {
  const screenOverlayOpen = useStore((s) => s.screenOverlayOpen);
  const screenConnecting = useStore((s) => s.screenConnecting);
  const takeoverActive = useStore((s) => s.takeoverActive);
  const landscapeDesktop = useStore((s) => s.landscapeDesktop);
  const config = useStore((s) => s.config);
  const activeBaseUrl = useStore((s) => s.activeBaseUrl);
  const activeAuthToken = useStore((s) => s.activeAuthToken);
  const activeSession = useStore((s) => getActiveSessionFromState(s));
  const sessions = useStore((s) => s.sessions);
  const activeSessionId = useStore((s) => s.activeSessionId);
  const primarySessionId = useStore((s) => s.primarySessionId);
  const sessionStatus = useStore((s) => s.sessionStatus);
  const diagnostics = useStore((s) => s.diagnostics);
  const computerDisplays = useStore((s) => s.computerDisplays);
  const groupActiveSpeakerBySession = useStore((s) => s.groupActiveSpeakerBySession);
  const screenOverlayTargetBotId = useStore((s) => s.screenOverlayTargetBotId);
  const novncReconnectSeq = useStore((s) => s.novncReconnectSeq);

  const isGroup = activeSession?.type === "group";
  const groupMembers =
    isGroup && Array.isArray(activeSession?.memberBotIds)
      ? activeSession.memberBotIds
          .map((id: string) => sessions.find((item: any) => item.id === id))
          .filter(Boolean)
      : [];

  const multiDisplayEnabled = hasConnectedNodeCapability("multi-display-v1", { diagnostics });
  const remoteInputSupported = hasConnectedNodeCapability("computer-remote-input-v1", {
    diagnostics,
  });

  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [remoteInputText, setRemoteInputText] = useState("");
  const [sendingRemoteInput, setSendingRemoteInput] = useState(false);
  const [kbBottomOffset, setKbBottomOffset] = useState(0);
  const [viewport, setViewport] = useState<RemoteViewportState>({
    zoom: 1,
    panX: 0,
    panY: 0,
  });
  const [isGesturing, setIsGesturing] = useState(false);
  const [takeoverConfirmOpen, setTakeoverConfirmOpen] = useState(false);
  const [tapRipple, setTapRipple] = useState<{
    nx: number;
    ny: number;
    seq: number;
  } | null>(null);

  const remoteInputRef = useRef<HTMLInputElement | null>(null);
  const remoteImeCompEndRef = useRef(0);
  const stageOuterRef = useRef<HTMLDivElement | null>(null);
  const stageFrameRef = useRef<HTMLDivElement | null>(null);
  const novncFrameRef = useRef<HTMLIFrameElement | null>(null);
  const lastTapAnchorRef = useRef<RemoteFocusAnchor>({ ...DEFAULT_FOCUS_ANCHOR });
  const autoZoomedForKeyboardRef = useRef(false);
  const tapRippleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapRippleSeqRef = useRef(0);
  const keyboardOpenRef = useRef(false);
  const viewportRef = useRef<RemoteViewportState>(viewport);
  const outerTouchRef = useRef<{
    mode: "none" | "pinch" | "pan" | "tap";
    prevDist: number;
    prevMidX: number;
    prevMidY: number;
    startX: number;
    startY: number;
    startAt: number;
    lastTapAt: number;
    lastTapX: number;
    lastTapY: number;
    lastPinchEndAt: number;
  }>({
    mode: "none",
    prevDist: 0,
    prevMidX: 0,
    prevMidY: 0,
    startX: 0,
    startY: 0,
    startAt: 0,
    lastTapAt: 0,
    lastTapX: 0,
    lastTapY: 0,
    lastPinchEndAt: 0,
  });

  const { t } = useI18n();

  keyboardOpenRef.current = keyboardOpen;
  viewportRef.current = viewport;

  const measureStageDims = useCallback(() => {
    const outer = stageOuterRef.current;
    const frame = stageFrameRef.current;
    const vw = typeof window !== "undefined" ? window.innerWidth : 390;
    const vh = typeof window !== "undefined" ? window.innerHeight : 844;
    const stageWidth =
      outer && outer.clientWidth > 0 ? outer.clientWidth : Math.max(240, vw - 20);
    const stageHeight =
      outer && outer.clientHeight > 0 ? outer.clientHeight : Math.max(200, vh - 180);
    let frameWidth = frame && frame.offsetWidth > 0 ? frame.offsetWidth : 0;
    let frameHeight = frame && frame.offsetHeight > 0 ? frame.offsetHeight : 0;
    if (frameWidth <= 0 || frameHeight <= 0) {
      const ratio = 16 / 10;
      if (stageWidth / stageHeight > ratio) {
        frameHeight = stageHeight;
        frameWidth = frameHeight * ratio;
      } else {
        frameWidth = stageWidth;
        frameHeight = frameWidth / ratio;
      }
    }
    return { stageWidth, stageHeight, frameWidth, frameHeight };
  }, []);

  const focusViewportAt = useCallback(
    (anchor: RemoteFocusAnchor, targetZoom: number, markAuto = false) => {
      const dims = measureStageDims();
      const next = computeFocusViewportForAnchor({
        anchor,
        zoom: targetZoom,
        stageWidth: dims.stageWidth,
        stageHeight: dims.stageHeight,
        frameWidth: dims.frameWidth,
        frameHeight: dims.frameHeight,
      });
      autoZoomedForKeyboardRef.current = markAuto && next.zoom > 1.001;
      setViewport(next);
    },
    [measureStageDims]
  );

  const resetViewport = useCallback(() => {
    autoZoomedForKeyboardRef.current = false;
    setViewport({ zoom: 1, panX: 0, panY: 0 });
  }, []);

  const showTapRipple = useCallback((nx: number, ny: number) => {
    if (tapRippleTimerRef.current) {
      clearTimeout(tapRippleTimerRef.current);
      tapRippleTimerRef.current = null;
    }
    tapRippleSeqRef.current += 1;
    setTapRipple({ nx, ny, seq: tapRippleSeqRef.current });
    tapRippleTimerRef.current = setTimeout(() => {
      setTapRipple(null);
      tapRippleTimerRef.current = null;
    }, 600);
  }, []);

  useEffect(() => {
    if (!screenOverlayOpen) {
      setKeyboardOpen(false);
      setRemoteInputText("");
      setKbBottomOffset(0);
      setTakeoverConfirmOpen(false);
      setIsGesturing(false);
      setTapRipple(null);
      if (tapRippleTimerRef.current) {
        clearTimeout(tapRippleTimerRef.current);
        tapRippleTimerRef.current = null;
      }
      lastTapAnchorRef.current = { ...DEFAULT_FOCUS_ANCHOR };
      resetViewport();
    }
  }, [screenOverlayOpen, resetViewport]);

  useEffect(() => {
    if (takeoverActive && takeoverConfirmOpen) {
      setTakeoverConfirmOpen(false);
    }
  }, [takeoverActive, takeoverConfirmOpen]);

  useEffect(() => {
    if (!screenOverlayOpen || !takeoverConfirmOpen || typeof window === "undefined") {
      return;
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setTakeoverConfirmOpen(false);
      }
    };
    window.addEventListener("keydown", handleEsc, true);
    return () => window.removeEventListener("keydown", handleEsc, true);
  }, [screenOverlayOpen, takeoverConfirmOpen]);

  useEffect(() => {
    if (!screenOverlayOpen || !keyboardOpen || typeof window === "undefined") {
      setKbBottomOffset(0);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;
    const syncKbOffset = () => {
      const inset = Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)));
      setKbBottomOffset(inset);
    };
    syncKbOffset();
    vv.addEventListener("resize", syncKbOffset);
    vv.addEventListener("scroll", syncKbOffset);
    return () => {
      vv.removeEventListener("resize", syncKbOffset);
      vv.removeEventListener("scroll", syncKbOffset);
    };
  }, [screenOverlayOpen, keyboardOpen]);

  const reclampOrRefocusViewport = useCallback(() => {
    const cur = viewportRef.current;
    if (cur.zoom <= 1.001 && cur.panX === 0 && cur.panY === 0) return;
    const dims = measureStageDims();
    if (keyboardOpenRef.current && autoZoomedForKeyboardRef.current && cur.zoom > 1.05) {
      const refocused = computeFocusViewportForAnchor({
        anchor: lastTapAnchorRef.current,
        zoom: cur.zoom,
        stageWidth: dims.stageWidth,
        stageHeight: dims.stageHeight,
        frameWidth: dims.frameWidth,
        frameHeight: dims.frameHeight,
      });
      setViewport(refocused);
      return;
    }
    const clamped = clampRemoteViewportPan({
      zoom: cur.zoom,
      panX: cur.panX,
      panY: cur.panY,
      stageWidth: dims.stageWidth,
      stageHeight: dims.stageHeight,
      frameWidth: dims.frameWidth,
      frameHeight: dims.frameHeight,
    });
    setViewport(clamped);
  }, [measureStageDims]);

  useEffect(() => {
    if (!screenOverlayOpen || typeof ResizeObserver === "undefined") return;
    const outer = stageOuterRef.current;
    if (!outer) return;
    const ro = new ResizeObserver(() => {
      reclampOrRefocusViewport();
    });
    ro.observe(outer);
    return () => ro.disconnect();
  }, [screenOverlayOpen, reclampOrRefocusViewport]);

  useEffect(() => {
    if (!screenOverlayOpen) return;
    const id = requestAnimationFrame(() => {
      reclampOrRefocusViewport();
    });
    return () => cancelAnimationFrame(id);
  }, [screenOverlayOpen, kbBottomOffset, landscapeDesktop, keyboardOpen, reclampOrRefocusViewport]);

  useEffect(() => {
    if (!screenOverlayOpen || typeof window === "undefined") return;
    const handleMessage = (e: MessageEvent) => {
      const frameWin = novncFrameRef.current?.contentWindow;
      if (!frameWin || e.source !== frameWin) return;
      const d = e.data;
      if (!d || typeof d !== "object") return;
      if (d.type === "twinklebot:vnc_tap") {
        const nx = clamp01(Number(d.nx));
        const ny = clamp01(Number(d.ny));
        const anchor = { nx, ny };
        lastTapAnchorRef.current = anchor;
        showTapRipple(nx, ny);
        if (keyboardOpenRef.current && viewportRef.current.zoom > 1.05) {
          focusViewportAt(anchor, viewportRef.current.zoom, autoZoomedForKeyboardRef.current);
        }
        return;
      }
      if (d.type === "twinklebot:vnc_pinch") {
        const scaleFactor = Number(d.scaleFactor);
        const dx = Number(d.dx) || 0;
        const dy = Number(d.dy) || 0;
        const cx = clamp01(Number(d.cx));
        const cy = clamp01(Number(d.cy));
        if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) return;
        setIsGesturing(true);
        autoZoomedForKeyboardRef.current = false;
        const dims = measureStageDims();
        setViewport((prev) => {
          const nextZoom = Math.min(
            REMOTE_ZOOM_MAX,
            Math.max(REMOTE_ZOOM_MIN, prev.zoom * scaleFactor)
          );
          const nextPanX = prev.panX + dx - (cx - 0.5) * dims.frameWidth * (nextZoom - prev.zoom);
          const nextPanY = prev.panY + dy - (cy - 0.5) * dims.frameHeight * (nextZoom - prev.zoom);
          return clampRemoteViewportPan({
            zoom: nextZoom,
            panX: nextPanX,
            panY: nextPanY,
            stageWidth: dims.stageWidth,
            stageHeight: dims.stageHeight,
            frameWidth: dims.frameWidth,
            frameHeight: dims.frameHeight,
          });
        });
        return;
      }
      if (d.type === "twinklebot:vnc_pinch_end") {
        setIsGesturing(false);
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [screenOverlayOpen, focusViewportAt, measureStageDims, showTapRipple]);

  const activeSpeakerId = activeSessionId
    ? groupActiveSpeakerBySession?.[activeSessionId] || ""
    : "";
  const targetDisplayBotId = isGroup
    ? screenOverlayTargetBotId &&
      groupMembers.some((m: any) => m.id === screenOverlayTargetBotId)
      ? screenOverlayTargetBotId
      : activeSpeakerId && groupMembers.some((m: any) => m.id === activeSpeakerId)
        ? activeSpeakerId
        : groupMembers[0]?.id || activeSessionId
    : activeSessionId;

  const targetBotSession = isGroup
    ? groupMembers.find((m: any) => m.id === targetDisplayBotId) || activeSession
    : activeSession;

  const displayName =
    targetBotSession?.title && targetBotSession.title !== "New Session"
      ? targetBotSession.title
      : "Twinkle";
  const av = resolveBotAvatar(targetBotSession, primarySessionId);

  const boundDisplay = multiDisplayEnabled
    ? computerDisplays?.bindings?.[String(targetDisplayBotId || "")] || ""
    : "";

  const viewOnly = !takeoverActive;
  const dimsText =
    config?.screen?.width && config?.screen?.height
      ? `${config.screen.width}×${config.screen.height}`
      : "1440×900";
  const novncSrc =
    screenOverlayOpen && config?.novncUrl
      ? buildNovncSrc(
          config.novncUrl,
          viewOnly,
          activeBaseUrl,
          activeAuthToken,
          multiDisplayEnabled && activeSessionId
            ? isGroup && targetDisplayBotId
              ? { sessionId: activeSessionId, botId: targetDisplayBotId }
              : { sessionId: activeSessionId }
            : undefined
        )
      : "about:blank";
  const isRunning = isSessionCurrentlyBusy(sessionStatus);

  const engageTakeover = () => {
    setNovncMode(false);
    void apiJson("/api/control", {
      method: "POST",
      body: JSON.stringify({ action: "pause", sessionId: activeSessionId }),
    }).catch(() => {});
  };

  const openKeyboardNow = (autoFocusZoom = true) => {
    const dims = measureStageDims();
    const isPortrait =
      typeof window !== "undefined" ? window.innerHeight >= window.innerWidth : true;
    if (autoFocusZoom) {
      const autoZoom = computeFocusZoomScale({
        frameWidth: dims.frameWidth,
        isPortrait,
      });
      if (autoZoom > 1.05 && viewportRef.current.zoom < autoZoom - 0.05) {
        focusViewportAt(lastTapAnchorRef.current, autoZoom, true);
      }
    }
    if (!remoteInputSupported) {
      const frame = novncFrameRef.current || (document.getElementById("novnc-frame") as HTMLIFrameElement | null);
      try {
        const targetOrigin =
          novncSrc && novncSrc !== "about:blank"
            ? new URL(novncSrc, window.location.href).origin
            : window.location.origin;
        frame?.contentWindow?.postMessage(
          { type: "twinklebot:focus_keyboard" },
          targetOrigin
        );
      } catch {}
      return;
    }
    setKeyboardOpen(true);
    requestAnimationFrame(() => {
      remoteInputRef.current?.focus();
    });
  };

  const closeKeyboardNow = () => {
    setKeyboardOpen(false);
    remoteInputRef.current?.blur();
    if (autoZoomedForKeyboardRef.current) {
      resetViewport();
    }
  };

  const handleToggleKeyboard = () => {
    if (keyboardOpen) {
      setTakeoverConfirmOpen(false);
      closeKeyboardNow();
      return;
    }
    if (viewOnly) {
      setTakeoverConfirmOpen((prev) => !prev);
      return;
    }
    setTakeoverConfirmOpen(false);
    openKeyboardNow(true);
  };

  const handleConfirmTakeoverAndKeyboard = () => {
    setTakeoverConfirmOpen(false);
    engageTakeover();
    openKeyboardNow(true);
  };

  const handleCancelTakeoverConfirm = () => {
    setTakeoverConfirmOpen(false);
  };

  const handleCycleZoom = () => {
    const nextZoom = cycleNextZoomPreset(viewport.zoom);
    if (nextZoom <= 1.01) {
      resetViewport();
    } else {
      focusViewportAt(lastTapAnchorRef.current, nextZoom, false);
    }
  };

  const computeAnchorFromClientPoint = (clientX: number, clientY: number): RemoteFocusAnchor => {
    const rect = stageFrameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return { ...DEFAULT_FOCUS_ANCHOR };
    }
    return {
      nx: clamp01((clientX - rect.left) / rect.width),
      ny: clamp01((clientY - rect.top) / rect.height),
    };
  };

  const handleOuterTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) return;
    const state = outerTouchRef.current;
    if (e.touches.length >= 2) {
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      state.mode = "pinch";
      state.prevDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      state.prevMidX = (t0.clientX + t1.clientX) / 2;
      state.prevMidY = (t0.clientY + t1.clientY) / 2;
      setIsGesturing(true);
      autoZoomedForKeyboardRef.current = false;
      return;
    }
    if (e.touches.length === 1) {
      const t0 = e.touches[0];
      state.startX = t0.clientX;
      state.startY = t0.clientY;
      state.prevMidX = t0.clientX;
      state.prevMidY = t0.clientY;
      state.startAt = Date.now();
      state.mode = viewOnly && viewportRef.current.zoom > 1.01 ? "pan" : "tap";
    }
  };

  const handleOuterTouchMove = (e: TouchEvent<HTMLDivElement>) => {
    const state = outerTouchRef.current;
    if (state.mode === "pinch" && e.touches.length >= 2) {
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      const scaleFactor = state.prevDist > 0 ? dist / state.prevDist : 1;
      const dx = midX - state.prevMidX;
      const dy = midY - state.prevMidY;
      state.prevDist = dist;
      state.prevMidX = midX;
      state.prevMidY = midY;
      const anchor = computeAnchorFromClientPoint(midX, midY);
      const dims = measureStageDims();
      setViewport((prev) => {
        const nextZoom = Math.min(
          REMOTE_ZOOM_MAX,
          Math.max(REMOTE_ZOOM_MIN, prev.zoom * scaleFactor)
        );
        const nextPanX =
          prev.panX + dx - (anchor.nx - 0.5) * dims.frameWidth * (nextZoom - prev.zoom);
        const nextPanY =
          prev.panY + dy - (anchor.ny - 0.5) * dims.frameHeight * (nextZoom - prev.zoom);
        return clampRemoteViewportPan({
          zoom: nextZoom,
          panX: nextPanX,
          panY: nextPanY,
          stageWidth: dims.stageWidth,
          stageHeight: dims.stageHeight,
          frameWidth: dims.frameWidth,
          frameHeight: dims.frameHeight,
        });
      });
      return;
    }
    if (e.touches.length === 1 && (state.mode === "pan" || (state.mode === "tap" && viewOnly && viewportRef.current.zoom > 1.01))) {
      const t0 = e.touches[0];
      const moved = Math.hypot(t0.clientX - state.startX, t0.clientY - state.startY);
      if (moved >= 8 && state.mode === "tap") {
        state.mode = "pan";
        setIsGesturing(true);
        autoZoomedForKeyboardRef.current = false;
      }
      if (state.mode === "pan") {
        const dx = t0.clientX - state.prevMidX;
        const dy = t0.clientY - state.prevMidY;
        state.prevMidX = t0.clientX;
        state.prevMidY = t0.clientY;
        const dims = measureStageDims();
        setViewport((prev) =>
          clampRemoteViewportPan({
            zoom: prev.zoom,
            panX: prev.panX + dx,
            panY: prev.panY + dy,
            stageWidth: dims.stageWidth,
            stageHeight: dims.stageHeight,
            frameWidth: dims.frameWidth,
            frameHeight: dims.frameHeight,
          })
        );
      }
    }
  };

  const handleOuterTouchEnd = (e: TouchEvent<HTMLDivElement>) => {
    const state = outerTouchRef.current;
    if (state.mode === "pinch") {
      if (e.touches.length < 2) {
        state.mode = "none";
        state.prevDist = 0;
        state.lastPinchEndAt = Date.now();
        setIsGesturing(false);
      }
      return;
    }
    if (state.mode === "pan") {
      if (e.touches.length === 0) {
        state.mode = "none";
        setIsGesturing(false);
      }
      return;
    }
    if (state.mode === "tap" && e.touches.length === 0) {
      state.mode = "none";
      if (!viewOnly || Date.now() - state.lastPinchEndAt <= 250) return;
      const changed = e.changedTouches[0];
      const cx = changed ? changed.clientX : state.startX;
      const cy = changed ? changed.clientY : state.startY;
      const dist = Math.hypot(cx - state.startX, cy - state.startY);
      const dt = Date.now() - state.startAt;
      if (dist < 18 && dt < 650) {
        const anchor = computeAnchorFromClientPoint(cx, cy);
        lastTapAnchorRef.current = anchor;
        showTapRipple(anchor.nx, anchor.ny);
        const now = Date.now();
        const sinceLast = now - state.lastTapAt;
        const tapGapDist = Math.hypot(cx - state.lastTapX, cy - state.lastTapY);
        if (sinceLast < 320 && tapGapDist < 36) {
          state.lastTapAt = 0;
          if (viewportRef.current.zoom > 1.05) {
            resetViewport();
          } else {
            focusViewportAt(anchor, 2, false);
          }
        } else {
          state.lastTapAt = now;
          state.lastTapX = cx;
          state.lastTapY = cy;
        }
      }
    }
  };

  const sendRemotePayload = async (payload: {
    text?: string;
    key?: string;
    pressEnter?: boolean;
  }) => {
    if (sendingRemoteInput) return;
    setSendingRemoteInput(true);
    try {
      await apiJson("/api/computer/input", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          sessionId: activeSessionId || undefined,
          botId: targetDisplayBotId || undefined,
        }),
      });
      if (payload.text) {
        setRemoteInputText("");
      }
      remoteInputRef.current?.focus();
    } catch (err: any) {
      showToast(
        t("computer.remoteSendFailed", {
          error: err?.message || t("computer.connectionError"),
        })
      );
    } finally {
      setSendingRemoteInput(false);
    }
  };

  const handleRemoteInputSubmit = (e: FormEvent) => {
    e.preventDefault();
    const val = remoteInputText;
    if (!val) return;
    void sendRemotePayload({ text: val, pressEnter: false });
  };

  const isZoomed = viewport.zoom > 1.01;
  const hasTransform = isZoomed || viewport.panX !== 0 || viewport.panY !== 0;
  const stageFrameStyle: CSSProperties | undefined = hasTransform
    ? {
        transform: `translate3d(${viewport.panX}px, ${viewport.panY}px, 0) scale(${viewport.zoom})`,
      }
    : undefined;
  const overlayStyle: CSSProperties | undefined =
    kbBottomOffset > 0
      ? ({ "--bc-kb-inset": `${kbBottomOffset}px` } as CSSProperties)
      : undefined;
  const onScreenBackdropClick = dismissOnBackdrop(closeBotScreenOverlay);

  return (
    <section
      id="bot-screen-overlay"
      className="bot-screen-overlay"
      data-takeover={takeoverActive ? "true" : "false"}
      data-keyboard-open={keyboardOpen ? "true" : "false"}
      data-landscape-desktop={landscapeDesktop ? "true" : undefined}
      style={overlayStyle}
      role="dialog"
      aria-modal="true"
      aria-label={t("computer.screenAria", { name: displayName })}
      hidden={!screenOverlayOpen}
      onClick={onScreenBackdropClick}
    >
      <DialogCloseButton
        id="exit-fullscreen-btn"
        className="screen-exit-btn"
        label={t("computer.exitBtn")}
        onDismiss={closeBotScreenOverlay}
      />
      <div className="screen-zoom-pill" id="screen-zoom-pill">
        <button
          id="screen-zoom-btn"
          type="button"
          className="screen-zoom-btn"
          aria-label={t("computer.zoomAria")}
          title={t("computer.zoomAria")}
          onClick={handleCycleZoom}
        >
          {`${Number(viewport.zoom.toFixed(1))}×`}
        </button>
        {isZoomed && (
          <button
            id="screen-zoom-reset-btn"
            type="button"
            className="screen-zoom-reset-btn"
            onClick={resetViewport}
          >
            {t("computer.zoomReset")}
          </button>
        )}
      </div>

      <div
        ref={stageOuterRef}
        className="screen-stage-outer"
        onClick={onScreenBackdropClick}
        onTouchStart={handleOuterTouchStart}
        onTouchMove={handleOuterTouchMove}
        onTouchEnd={handleOuterTouchEnd}
        onTouchCancel={handleOuterTouchEnd}
      >
        <div
          ref={stageFrameRef}
          className={`screen-stage-frame${isGesturing ? " is-gesturing" : ""}${isZoomed ? " is-zoomed" : ""}`}
          data-zoom={String(viewport.zoom)}
          style={stageFrameStyle}
        >
          <span id="screen-dims" className="sr-only">
            {dimsText}
          </span>
          <span id="toolbar-hint" className="sr-only">
            {viewOnly ? t("computer.hintViewOnly") : t("computer.hintTakeover")}
          </span>

          <div
            id="screen-connecting-mask"
            className="screen-connecting-mask"
            hidden={!screenConnecting}
          >
            <div className="connecting-mascot-row">
              <span className="connecting-dot dot-left" />
              <div className="connecting-blob" id="connecting-blob-slot">
                <AvatarNode avatar={av} />
              </div>
              <span className="connecting-dot dot-right" />
            </div>
            <div className="connecting-label">{t("computer.connecting")}</div>
          </div>

          <iframe
            ref={novncFrameRef}
            key={novncReconnectSeq}
            id="novnc-frame"
            className="novnc-frame"
            title="Ubuntu XFCE Desktop"
            src={novncSrc}
            data-reconnect-seq={novncReconnectSeq}
            allow="clipboard-read; clipboard-write"
          />

          {tapRipple && (
            <span
              key={tapRipple.seq}
              className="screen-tap-ripple"
              style={{
                left: `${tapRipple.nx * 100}%`,
                top: `${tapRipple.ny * 100}%`,
              }}
              aria-hidden="true"
            />
          )}
        </div>
      </div>

      <div className="screen-bottom-pill-wrap">
        <div
          className="screen-control-pill"
          id="screen-control-pill"
          data-controlling={takeoverActive ? "true" : "false"}
        >
          <div className="screen-control-status" id="screen-control-status">
            <svg
              id="screen-icon-watch"
              className="icon-svg"
              viewBox="0 0 20 20"
              fill="none"
              aria-hidden="true"
              hidden={!viewOnly}
            >
              <path
                d="M2.2 10C3.8 6.4 6.6 4.5 10 4.5C13.4 4.5 16.2 6.4 17.8 10C16.2 13.6 13.4 15.5 10 15.5C6.6 15.5 3.8 13.6 2.2 10Z"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <circle cx="10" cy="10" r="2.3" stroke="currentColor" strokeWidth="1.5" />
            </svg>
            <svg
              id="screen-icon-control"
              className="icon-svg"
              viewBox="0 0 20 20"
              fill="none"
              aria-hidden="true"
              hidden={viewOnly}
            >
              <path
                d="M5 4L15 8.8L10.2 10.6L8.4 15.4L5 4Z"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
            </svg>
            <span id="screen-status-label">
              {viewOnly ? t("computer.viewOnly") : t("computer.takeoverExclusive")}
              {boundDisplay
                ? ` · ${displayName} (${boundDisplay})`
                : isGroup
                  ? ` · ${displayName}`
                  : ""}
            </span>
          </div>

          {multiDisplayEnabled && isGroup && groupMembers.length > 1 && (
            <AppSelect
              id="group-screen-member-select"
              aria-label={t("computer.switchGroupScreenAria")}
              value={targetDisplayBotId || ""}
              onChange={(e) => {
                setState({
                  screenOverlayTargetBotId: e.target.value || null,
                  screenConnecting: true,
                });
                setTimeout(() => {
                  setState({ screenConnecting: false });
                  void refreshComputerDisplays();
                }, 420);
              }}
              style={{
                background: "rgba(255,255,255,0.12)",
                color: "inherit",
                border: "1px solid rgba(255,255,255,0.2)",
                borderRadius: "999px",
                padding: "3px 10px",
                fontSize: "12px",
                cursor: "pointer",
              }}
            >
              {groupMembers.map((m: any) => {
                const mDisp = computerDisplays?.bindings?.[String(m.id)] || "";
                return (
                  <option key={m.id} value={m.id} style={{ color: "#111" }}>
                    {m.title || "Bot"}
                    {mDisp ? ` (${mDisp})` : ""}
                  </option>
                );
              })}
            </AppSelect>
          )}

          <button
            id="pause-btn"
            type="button"
            className="screen-takeover-btn"
            hidden={!viewOnly}
            onClick={() => engageTakeover()}
          >
            {t("computer.takeoverBtn")}
          </button>

          <button
            id="resume-btn"
            type="button"
            className="screen-release-btn"
            hidden={viewOnly}
            onClick={async () => {
              if (keyboardOpen) {
                closeKeyboardNow();
              }
              setNovncMode(true);
              await apiJson("/api/control", {
                method: "POST",
                body: JSON.stringify({ action: "resume", sessionId: activeSessionId }),
              }).catch(() => {});
            }}
          >
            {t("common.stop")}
          </button>

          <button
            id="stop-btn"
            type="button"
            className="screen-abort-btn"
            hidden={!isRunning}
            title={t("computer.abortTaskTitle")}
            onClick={() => stopCurrentSessionTask()}
          >
            {t("computer.abortTask")}
          </button>
        </div>
      </div>

      {takeoverConfirmOpen && viewOnly && (
        <div
          className="screen-takeover-confirm-layer"
          onClick={dismissOnBackdrop(handleCancelTakeoverConfirm)}
        >
          <div
            id="screen-takeover-confirm"
            className="screen-takeover-confirm"
            role="alertdialog"
            aria-modal="false"
            aria-labelledby="screen-takeover-confirm-title"
            aria-describedby="screen-takeover-confirm-desc"
          >
            <div className="screen-takeover-confirm-head">
              <div id="screen-takeover-confirm-title" className="screen-takeover-confirm-title">
                {isRunning
                  ? t("computer.takeoverConfirmTitleBusy")
                  : t("computer.takeoverConfirmTitleIdle")}
              </div>
              <DialogCloseButton
                id="screen-takeover-confirm-close-btn"
                className="screen-exit-btn screen-takeover-confirm-close"
                onDismiss={handleCancelTakeoverConfirm}
              />
              <div id="screen-takeover-confirm-desc" className="screen-takeover-confirm-desc">
                {isRunning
                  ? t("computer.takeoverConfirmDescBusy")
                  : t("computer.takeoverConfirmDescIdle")}
              </div>
            </div>
            <div className="screen-takeover-confirm-actions">
              <button
                id="screen-takeover-confirm-cancel"
                type="button"
                className="screen-takeover-confirm-btn"
                onClick={handleCancelTakeoverConfirm}
              >
                {isRunning
                  ? t("computer.takeoverConfirmCancelBusy")
                  : t("computer.takeoverConfirmCancelIdle")}
              </button>
              <button
                id="screen-takeover-confirm-ok"
                type="button"
                className="screen-takeover-confirm-btn is-primary"
                onClick={handleConfirmTakeoverAndKeyboard}
              >
                {t("computer.takeoverConfirmOk")}
              </button>
            </div>
          </div>
        </div>
      )}

      {keyboardOpen && remoteInputSupported && (
        <form
          id="screen-remote-input-bar"
          className="screen-remote-input-bar"
          style={
            kbBottomOffset > 0
              ? { bottom: `${kbBottomOffset + 10}px` }
              : undefined
          }
          onSubmit={handleRemoteInputSubmit}
        >
          <input
            ref={remoteInputRef}
            id="screen-remote-input"
            type="text"
            className="screen-remote-input"
            placeholder={t("computer.remoteInputPlaceholder")}
            value={remoteInputText}
            onChange={(e) => setRemoteInputText(e.target.value)}
            onCompositionEnd={(e) => {
              remoteImeCompEndRef.current = e.timeStamp;
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                isImeConfirmEnter(e.nativeEvent, remoteImeCompEndRef.current)
              ) {
                e.preventDefault();
              }
            }}
            autoComplete="off"
            autoCapitalize="off"
          />
          <button
            type="submit"
            id="screen-remote-send-btn"
            className="screen-remote-action-btn is-primary"
            disabled={sendingRemoteInput || !remoteInputText}
          >
            {t("common.send")}
          </button>
          <button
            type="button"
            id="screen-remote-enter-btn"
            className="screen-remote-action-btn"
            disabled={sendingRemoteInput}
            onClick={() => void sendRemotePayload({ key: "Return" })}
          >
            {t("computer.keyEnter")}
          </button>
          <button
            type="button"
            id="screen-remote-backspace-btn"
            className="screen-remote-action-btn"
            disabled={sendingRemoteInput}
            onClick={() => void sendRemotePayload({ key: "BackSpace" })}
          >
            {t("computer.keyBackspace")}
          </button>
          <button
            type="button"
            id="screen-remote-close-btn"
            className="screen-remote-action-btn"
            onClick={closeKeyboardNow}
          >
            {t("computer.collapseBar")}
          </button>
        </form>
      )}

      <button
        id="screen-keyboard-btn"
        type="button"
        className={`screen-keyboard-btn${keyboardOpen ? " is-active" : ""}`}
        style={
          keyboardOpen && kbBottomOffset > 0
            ? { bottom: `${kbBottomOffset + 14}px` }
            : undefined
        }
        title={keyboardOpen ? t("computer.hideKeyboard") : t("computer.showKeyboard")}
        aria-label={keyboardOpen ? t("computer.hideKeyboard") : t("computer.showKeyboard")}
        onClick={handleToggleKeyboard}
      >
        <svg className="icon-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect
            x="2.2"
            y="4.5"
            width="15.6"
            height="11"
            rx="2.4"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            d="M5.2 8H6.6M8.6 8H10M12 8H13.4M15.2 8H15.4M5.2 10.6H6.6M8.6 10.6H10M12 10.6H14.8M6.6 13H13.4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </section>
  );
}
