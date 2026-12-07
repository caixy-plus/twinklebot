import { useEffect, useRef, useState } from "react";
import {
  applyLanguagePreference,
  refreshSettingsFromServer,
  showToast,
} from "../../services/actions.js";
import { apiJson } from "../../services/api-client.js";
import { useI18n } from "../../services/i18n.js";
import { hasConnectedNodeCapability } from "../../services/ota-updater.js";
import { getProviderPresetUi } from "../../state/constants.js";
import { parseModelsCsv } from "../../state/helpers.js";
import { useStore } from "../../state/store.js";
import { StatusText } from "../common/Icon.js";
import { AppSelect } from "../common/AppSelect.js";
import { DialogHeader, dismissOnBackdrop } from "../common/DialogControls.js";

const ONBOARDING_PROVIDER_KEYS = [
  "gemini",
  "openai",
  "deepseek",
  "minimax",
  "openai-compatible",
] as const;

export function OnboardingOverlay() {
  const required = useStore((s) => Boolean(s.settings?.onboardingRequired));
  const accountEpoch = useStore((s) => s.accountEpoch);
  const gcpVertexActive = useStore((s) => Boolean(s.settings?.gcpVertexActive));
  const blockedVertexReason = useStore((s) => String(s.settings?.blockedVertexReason || ""));
  const diagnostics = useStore((s) => s.diagnostics);
  const supportsOpenAiChatGptOAuth = hasConnectedNodeCapability("openai-chatgpt-oauth-v1", {
    diagnostics,
  });
  const { language: currentLanguage, locale, t } = useI18n();

  const [type, setType] = useState("gemini");
  const [openAiAuthMode, setOpenAiAuthMode] = useState<"api-key" | "chatgpt-oauth">("api-key");
  const [oauthConnected, setOauthConnected] = useState(false);
  const [oauthEmail, setOauthEmail] = useState("");
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthWaiting, setOauthWaiting] = useState(false);
  const [oauthAuthorizeUrl, setOauthAuthorizeUrl] = useState("");
  const [name, setName] = useState("Google Gemini");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [modelsInput, setModelsInput] = useState(
    "gemini-4-hydrogen, gemini-4-argon, gemini-4-carbon"
  );
  const [fastModel, setFastModel] = useState("gemini-4-hydrogen");
  const [mediumModel, setMediumModel] = useState("gemini-4-argon");
  const [advancedModel, setAdvancedModel] = useState("gemini-4-carbon");
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [dismissedEpoch, setDismissedEpoch] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; kind: "info" | "ok" | "error" }>({
    text: "",
    kind: "info",
  });
  const oauthPollRef = useRef<number | null>(null);
  const oauthAttemptRef = useRef(0);

  const stopOAuthPolling = () => {
    oauthAttemptRef.current += 1;
    if (oauthPollRef.current !== null) {
      window.clearInterval(oauthPollRef.current);
      oauthPollRef.current = null;
    }
    setOauthBusy(false);
    setOauthWaiting(false);
    setOauthAuthorizeUrl("");
  };

  const dismissOnboarding = () => {
    if (submitting) return;
    stopOAuthPolling();
    setApiKey("");
    setDismissedEpoch(accountEpoch);
  };

  useEffect(() => {
    if (!required) setDismissedEpoch(null);
  }, [required]);

  useEffect(() => {
    return () => {
      oauthAttemptRef.current += 1;
      if (oauthPollRef.current !== null) {
        window.clearInterval(oauthPollRef.current);
        oauthPollRef.current = null;
      }
    };
  }, []);

  const parsedModels = parseModelsCsv(modelsInput);

  useEffect(() => {
    if (parsedModels.length === 0) {
      setFastModel("");
      setMediumModel("");
      setAdvancedModel("");
      return;
    }
    setFastModel((prev) => (parsedModels.includes(prev) ? prev : parsedModels[0]));
    setMediumModel((prev) =>
      parsedModels.includes(prev)
        ? prev
        : parsedModels[Math.min(1, parsedModels.length - 1)]
    );
    setAdvancedModel((prev) =>
      parsedModels.includes(prev) ? prev : parsedModels[parsedModels.length - 1]
    );
  }, [modelsInput]);

  const isOpenAiOAuthMode =
    type === "openai" && openAiAuthMode === "chatgpt-oauth" && supportsOpenAiChatGptOAuth;
  const onboardingOAuthPid = "openai-chatgpt";

  const handleTypeChange = (nextType: string) => {
    const preset = getProviderPresetUi(nextType, locale);
    setType(nextType);
    if (nextType !== "openai") {
      setOpenAiAuthMode("api-key");
      stopOAuthPolling();
    }
    setName(preset.name);
    setBaseUrl(preset.baseUrl);
    setModelsInput(preset.models);
    setFeedback({ text: "", kind: "info" });
  };

  const handleOAuthLogin = async () => {
    stopOAuthPolling();
    const attempt = oauthAttemptRef.current;
    setOauthBusy(true);
    setFeedback({ text: "", kind: "info" });
    try {
      const started = await apiJson("/api/providers/openai-oauth/start", {
        method: "POST",
        body: JSON.stringify({
          providerId: onboardingOAuthPid,
          name: name.trim() || undefined,
        }),
      });
      if (attempt !== oauthAttemptRef.current) return;
      const authUrl = String(started.authorizeUrl || "");
      setOauthAuthorizeUrl(authUrl);
      if (authUrl) {
        window.open(authUrl, "_blank", "noopener");
      }
      setOauthWaiting(true);
      const startedAt = Date.now();
      const pollState = String(started.state || "");
      oauthPollRef.current = window.setInterval(async () => {
        if (Date.now() - startedAt > 180_000) {
          stopOAuthPolling();
          return;
        }
        try {
          const st = await apiJson(
            `/api/providers/openai-oauth/status?providerId=${encodeURIComponent(onboardingOAuthPid)}&state=${encodeURIComponent(pollState)}`
          );
          if (attempt !== oauthAttemptRef.current) return;
          if (st?.flow?.status === "connected" || (st?.oauth?.connected && !st?.flow)) {
            stopOAuthPolling();
            setOauthConnected(true);
            setOauthEmail(String(st?.oauth?.email || ""));
            if (Array.isArray(st?.flow?.models) && st.flow.models.length > 0) {
              setModelsInput(st.flow.models.join(", "));
            }
            setFeedback({
              text: st?.oauth?.email
                ? t("onboarding.openaiOAuthConnected", { email: st.oauth.email })
                : t("onboarding.openaiOAuthConnectedAnon"),
              kind: "ok",
            });
          } else if (st?.flow?.status === "error") {
            stopOAuthPolling();
            setFeedback({
              text: t("settings.provOAuthFailedToast", { error: st.flow.error || "OAuth failed" }),
              kind: "error",
            });
          }
        } catch {
          // ignore transient poll errors
        }
      }, 1500);
    } catch (err: any) {
      if (attempt === oauthAttemptRef.current) {
        setFeedback({ text: `❌ ${err.message}`, kind: "error" });
      }
    } finally {
      if (attempt === oauthAttemptRef.current) setOauthBusy(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setFeedback({ text: t("onboarding.testingMsg"), kind: "info" });
    try {
      const res = await apiJson("/api/providers/test", {
        method: "POST",
        body: JSON.stringify({
          id: isOpenAiOAuthMode ? onboardingOAuthPid : undefined,
          type,
          ...(type === "openai" ? { authMode: openAiAuthMode } : {}),
          apiKey: isOpenAiOAuthMode ? "" : apiKey.trim(),
          baseUrl: baseUrl.trim(),
          models: parsedModels,
          model: parsedModels[0],
        }),
      });
      if (res.ok) {
        setFeedback({
          text: t("onboarding.testOk", { model: res.model, latency: res.latencyMs }),
          kind: "ok",
        });
      } else {
        setFeedback({
          text: t("onboarding.testFail", {
            error: res.error || t("onboarding.testErrorDefault"),
          }),
          kind: "error",
        });
      }
    } catch (err: any) {
      setFeedback({ text: `❌ ${err.message}`, kind: "error" });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async () => {
    if (isOpenAiOAuthMode && !oauthConnected) {
      setFeedback({ text: t("onboarding.openaiOAuthMissingNotice"), kind: "error" });
      return;
    }
    const pid = isOpenAiOAuthMode ? onboardingOAuthPid : `${type}-primary`;
    const resolvedName = name.trim() || getProviderPresetUi(type, locale).name || type;
    setSubmitting(true);
    try {
      await apiJson("/api/onboarding/complete", {
        method: "POST",
        body: JSON.stringify({
          provider: {
            id: pid,
            type,
            ...(type === "openai" ? { authMode: openAiAuthMode } : {}),
            name: resolvedName,
            apiKey: isOpenAiOAuthMode ? "" : apiKey.trim(),
            baseUrl: baseUrl.trim(),
            models: parsedModels,
          },
          tiers: {
            fast: { providerId: pid, model: fastModel || parsedModels[0] || "" },
            medium: { providerId: pid, model: mediumModel || parsedModels[0] || "" },
            advanced: { providerId: pid, model: advancedModel || parsedModels[0] || "" },
          },
        }),
      });
      stopOAuthPolling();
      await refreshSettingsFromServer({ force: true });
      showToast(t("onboarding.completedToast"));
    } catch (err: any) {
      setFeedback({ text: `❌ ${err.message}`, kind: "error" });
    } finally {
      setSubmitting(false);
    }
  };

  const activePreset = getProviderPresetUi(type, locale);

  return (
    <div
      id="onboarding-overlay"
      className="onboarding-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t("onboarding.dialogAria")}
      hidden={!required || dismissedEpoch === accountEpoch}
      onClick={dismissOnBackdrop(dismissOnboarding)}
    >
      <div className="onboarding-card">
        <div className="onboarding-header">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              width: "100%",
            }}
          >
            <DialogHeader closeId="onboarding-close-btn" disabled={submitting} onDismiss={dismissOnboarding}>
              <div className="onboarding-badge">TwinkleBot</div>
            </DialogHeader>
            <AppSelect
              id="onboarding-language-select"
              className="settings-select"
              aria-label={t("lang.label")}
              value={currentLanguage}
              onChange={(e) => applyLanguagePreference(e.target.value, true)}
              style={{ width: "auto", minWidth: "110px" }}
            >
              <option value="system">{t("lang.system")}</option>
              <option value="zh-CN">{t("lang.zhCN")}</option>
              <option value="en">{t("lang.en")}</option>
            </AppSelect>
          </div>
          <h1 className="onboarding-title">{t("onboarding.welcomeTitle")}</h1>
          <p className="onboarding-sub">{t("onboarding.welcomeSub")}</p>
        </div>

        <div className="onboarding-field">
          <span>{t("onboarding.providerType")}</span>
          <div className="provider-preset-pills" role="radiogroup" aria-label={t("onboarding.providerGroupAria")}>
            {ONBOARDING_PROVIDER_KEYS.map((pKey) => {
              const pr = getProviderPresetUi(pKey, locale);
              const active = type === pKey;
              return (
                <button
                  key={pKey}
                  type="button"
                  role="radio"
                  aria-checked={active ? "true" : "false"}
                  className={`provider-preset-pill${active ? " is-active" : ""}`}
                  data-provider-preset={pKey}
                  onClick={() => handleTypeChange(pKey)}
                >
                  {pr.shortLabel || pr.name || pKey}
                </button>
              );
            })}
          </div>
          <select
            id="onboarding-provider-type"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            value={type}
            onChange={(e) => handleTypeChange(e.target.value)}
          >
            {ONBOARDING_PROVIDER_KEYS.map((pKey) => (
              <option key={pKey} value={pKey}>
                {getProviderPresetUi(pKey, locale).name || pKey}
              </option>
            ))}
          </select>
          <span className="provider-preset-hint">{activePreset.hint}</span>
        </div>

        {type === "gemini" && gcpVertexActive && (
          <div className="mail-feedback-box is-success">
            {t("onboarding.gcpVertexNotice")}
          </div>
        )}
        {type === "gemini" && !gcpVertexActive && blockedVertexReason && (
          <div className="mail-feedback-box is-error">{blockedVertexReason}</div>
        )}

        <div className="onboarding-grid">
          <label
            className="onboarding-field"
            style={isOpenAiOAuthMode ? { gridColumn: "1 / -1" } : undefined}
          >
            <span>{t("onboarding.providerName")}</span>
            <input
              id="onboarding-provider-name"
              type="text"
              className="inline-text-input"
              value={name}
              placeholder={t("onboarding.providerNamePlaceholder")}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          {!isOpenAiOAuthMode && (
            <label className="onboarding-field" id="onboarding-base-url-wrap">
              <span>
                {t("onboarding.baseUrl")} (
                {type === "openai-compatible" ? t("onboarding.required") : t("common.optional")})
              </span>
              <input
                id="onboarding-base-url"
                type="url"
                className="inline-text-input"
                placeholder="https://api.openai.com/v1"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </label>
          )}
        </div>

        {type === "openai" && supportsOpenAiChatGptOAuth && (
          <div className="onboarding-field">
            <span>{t("onboarding.openaiAuthMode")}</span>
            <div className="provider-preset-pills is-two-cols" role="radiogroup" aria-label={t("onboarding.openaiAuthMode")}>
              {(["api-key", "chatgpt-oauth"] as const).map((modeVal) => {
                const active = openAiAuthMode === modeVal;
                return (
                  <button
                    key={modeVal}
                    type="button"
                    role="radio"
                    aria-checked={active ? "true" : "false"}
                    className={`provider-preset-pill${active ? " is-active" : ""}`}
                    data-onboarding-openai-auth-mode={modeVal}
                    onClick={() => {
                      setOpenAiAuthMode(modeVal);
                      if (modeVal === "chatgpt-oauth") {
                        setName("OpenAI (ChatGPT)");
                        setBaseUrl("https://api.openai.com/v1");
                        setModelsInput("gpt-6-luna, gpt-6.1-terra, gpt-6.2-sol, gpt-6.2-astra");
                      } else {
                        stopOAuthPolling();
                        const preset = getProviderPresetUi("openai", locale);
                        setName(preset.name);
                        setModelsInput(preset.models);
                      }
                      setFeedback({ text: "", kind: "info" });
                    }}
                  >
                    {modeVal === "chatgpt-oauth"
                      ? t("onboarding.openaiAuthOAuth")
                      : t("onboarding.openaiAuthApiKey")}
                  </button>
                );
              })}
            </div>
            {isOpenAiOAuthMode && (
              <div
                id="onboarding-openai-oauth-panel"
                className={`oauth-auth-card${oauthConnected ? " is-connected" : ""}`}
              >
                <div className="oauth-auth-card-desc">
                  {oauthConnected
                    ? oauthEmail
                      ? t("onboarding.openaiOAuthConnected", { email: oauthEmail })
                      : t("onboarding.openaiOAuthConnectedAnon")
                    : t("onboarding.openaiOAuthHint")}
                </div>
                <div className="oauth-auth-card-actions">
                  <button
                    id="onboarding-openai-oauth-login-btn"
                    type="button"
                    className="settings-blue-pill"
                    disabled={oauthBusy}
                    onClick={handleOAuthLogin}
                  >
                    {oauthConnected
                      ? t("onboarding.openaiOAuthReauthBtn")
                      : t("onboarding.openaiOAuthLoginBtn")}
                  </button>
                </div>
                {oauthWaiting && (
                  <div id="onboarding-openai-oauth-waiting-bar" className="oauth-auth-waiting-bar">
                    <span>{t("onboarding.openaiOAuthWaiting")}</span>
                    <div className="oauth-auth-waiting-actions">
                      {oauthAuthorizeUrl && (
                        <button
                          id="onboarding-openai-oauth-reopen-btn"
                          type="button"
                          className="skill-pill-btn"
                          onClick={() => window.open(oauthAuthorizeUrl, "_blank", "noopener")}
                        >
                          {t("settings.provOAuthReopenBtn")}
                        </button>
                      )}
                      <button
                        id="onboarding-openai-oauth-cancel-wait-btn"
                        type="button"
                        className="skill-pill-btn"
                        onClick={() => {
                          stopOAuthPolling();
                          setFeedback({ text: "", kind: "info" });
                        }}
                      >
                        {t("settings.provOAuthCancelWaitBtn")}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {!isOpenAiOAuthMode && (
          <label className="onboarding-field">
            <span>
              {t("onboarding.apiKey")}
              {type === "gemini" && gcpVertexActive ? t("onboarding.apiKeyVertexOptional") : ""}
            </span>
            <input
              id="onboarding-api-key"
              type="password"
              className="inline-text-input"
              placeholder={t("onboarding.apiKeyPlaceholder")}
              autoComplete="off"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
        )}

        <div className="onboarding-field">
          <div className="mail-label-row">
            <span>{t("onboarding.modelsLabel")}</span>
            {!isOpenAiOAuthMode && (
              <button
                id="onboarding-refresh-models-btn"
                type="button"
                className="mail-secret-toggle"
                disabled={refreshingModels || testing || submitting}
                onClick={async () => {
                  setRefreshingModels(true);
                  try {
                    const res = await apiJson("/api/providers/models", {
                      method: "POST",
                      body: JSON.stringify({
                        type,
                        ...(type === "openai" ? { authMode: openAiAuthMode } : {}),
                        apiKey: apiKey.trim(),
                        baseUrl: baseUrl.trim(),
                        save: false,
                      }),
                    });
                    if (!res.ok || !Array.isArray(res.models) || res.models.length === 0) {
                      setFeedback({
                        text: t("settings.provModelsRefreshFailedToast", {
                          error: res.error || t("onboarding.testErrorDefault"),
                        }),
                        kind: "error",
                      });
                      return;
                    }
                    setModelsInput(res.models.join(", "));
                    setFeedback({
                      text: t("settings.provModelsRefreshedToast", { count: res.models.length }),
                      kind: "ok",
                    });
                  } catch (err: any) {
                    setFeedback({
                      text: t("settings.provModelsRefreshFailedToast", {
                        error: err?.message || t("onboarding.testErrorDefault"),
                      }),
                      kind: "error",
                    });
                  } finally {
                    setRefreshingModels(false);
                  }
                }}
              >
                {refreshingModels
                  ? t("settings.provRefreshingModels")
                  : t("settings.provRefreshModelsBtn")}
              </button>
            )}
          </div>
          <input
            id="onboarding-models-input"
            type="text"
            className="inline-text-input"
            value={modelsInput}
            onChange={(e) => setModelsInput(e.target.value)}
          />
        </div>

        <div className="onboarding-tiers-box">
          <div className="onboarding-tiers-title">{t("onboarding.tiersHeading")}</div>
          <div className="onboarding-tiers-grid">
            <label className="onboarding-field">
              <span>{t("onboarding.tierFast")}</span>
              <AppSelect
                id="onboarding-tier-fast"
                className="inline-text-input"
                aria-label={t("onboarding.tierFast")}
                value={fastModel}
                onChange={(e) => setFastModel(e.target.value)}
              >
                {parsedModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </AppSelect>
            </label>
            <label className="onboarding-field">
              <span>{t("onboarding.tierMedium")}</span>
              <AppSelect
                id="onboarding-tier-medium"
                className="inline-text-input"
                aria-label={t("onboarding.tierMedium")}
                value={mediumModel}
                onChange={(e) => setMediumModel(e.target.value)}
              >
                {parsedModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </AppSelect>
            </label>
            <label className="onboarding-field">
              <span>{t("onboarding.tierAdvanced")}</span>
              <AppSelect
                id="onboarding-tier-advanced"
                className="inline-text-input"
                aria-label={t("onboarding.tierAdvanced")}
                value={advancedModel}
                onChange={(e) => setAdvancedModel(e.target.value)}
              >
                {parsedModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </AppSelect>
            </label>
          </div>
        </div>

        <div
          id="onboarding-feedback"
          className={`mail-feedback-box${feedback.kind === "ok" ? " is-ok" : feedback.kind === "error" ? " is-error" : ""}`}
          role="status"
          aria-live="polite"
          hidden={!feedback.text}
        >
          <StatusText text={feedback.text} />
        </div>

        <div className="onboarding-actions">
          <button
            id="onboarding-test-btn"
            type="button"
            className="settings-pill-btn"
            disabled={testing || submitting || (isOpenAiOAuthMode && !oauthConnected)}
            onClick={handleTest}
          >
            {testing ? t("common.testing") : t("onboarding.testBtn")}
          </button>
          <button
            id="onboarding-submit-btn"
            type="button"
            className="settings-blue-pill"
            disabled={submitting || (isOpenAiOAuthMode && !oauthConnected)}
            onClick={handleSubmit}
          >
            {submitting ? t("onboarding.submitting") : t("onboarding.submitBtn")}
          </button>
        </div>
      </div>
    </div>
  );
}
