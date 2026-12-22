import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import {
  minimizeOrExitMobileApp,
  onHardwareBackButton,
} from "../mobile-bridge.js";
import {
  initKeyboardViewportSync,
  isMobileViewport,
} from "../mobile-ui.js";
import {
  animateSpringParallel,
  animateSpringTransform,
  PAGE_SPRING,
  readCurrentTranslate,
  shouldDismissBySpring,
  TouchVelocityTracker,
} from "../motion-spring.js";
import {
  closeAllPopovers,
  closeAppsModal,
  closeBotScreenOverlay,
  closeNewChatBar,
  closeSettingsModal,
  openAppsModal,
  resolveConfirmDialog,
  scrollChatStreamToBottom,
} from "../services/actions.js";
import { dismissLanOfflineModal } from "../services/api-client.js";
import { shouldShowAccountDisconnectedGate } from "../services/network-monitor.js";
import { getState, setState, useStore } from "../state/store.js";
import { dismissOpenAppSelect } from "../components/common/AppSelect.js";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function cancelElAnimations(el: HTMLElement | null): void {
  if (!el || typeof el.getAnimations !== "function") return;
  for (const anim of el.getAnimations()) {
    try {
      anim.cancel();
    } catch {
      // ignore
    }
  }
}

function clearStageMotionStyles(
  chatStage: HTMLElement | null,
  sidebar: HTMLElement | null
): void {
  if (chatStage) {
    chatStage.style.transition = "";
    chatStage.style.transform = "";
    chatStage.style.willChange = "";
  }
  if (sidebar) {
    sidebar.style.transition = "";
    sidebar.style.transform = "";
    sidebar.style.opacity = "";
    sidebar.style.willChange = "";
  }
}

export function useMobileViewport(chatStageRef: RefObject<HTMLElement | null>) {
  const mobileView = useStore((s) => s.mobileView);
  const prevMobileViewRef = useRef(mobileView);
  const pendingSwipeMotionRef = useRef<{
    fromPx: number;
    velocityPxPerSec: number;
  } | null>(null);

  useIsomorphicLayoutEffect(() => {
    const prevView = prevMobileViewRef.current;
    prevMobileViewRef.current = mobileView;
    if (prevView === mobileView || typeof window === "undefined") return;

    const chatStage = chatStageRef.current;
    if (!chatStage || !isMobileViewport()) return;

    const sidebar =
      chatStage.parentElement?.querySelector<HTMLElement>(".sidebar-left") ?? null;
    const width = Math.max(160, chatStage.offsetWidth || window.innerWidth || 390);
    const stageSpan = width + 24;
    const sidebarShift = width * 0.28;

    if (mobileView === "chat") {
      pendingSwipeMotionRef.current = null;
      const liveTranslate = readCurrentTranslate(chatStage, "x");
      const fromPx = liveTranslate > 1 ? Math.min(stageSpan, liveTranslate) : stageSpan;
      cancelElAnimations(chatStage);
      cancelElAnimations(sidebar);
      chatStage.style.willChange = "transform";
      chatStage.style.transition = "none";
      chatStage.style.transform = "";

      const handle = animateSpringTransform(chatStage, {
        axis: "x",
        fromPx,
        toPx: 0,
        config: PAGE_SPRING,
        onFinish: () => clearStageMotionStyles(chatStage, sidebar),
      });

      if (sidebar && handle.durationMs > 0) {
        const progress = Math.max(0, Math.min(1, 1 - fromPx / stageSpan));
        sidebar.style.willChange = "transform, opacity";
        sidebar.style.transition = "none";
        sidebar.style.transform = "";
        sidebar.style.opacity = "";
        animateSpringParallel(sidebar, {
          axis: "x",
          fromPx: -sidebarShift * progress,
          toPx: -sidebarShift,
          fromOpacity: 1 - 0.28 * progress,
          toOpacity: 0.72,
          durationMs: handle.durationMs,
          normalizedProgress: handle.normalizedProgress,
          onFinish: () => clearStageMotionStyles(null, sidebar),
        });
      } else {
        clearStageMotionStyles(chatStage, sidebar);
      }
      return;
    }

    // Returning from chat -> list
    const seed = pendingSwipeMotionRef.current;
    pendingSwipeMotionRef.current = null;
    const liveTranslate = readCurrentTranslate(chatStage, "x");
    const fromPx = seed ? seed.fromPx : Math.max(0, Math.min(stageSpan, liveTranslate));
    const velocityPxPerSec = seed ? seed.velocityPxPerSec : 0;

    cancelElAnimations(chatStage);
    cancelElAnimations(sidebar);
    chatStage.style.willChange = "transform";
    chatStage.style.transition = "none";
    chatStage.style.transform = "";

    const handle = animateSpringTransform(chatStage, {
      axis: "x",
      fromPx,
      toPx: stageSpan,
      velocityPxPerSec,
      config: PAGE_SPRING,
      onFinish: () => clearStageMotionStyles(chatStage, sidebar),
    });

    if (sidebar && handle.durationMs > 0) {
      const progress = Math.max(0, Math.min(1, fromPx / width));
      sidebar.style.willChange = "transform, opacity";
      sidebar.style.transition = "none";
      sidebar.style.transform = "";
      sidebar.style.opacity = "";
      animateSpringParallel(sidebar, {
        axis: "x",
        fromPx: -sidebarShift * (1 - progress),
        toPx: 0,
        fromOpacity: 0.72 + 0.28 * progress,
        toOpacity: 1,
        durationMs: handle.durationMs,
        normalizedProgress: handle.normalizedProgress,
        onFinish: () => clearStageMotionStyles(null, sidebar),
      });
    } else {
      clearStageMotionStyles(chatStage, sidebar);
    }
  }, [mobileView, chatStageRef]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const disposeKeyboardViewportSync = initKeyboardViewportSync({
      onKeyboardOpen: () => {
        scrollChatStreamToBottom({ guardMs: 320 });
      },
    });

    const chatStage = chatStageRef.current;
    const velocityTracker = new TouchVelocityTracker();
    let startX = 0;
    let startY = 0;
    let baseOffset = 0;
    let currentDx = 0;
    let width = 390;
    let tracking = false;
    let locked = false;

    const getSidebarEl = () =>
      chatStage?.parentElement?.querySelector<HTMLElement>(".sidebar-left") ?? null;

    const handleTouchStart = (e: TouchEvent) => {
      if (!isMobileViewport() || getState().mobileView !== "chat") return;
      const touch = e.touches?.[0];
      if (!touch || touch.clientX > 36) return;
      const targetEl = e.target as HTMLElement | null;
      if (
        targetEl?.closest?.(
          "#bot-exchange-sheet, #trace-drawer-sheet, pre, code, table, .msg-code-pre, .msg-table-scroll"
        )
      ) {
        return;
      }
      const liveOffset = readCurrentTranslate(chatStage, "x");
      const interrupted = liveOffset > 0.5 && chatStage != null;
      if (interrupted && chatStage) {
        cancelElAnimations(chatStage);
        cancelElAnimations(getSidebarEl());
        chatStage.style.transition = "none";
        chatStage.style.transform = `translate3d(${liveOffset.toFixed(2)}px, 0, 0)`;
      }
      width = Math.max(160, chatStage?.offsetWidth || window.innerWidth || 390);
      startX = touch.clientX;
      startY = touch.clientY;
      baseOffset = interrupted ? liveOffset : 0;
      currentDx = baseOffset;
      tracking = true;
      locked = interrupted;
      velocityTracker.reset(touch.clientX);
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (!tracking || !chatStage) return;
      const touch = e.touches?.[0];
      if (!touch) return;
      const dxRaw = touch.clientX - startX;
      const dyAbs = Math.abs(touch.clientY - startY);
      if (!locked) {
        if (dyAbs > 14 && dyAbs >= Math.abs(dxRaw)) {
          tracking = false;
          return;
        }
        if (dxRaw > 8 && dxRaw > dyAbs * 1.15) {
          locked = true;
        } else {
          return;
        }
      }
      const dx = Math.max(0, baseOffset + dxRaw);
      currentDx = dx;
      velocityTracker.addSample(touch.clientX);

      const progress = Math.max(0, Math.min(1, dx / width));
      chatStage.style.willChange = "transform";
      chatStage.style.transition = "none";
      chatStage.style.transform = `translate3d(${dx.toFixed(2)}px, 0, 0)`;

      const sidebar = getSidebarEl();
      if (sidebar) {
        const shift = -width * 0.28 * (1 - progress);
        sidebar.style.willChange = "transform, opacity";
        sidebar.style.transition = "none";
        sidebar.style.transform = `translate3d(${shift.toFixed(2)}px, 0, 0)`;
        sidebar.style.opacity = String((0.72 + 0.28 * progress).toFixed(3));
      }
    };

    const finishSwipe = (cancelled = false) => {
      if (!tracking) return;
      tracking = false;
      const wasLocked = locked;
      locked = false;
      if (!wasLocked || !chatStage) return;

      const sidebar = getSidebarEl();
      const v0 = cancelled ? 0 : velocityTracker.getVelocity();
      const dismissed =
        !cancelled && currentDx > 0 && shouldDismissBySpring(currentDx, v0, width);

      if (dismissed) {
        pendingSwipeMotionRef.current = {
          fromPx: currentDx,
          velocityPxPerSec: v0,
        };
        chatStage.style.transition = "none";
        chatStage.style.transform = `translate3d(${currentDx.toFixed(2)}px, 0, 0)`;
        setState({ mobileView: "list" });
        return;
      }

      chatStage.style.transition = "none";
      chatStage.style.transform = "";
      const handle = animateSpringTransform(chatStage, {
        axis: "x",
        fromPx: currentDx,
        toPx: 0,
        velocityPxPerSec: v0,
        config: PAGE_SPRING,
        onFinish: () => clearStageMotionStyles(chatStage, sidebar),
      });

      if (sidebar && handle.durationMs > 0) {
        const progress = Math.max(0, Math.min(1, currentDx / width));
        const shift = width * 0.28;
        sidebar.style.transition = "none";
        sidebar.style.transform = "";
        sidebar.style.opacity = "";
        animateSpringParallel(sidebar, {
          axis: "x",
          fromPx: -shift * (1 - progress),
          toPx: -shift,
          fromOpacity: 0.72 + 0.28 * progress,
          toOpacity: 0.72,
          durationMs: handle.durationMs,
          normalizedProgress: handle.normalizedProgress,
          onFinish: () => clearStageMotionStyles(null, sidebar),
        });
      } else {
        clearStageMotionStyles(chatStage, sidebar);
      }
    };

    const handleTouchEnd = () => finishSwipe(false);
    const handleTouchCancel = () => finishSwipe(true);

    chatStage?.addEventListener("touchstart", handleTouchStart, { passive: true });
    chatStage?.addEventListener("touchmove", handleTouchMove, { passive: true });
    chatStage?.addEventListener("touchend", handleTouchEnd, { passive: true });
    chatStage?.addEventListener("touchcancel", handleTouchCancel, { passive: true });

    const unsubBack = onHardwareBackButton(() => {
      if (dismissOpenAppSelect()) return;
      const s = getState();

      // While the blocking Account Disconnected Gate is active, never dismiss back into
      // the disconnected workspace; if inline LAN pairing is open, close pairing first,
      // otherwise minimize the app cleanly.
      if (shouldShowAccountDisconnectedGate(s)) {
        if (s.confirmDialog.open) {
          resolveConfirmDialog(false);
          return;
        }
        if (s.mobilePairModalOpen) {
          setState({ mobilePairModalOpen: false });
          return;
        }
        void minimizeOrExitMobileApp();
        return;
      }

      if (s.confirmDialog.open) {
        resolveConfirmDialog(false);
        return;
      }
      if (s.htmlPreviewModal.open) {
        setState((prev) => ({
          htmlPreviewModal: { ...prev.htmlPreviewModal, open: false },
        }));
        return;
      }
      if (s.shortcutsDialogOpen) {
        setState({ shortcutsDialogOpen: false });
        return;
      }
      const personaDialog = document.querySelector<HTMLDialogElement>(".persona-dialog[open]");
      if (personaDialog) {
        if (personaDialog.dispatchEvent(new Event("cancel", { cancelable: true }))) {
          personaDialog.close();
        }
        return;
      }
      if (s.mobilePairModalOpen) {
        setState({ mobilePairModalOpen: false });
        return;
      }
      if (s.lanOfflineModalShown) {
        dismissLanOfflineModal();
        return;
      }
      if (s.cloudAccountModal.open) {
        setState((prev) => ({
          cloudAccountModal: { ...prev.cloudAccountModal, open: false },
        }));
        return;
      }
      if (s.botMemoryModal.open) {
        setState((prev) => ({
          botMemoryModal: { ...prev.botMemoryModal, open: false },
        }));
        return;
      }
      if (s.scheduleModalOpen) {
        setState({ scheduleModalOpen: false, editingScheduleId: null });
        return;
      }
      if (s.imageLightbox.open) {
        setState({ imageLightbox: { open: false, url: "", alt: "" } });
        return;
      }
      if (s.desktopPairingModal.open) {
        setState((prev) => ({
          desktopPairingModal: { ...prev.desktopPairingModal, open: false },
        }));
        return;
      }
      if (s.openPopover !== null) {
        closeAllPopovers();
        return;
      }
      if (s.searchModalOpen) {
        setState({ searchModalOpen: false });
        return;
      }
      if (s.traceDrawerOpen) {
        setState({ traceDrawerOpen: false });
        return;
      }
      if (s.botExchangeSheet.open) {
        setState((prev) => ({
          botExchangeSheet: { ...prev.botExchangeSheet, open: false },
        }));
        return;
      }
      if (s.newChatBarOpen) {
        closeNewChatBar();
        return;
      }
      if (s.appsModalOpen) {
        if (s.skillsView === "detail") {
          openAppsModal(s.detailFrom === "manage" ? "manage" : "store");
          return;
        }
        if (s.skillsView === "manage") {
          openAppsModal("store");
          return;
        }
        closeAppsModal();
        return;
      }
      if (s.settingsModal.open) {
        closeSettingsModal();
        return;
      }
      if (s.screenOverlayOpen) {
        closeBotScreenOverlay();
        return;
      }
      if (s.mobileSheets.nodeOpen) {
        setState((prev) => ({
          mobileSheets: { ...prev.mobileSheets, nodeOpen: false },
        }));
        return;
      }
      if (s.mobileSheets.botEditorOpen) {
        setState((prev) => ({
          mobileSheets: { ...prev.mobileSheets, botEditorOpen: false },
        }));
        return;
      }
      if (s.mobileSheets.settingsOpen) {
        setState((prev) => ({
          mobileSheets: { ...prev.mobileSheets, settingsOpen: false },
        }));
        return;
      }
      if (s.mobileSheets.inspectorOpen) {
        setState((prev) => ({
          mobileSheets: { ...prev.mobileSheets, inspectorOpen: false },
        }));
        return;
      }
      if (s.mobileView === "chat") {
        setState({ mobileView: "list" });
        return;
      }
      void minimizeOrExitMobileApp();
    });

    return () => {
      disposeKeyboardViewportSync?.();
      chatStage?.removeEventListener("touchstart", handleTouchStart);
      chatStage?.removeEventListener("touchmove", handleTouchMove);
      chatStage?.removeEventListener("touchend", handleTouchEnd);
      chatStage?.removeEventListener("touchcancel", handleTouchCancel);
      if (typeof unsubBack === "function") unsubBack();
    };
  }, [chatStageRef]);
}
