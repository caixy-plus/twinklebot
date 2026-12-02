interface NativeActivityEvent {
  type?: unknown;
  text?: unknown;
  interim?: unknown;
  seq?: unknown;
  at?: unknown;
  callId?: unknown;
}

const PENDING_ACTION_TYPES = new Set([
  "approval_request",
  "confirmation_required",
  "choice_request",
  "draft_request",
  "credential_request",
]);

export function getNativeNotificationActivity(event: NativeActivityEvent): {
  kind: "reply" | "action";
  eventKey: string;
} | null {
  let kind: "reply" | "action";
  if (event.type === "answer" && !event.interim &&
      typeof event.text === "string" && event.text.trim()) {
    kind = "reply";
  } else if (typeof event.type === "string" && PENDING_ACTION_TYPES.has(event.type)) {
    kind = "action";
  } else {
    return null;
  }

  if (typeof event.seq === "number" && Number.isSafeInteger(event.seq) && event.seq > 0) {
    return {
      kind,
      eventKey: JSON.stringify([kind, event.seq, typeof event.at === "string" ? event.at : null]),
    };
  }
  if (kind === "action" && typeof event.callId === "string" && event.callId.trim()) {
    return { kind, eventKey: JSON.stringify([kind, event.type, event.callId]) };
  }
  return null;
}

interface NativeNotificationWorkspace {
  accountIds: readonly string[];
  activeAccountId: string;
  sessionIds: readonly string[];
}

export function parseNativeNotificationTarget(route: string): {
  accountId: string;
  sessionId: string;
} | null {
  if (typeof route !== "string" || route.length > 512) return null;
  try {
    const pair: unknown = JSON.parse(route);
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [accountId, sessionId] = pair;
    if (typeof accountId !== "string" || !accountId.trim() ||
        typeof sessionId !== "string" || !sessionId.trim()) return null;
    return { accountId, sessionId };
  } catch {
    return null;
  }
}

export function createNativeNotificationNavigator(
  readWorkspace: () => NativeNotificationWorkspace,
  switchToAccount: (accountId: string) => Promise<void>,
  openSession: (sessionId: string) => void,
): (route: string) => Promise<void> {
  let latestTap = 0;
  let pending = Promise.resolve();

  return async (route) => {
    const target = parseNativeNotificationTarget(route);
    if (!target || !readWorkspace().accountIds.includes(target.accountId)) return;
    const tap = ++latestTap;

    // While a switch is in progress, a later tap supersedes its chat selection.
    pending = pending.then(async () => {
      const before = readWorkspace();
      if (tap !== latestTap || !before.accountIds.includes(target.accountId)) return;
      if (before.activeAccountId !== target.accountId) await switchToAccount(target.accountId);

      const after = readWorkspace();
      if (tap === latestTap && after.activeAccountId === target.accountId &&
          after.accountIds.includes(target.accountId) && after.sessionIds.includes(target.sessionId)) {
        openSession(target.sessionId);
      }
    }).catch(() => {
      // The normal account UI handles disconnections and failed switches.
    });
    await pending;
  };
}
