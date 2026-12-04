import { useEffect, useState, type FormEvent } from "react";
import { apiJson } from "../../services/api-client.js";
import { useI18n } from "../../services/i18n.js";
import { getMobileAutomationActivityBridge } from "../../services/mobile-automation-activity.js";
import { SettingsRow } from "./SettingsRow.js";

type Device = {
  id: string;
  model: string;
  transport: "usb" | "wireless" | "emulator";
  state: string;
};

function localMobileRequest(path: "devices" | "pair", body?: Record<string, unknown>) {
  return apiJson(`/api/mobile-automation/${path}`, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    localOnly: true,
    cache: "no-store",
    timeoutMs: 90_000,
  });
}

export function MobileAutomationConnection() {
  const { t } = useI18n();
  const [devices, setDevices] = useState<Device[]>([]);
  const [usbId, setUsbId] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [manual, setManual] = useState(false);
  const [feedback, setFeedback] = useState("");
  const usbDevices = devices.filter((device) => device.transport === "usb" && device.state === "device");
  const selectedUsb = usbDevices.find((device) => device.id === usbId)?.id ||
    (usbDevices.length === 1 ? usbDevices[0].id : undefined);

  const safeError = (error: unknown) => {
    const code = error instanceof Error ? error.message : "";
    if (code === "adb-unavailable") return t("mobileAutomation.adbMissing");
    if (code === "manual-pairing-required") return t("mobileAutomation.manualNeeded");
    if (code === "wireless-unverified") return t("mobileAutomation.unverified");
    return t("mobileAutomation.connectionError");
  };

  const refresh = async () => {
    setOpen(true);
    setBusy(true);
    setFeedback("");
    try {
      const result = await localMobileRequest("devices");
      const next: Device[] = result.devices;
      setDevices(next);
      if (!next.length) setFeedback(t("mobileAutomation.noDevices"));
    } catch (error) {
      setFeedback(safeError(error));
    } finally {
      setBusy(false);
    }
  };

  const pair = async (event?: FormEvent<HTMLFormElement>) => {
    const form = event?.currentTarget;
    event?.preventDefault();
    const values = form ? new FormData(form) : null;
    const body = values ? {
      usbId: selectedUsb,
      pairingAddress: String(values.get("pairingAddress") || "").trim(),
      code: String(values.get("code") || "").trim(),
      connectAddress: String(values.get("connectAddress") || "").trim() || undefined,
    } : { usbId: selectedUsb };
    form?.reset();
    setBusy(true);
    setFeedback(t("mobileAutomation.pairing"));
    try {
      const result = await localMobileRequest("pair", body);
      setDevices((previous) => [...previous.filter((device) => device.id !== result.device.id), result.device]);
      setManual(false);
      setFeedback(t(result.canUnplug ? "mobileAutomation.canUnplug" : "mobileAutomation.wirelessReady"));
    } catch (error) {
      setManual(true);
      setFeedback(safeError(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mcp-status-card" aria-labelledby="mobile-automation-connection-title">
      <div className="mcp-status-head">
        <span className="mcp-status-title" id="mobile-automation-connection-title">
          {t("mobileAutomation.connectTitle")}
        </span>
        <button type="button" className="mail-acct-btn" disabled={busy} onClick={() => void refresh()}>
          {t(open ? "mobileAutomation.refresh" : "mobileAutomation.connectTitle")}
        </button>
      </div>
      {open && (
        <>
          {devices.map((device) => (
            <SettingsRow
              key={device.id}
              title={device.model || t("mobileAutomation.androidDevice")}
              description={t(device.state !== "device" ? "mobileAutomation.notAuthorized" :
                device.transport === "wireless" ? "mobileAutomation.wifi" :
                device.transport === "emulator" ? "mobileAutomation.emulator" : "mobileAutomation.usb")}
            >
              {device.transport === "usb" && device.state === "device" && usbDevices.length > 1 && (
                <input
                  type="radio"
                  name="mobile-automation-device"
                  aria-label={device.model}
                  checked={selectedUsb === device.id}
                  onChange={() => setUsbId(device.id)}
                />
              )}
            </SettingsRow>
          ))}
          <div className="mail-form-actions">
            {selectedUsb && (
              <button type="button" className="settings-blue-pill" disabled={busy} onClick={() => void pair()}>
                {t("mobileAutomation.pairViaUsb")}
              </button>
            )}
            <button type="button" className="mail-acct-btn" disabled={busy} onClick={() => setManual((show) => !show)}>
              {t("mobileAutomation.manualPair")}
            </button>
          </div>
          {manual && (
            <form className="custom-skill-fields" onSubmit={(event) => void pair(event)}>
              <p className="mail-field-hint">{t("mobileAutomation.manualHint")}</p>
              <label className="field-group">
                <span>{t("mobileAutomation.pairingAddress")}</span>
                <input name="pairingAddress" required maxLength={64} autoComplete="off" spellCheck={false} />
              </label>
              <label className="field-group">
                <span>{t("mobileAutomation.code")}</span>
                <input name="code" type="password" required pattern="[0-9]{6}" maxLength={6}
                  inputMode="numeric" autoComplete="off" />
              </label>
              <label className="field-group">
                <span>{t("mobileAutomation.connectAddress")}</span>
                <input name="connectAddress" maxLength={64} autoComplete="off" spellCheck={false} />
              </label>
              <div className="mail-form-actions">
                <button type="submit" className="settings-blue-pill" disabled={busy}>
                  {t("mobileAutomation.pair")}
                </button>
              </div>
            </form>
          )}
          <div className="mcp-status-detail" role="status">{feedback}</div>
        </>
      )}
    </section>
  );
}

export function MobileAutomationActivitySettings() {
  const { t } = useI18n();
  const native = getMobileAutomationActivityBridge();
  const [showLegacySwitch, setShowLegacySwitch] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");

  useEffect(() => {
    let current = true;
    void native?.getCapabilities().then((state) => {
      if (current) {
        setEnabled(state.enabled);
        setShowLegacySwitch(!state.automatic);
      }
    }).catch(() => {});
    return () => { current = false; };
  }, [native]);
  if (!native || !showLegacySwitch) return null;

  return (
    <SettingsRow title={t("mobileAutomation.activityTitle")} description={feedback || t("mobileAutomation.activityHint")}>
      <label className="ios-switch" aria-label={t("mobileAutomation.activityTitle")}>
        <input type="checkbox" checked={enabled} disabled={busy} onChange={async (event) => {
          const next = event.target.checked;
          setBusy(true);
          setFeedback("");
          try {
            const result = await native.setEnabled({ enabled: next });
            setEnabled(result.enabled);
            if (next && !result.enabled) setFeedback(t("mobileAutomation.activityUnavailable"));
          } catch {
            setFeedback(t("mobileAutomation.activityUnavailable"));
          } finally {
            setBusy(false);
          }
        }} />
        <span className="ios-switch-track" />
      </label>
    </SettingsRow>
  );
}
