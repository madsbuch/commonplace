import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ModelPicker, modelSub } from "../components/ModelPicker";
import { InfoButton } from "../components/InfoButton";
import { BackToSettings } from "../components/SettingsRows";
import { getDetailsModel, saveDetailsModel } from "../lib/libraryDetails";
import {
  downloadLocalTtsModel,
  getLocalTtsConfig,
  getScriptModel,
  getSpeechModel,
  getVoice,
  removeLocalTtsModel,
  saveAudioSetting,
  saveLocalTtsConfig,
  SCRIPT_MODEL_KEY,
  SPEECH_MODEL_KEY,
  testLocalSpeech,
  useLocalTtsModel,
  VOICE_KEY,
  type LocalTtsConfig,
} from "../lib/audio";
import {
  DEFAULT_LOCAL_TTS_INSTRUCT,
  DEFAULT_SPEECH_MODEL,
  DEFAULT_VOICE,
  formatModelBytes,
  LOCAL_TTS_PRESETS,
  VOICES,
} from "../lib/audioModel";
import { bytesOf } from "../lib/library";
import { isAndroid } from "../lib/sync";
import {
  getApiKey,
  getAssistantModel,
  loadCachedModels,
  refreshModels,
  removeApiKey,
  saveApiKey,
  saveAssistantModel,
} from "../lib/aiSettings";
import { chat, errorMessage } from "../lib/openrouter";
import type { LocalSpeechTestResult, ORModel } from "../lib/schemas";
import { useTablesVersion } from "../lib/live";
import "./AiScreens.css";

type TestState = { status: "idle" } | { status: "testing" } | { status: "ok" } | { status: "error"; message: string };

/** "sk-or-v1-…3f9a": enough to recognise a key without showing it. */
function maskKey(key: string): string {
  return key.length <= 12 ? "…" : `${key.slice(0, 8)}…${key.slice(-4)}`;
}

function when(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "never" : d.toLocaleString();
}

// Spec: APP-8, AI-1, AI-2
/** Settings → AI and models: the OpenRouter key, and the models the assistant and the library use. */
export default function AiSettingsPage() {
  // The key and model are synced settings: another device may change them.
  const settingsVersion = useTablesVersion(["settings"]);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [keyInput, setKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [test, setTest] = useState<TestState>({ status: "idle" });

  const [model, setModel] = useState<string | null>(null);
  const [models, setModels] = useState<ORModel[]>([]);
  const [modelsAt, setModelsAt] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [detailsModel, setDetailsModel] = useState<string | null>(null);
  const [pickingDetails, setPickingDetails] = useState(false);
  const [voice, setVoice] = useState(DEFAULT_VOICE);
  const [speechModel, setSpeechModel] = useState(DEFAULT_SPEECH_MODEL);
  const [scriptModel, setScriptModel] = useState<string | null>(null);
  const [pickingScript, setPickingScript] = useState(false);
  const desktop = !isAndroid();
  const { status: localTtsStatus, problem: localTtsProblem } = useLocalTtsModel();
  const [localTts, setLocalTts] = useState<LocalTtsConfig>({ enabled: false, instruct: DEFAULT_LOCAL_TTS_INSTRUCT });
  const [localSaved, setLocalSaved] = useState(false);
  const [localRemoving, setLocalRemoving] = useState(false);
  const [localRemoveError, setLocalRemoveError] = useState<string | null>(null);
  const [localTest, setLocalTest] = useState<
    | { status: "idle" }
    | { status: "testing" }
    | { status: "ok"; result: LocalSpeechTestResult; audioUrl: string }
    | { status: "error"; message: string }
  >({ status: "idle" });
  const audioUrlRef = useRef<string | null>(null);
  useEffect(() => {
    return () => {
      if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
    };
  }, []);
  useEffect(() => {
    let live = true;
    void Promise.all([getVoice(), getSpeechModel(), getScriptModel(), desktop ? getLocalTtsConfig() : null]).then(([v, s, m, loc]) => {
      if (!live) return;
      setVoice(v);
      setSpeechModel(s);
      setScriptModel(m);
      if (loc) setLocalTts(loc);
    });
    return () => {
      live = false;
    };
  }, [settingsVersion, desktop]);
  const booted = useRef(false);

  useEffect(() => {
    let live = true;
    void Promise.all([getApiKey(), getAssistantModel(), getDetailsModel()]).then(([key, m, d]) => {
      if (!live) return;
      setSavedKey(key);
      setModel(m);
      setDetailsModel(d);
    });
    return () => {
      live = false;
    };
  }, [settingsVersion]);

  async function refresh() {
    setRefreshing(true);
    setRefreshError(null);
    try {
      const fresh = await refreshModels();
      setModels(fresh.models);
      setModelsAt(fresh.at);
    } catch (e) {
      setRefreshError(errorMessage(e));
    } finally {
      setRefreshing(false);
    }
  }

  // Spec: AI-2
  // The cached list shows at once; the live one replaces it when it arrives.
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void loadCachedModels().then((cached) => {
      setModels((current) => (current.length > 0 ? current : cached.models));
      setModelsAt((current) => current ?? cached.at);
    });
    void refresh();
  }, []);

  async function saveKey() {
    const key = keyInput.trim();
    if (!key) return;
    await saveApiKey(key);
    setSavedKey(key);
    setKeyInput("");
    setShowKey(false);
    setTest({ status: "idle" });
  }

  async function remove() {
    await removeApiKey();
    setSavedKey(null);
    setConfirmRemove(false);
    setTest({ status: "idle" });
  }

  async function testConnection() {
    if (!savedKey || !model) return;
    setTest({ status: "testing" });
    try {
      await chat(savedKey, model, [{ role: "user", content: "Reply with exactly: OK" }], { feature: "connection_test" });
      setTest({ status: "ok" });
    } catch (e) {
      setTest({ status: "error", message: errorMessage(e) });
    }
  }

  async function selectModel(id: string) {
    await saveAssistantModel(id);
    setModel(id);
    setPicking(false);
    setTest({ status: "idle" });
  }

  const current = models.find((m) => m.id === model);

  return (
    <div className="screen ai-screen">
      <BackToSettings />
      <h1>AI and models</h1>

      <section className="ai-section">
        <div className="with-info">
          <h2>OpenRouter</h2>
          {/* Spec: APP-9 */}
          <InfoButton title="OpenRouter">
            <p>
              The assistant and the library run on models of your choice through{" "}
              <a
                href="https://openrouter.ai/keys"
                onClick={(e) => {
                  e.preventDefault();
                  void openUrl("https://openrouter.ai/keys");
                }}
              >
                OpenRouter
              </a>
              , with your own API key.
            </p>
            <p>The key syncs to your other devices with the book. What you ask about is sent to OpenRouter and nowhere else.</p>
          </InfoButton>
        </div>

        {savedKey ? (
          <div className="ai-row">
            <span className="ai-key">{maskKey(savedKey)}</span>
            <button type="button" className="ai-button" onClick={() => void testConnection()} disabled={test.status === "testing"}>
              {test.status === "testing" ? "Testing…" : "Test"}
            </button>
            {confirmRemove ? (
              <>
                <button type="button" className="ai-button danger" onClick={() => void remove()}>
                  Remove from all devices
                </button>
                <button type="button" className="ai-button ghost" onClick={() => setConfirmRemove(false)}>
                  Keep
                </button>
              </>
            ) : (
              <button type="button" className="ai-button ghost" onClick={() => setConfirmRemove(true)}>
                Remove
              </button>
            )}
          </div>
        ) : (
          <p className="muted">No key yet.</p>
        )}
        {test.status === "ok" && <p className="ai-ok">The key works with {model}.</p>}
        {test.status === "error" && <p className="ai-error">{test.message}</p>}

        <form
          className="ai-row"
          onSubmit={(e) => {
            e.preventDefault();
            void saveKey();
          }}
        >
          <input
            className="ai-input"
            type={showKey ? "text" : "password"}
            autoComplete="off"
            spellCheck={false}
            placeholder={savedKey ? "Replace with a new key" : "sk-or-…"}
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
          />
          <button type="button" className="ai-button ghost" onClick={() => setShowKey((s) => !s)}>
            {showKey ? "Hide" : "Show"}
          </button>
          <button type="submit" className="ai-button" disabled={!keyInput.trim()}>
            Save
          </button>
        </form>
      </section>

      <section className="ai-section">
        <h2>Assistant model</h2>
        <div className="ai-row">
          <div className="model-current">
            <div className="model-name">{current?.name ?? model ?? "…"}</div>
            <div className="model-sub">{current ? modelSub(current) : model}</div>
          </div>
          <button type="button" className="ai-button ghost" onClick={() => setPicking((p) => !p)}>
            {picking ? "Done" : "Change"}
          </button>
        </div>
        {model && models.length > 0 && !current && (
          <p className="ai-error">This model isn't on OpenRouter's list any more. Pick another.</p>
        )}
        {picking && <ModelPicker models={models} selected={model ?? ""} onSelect={(id) => void selectModel(id)} />}
        <p className="muted ai-small">
          {refreshing ? "Fetching the model list…" : `Model list updated ${when(modelsAt)}.`}{" "}
          {!refreshing && (
            <button type="button" className="ai-link" onClick={() => void refresh()}>
              Refresh
            </button>
          )}
        </p>
        {refreshError && <p className="ai-error">Couldn't fetch the model list: {refreshError}</p>}
      </section>

      {/* Spec: LIB-10 */}
      <section className="ai-section">
        <div className="with-info">
          <h2>Library details model</h2>
          <InfoButton title="Library details model">
            <p>The model that reads a new paper's or book's first pages for its title, authors, institutions, year and kind.</p>
          </InfoButton>
        </div>
        <div className="ai-row">
          <div className="model-current">
            <div className="model-name">{models.find((m) => m.id === detailsModel)?.name ?? detailsModel ?? "…"}</div>
            <div className="model-sub">{(() => {
              const m = models.find((x) => x.id === detailsModel);
              return m ? modelSub(m) : detailsModel;
            })()}</div>
          </div>
          <button type="button" className="ai-button ghost" onClick={() => setPickingDetails((p) => !p)}>
            {pickingDetails ? "Done" : "Change"}
          </button>
        </div>
        {pickingDetails && (
          <ModelPicker
            models={models}
            selected={detailsModel ?? ""}
            onSelect={(id) => {
              setDetailsModel(id);
              setPickingDetails(false);
              void saveDetailsModel(id);
            }}
          />
        )}
      </section>

      {/* Spec: AUD-5 */}
      <section className="ai-section">
        <div className="with-info">
          <h2>Recordings</h2>
          <InfoButton title="Recordings">
            <p>The audio library's recordings are read in this voice, by the speech model, through OpenRouter. The script model prepares what's read: formulas into speech, and summaries.</p>
            <p>A recording keeps the voice and speech model it was made with.</p>
          </InfoButton>
        </div>
        <label className="ai-row ai-field">
          <span>Voice</span>
          <select value={voice} onChange={(e) => void saveAudioSetting(VOICE_KEY, e.target.value).then(() => setVoice(e.target.value))}>
            {VOICES.map((v) => (
              <option key={v.name} value={v.name}>
                {v.name} ({v.character})
              </option>
            ))}
          </select>
        </label>
        <label className="ai-row ai-field">
          <span>Speech model</span>
          <input
            className="ai-input"
            value={speechModel}
            spellCheck={false}
            autoCapitalize="off"
            onChange={(e) => setSpeechModel(e.target.value)}
            onBlur={() => void saveAudioSetting(SPEECH_MODEL_KEY, speechModel.trim() || DEFAULT_SPEECH_MODEL)}
          />
        </label>
        <div className="ai-row">
          <div className="model-current">
            <div className="model-name">Script model: {models.find((m) => m.id === scriptModel)?.name ?? scriptModel ?? "…"}</div>
            <div className="model-sub">{scriptModel}</div>
          </div>
          <button type="button" className="ai-button ghost" onClick={() => setPickingScript((x) => !x)}>
            {pickingScript ? "Done" : "Change"}
          </button>
        </div>
        {pickingScript && (
          <ModelPicker
            models={models}
            selected={scriptModel ?? ""}
            onSelect={(id) => {
              setScriptModel(id);
              setPickingScript(false);
              void saveAudioSetting(SCRIPT_MODEL_KEY, id);
            }}
          />
        )}
      </section>

      {/* Spec: AUD-5 */}
      {desktop ? (
        <section className="ai-section">
          <div className="with-info">
            <h2>On-device speech (this computer)</h2>
            <InfoButton title="On-device speech">
              <p>
                Generate recordings directly on this computer for free using Qwen3-TTS (1.7B VoiceDesign), built into Commonplace in Rust —
                no external server required.
              </p>
              <p>
                The weights download once from Hugging Face and stay only on this computer. Finished Opus pieces sync to your phone
                automatically over LAN, while your phone keeps using OpenRouter when generating on the go.
              </p>
              <p>
                The engine loads on demand and unloads automatically after 3 minutes of inactivity so your GPU memory returns to zero when
                idle.
              </p>
            </InfoButton>
          </div>
          {localTtsStatus === null ? null : !localTtsStatus.supported ? (
            <p className="muted ai-small">On-device speech synthesis isn&apos;t bundled in this build.</p>
          ) : (
            <>
              <p className="lean-setting-line">
                {localTtsStatus.present
                  ? `Qwen3-TTS is on this computer (${formatModelBytes(localTtsStatus.bytes)} · ${
                      localTtsStatus.accelerator === "cuda"
                        ? "NVIDIA GPU"
                        : localTtsStatus.accelerator === "metal"
                          ? "Apple GPU"
                          : "CPU"
                    }).`
                  : localTtsStatus.downloading
                    ? `Downloading Qwen3-TTS: ${formatModelBytes(localTtsStatus.received)} of ${formatModelBytes(localTtsStatus.bytes)}`
                    : localTtsStatus.received > 0
                      ? `The download stopped at ${formatModelBytes(localTtsStatus.received)} of ${formatModelBytes(localTtsStatus.bytes)}.`
                      : "Qwen3-TTS isn't on this computer yet."}
              </p>
              {localTtsStatus.downloading ? (
                <progress className="voice-download" max={localTtsStatus.bytes} value={localTtsStatus.received} aria-label="Downloading Qwen3-TTS" />
              ) : !localTtsStatus.present ? (
                <div className="ai-row">
                  <button
                    type="button"
                    className="ai-button"
                    onClick={() => {
                      setLocalRemoveError(null);
                      const next: LocalTtsConfig = { ...localTts, enabled: true };
                      setLocalTts(next);
                      void saveLocalTtsConfig(next);
                      void downloadLocalTtsModel();
                    }}
                  >
                    {localTtsStatus.received > 0
                      ? "Carry on downloading"
                      : `Download Qwen3-TTS (${formatModelBytes(localTtsStatus.bytes)})`}
                  </button>
                </div>
              ) : (
                <>
                  <label className="ai-row" style={{ cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={localTts.enabled}
                      onChange={(e) => {
                        const next: LocalTtsConfig = { ...localTts, enabled: e.target.checked };
                        setLocalTts(next);
                        setLocalSaved(false);
                        void saveLocalTtsConfig(next).then(() => setLocalSaved(true));
                      }}
                    />
                    <span>Use Qwen3-TTS instead of OpenRouter on this computer</span>
                  </label>
                  <div className="ai-row">
                    {LOCAL_TTS_PRESETS.map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        className="ai-button ghost"
                        onClick={() => {
                          const next: LocalTtsConfig = { ...localTts, instruct: preset.instruct };
                          setLocalTts(next);
                          setLocalTest({ status: "idle" });
                          void saveLocalTtsConfig(next).then(() => setLocalSaved(true));
                        }}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                  <label className="ai-row ai-field" style={{ alignItems: "flex-start" }}>
                    <span>Voice description</span>
                    <textarea
                      className="ai-input"
                      rows={3}
                      value={localTts.instruct}
                      placeholder={DEFAULT_LOCAL_TTS_INSTRUCT}
                      onChange={(e) => {
                        setLocalSaved(false);
                        setLocalTts((prev) => ({ ...prev, instruct: e.target.value }));
                      }}
                      onBlur={() => void saveLocalTtsConfig(localTts).then(() => setLocalSaved(true))}
                    />
                  </label>
                  <div className="ai-row">
                    <button
                      type="button"
                      className="ai-button"
                      disabled={localTest.status === "testing"}
                      onClick={() => {
                        setLocalTest({ status: "testing" });
                        void saveLocalTtsConfig(localTts)
                          .then(() => testLocalSpeech(undefined, localTts.instruct))
                          .then((result) => {
                            if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
                            const raw = bytesOf(result.wavBase64);
                            const copy = new Uint8Array(raw.byteLength);
                            copy.set(raw);
                            const blob = new Blob([copy], { type: "audio/wav" });
                            const audioUrl = URL.createObjectURL(blob);
                            audioUrlRef.current = audioUrl;
                            setLocalSaved(true);
                            setLocalTest({ status: "ok", result, audioUrl });
                          })
                          .catch((e: unknown) => {
                            setLocalTest({ status: "error", message: errorMessage(e) });
                          });
                      }}
                    >
                      {localTest.status === "testing" ? "Generating sample…" : "Test voice"}
                    </button>
                    <button
                      type="button"
                      className="ai-button ghost"
                      disabled={localRemoving || localTest.status === "testing"}
                      onClick={() => {
                        setLocalRemoving(true);
                        setLocalRemoveError(null);
                        setLocalTest({ status: "idle" });
                        removeLocalTtsModel()
                          .then(() => setLocalTts((prev) => ({ ...prev, enabled: false })))
                          .catch((e: unknown) => setLocalRemoveError(errorMessage(e)))
                          .finally(() => setLocalRemoving(false));
                      }}
                    >
                      Remove from this computer
                    </button>
                    {localSaved && localTest.status === "idle" ? <span className="muted ai-small">Saved on this computer.</span> : null}
                  </div>
                  {localTest.status === "ok" ? (
                    <div className="ai-section" style={{ marginTop: 8 }}>
                      <p className="ai-ok">
                        Generated {localTest.result.seconds.toFixed(1)} s of audio in {(localTest.result.elapsedMs / 1000).toFixed(1)} s (
                        {localTest.result.elapsedMs > 0
                          ? `${(localTest.result.seconds / (localTest.result.elapsedMs / 1000)).toFixed(1)}× real-time`
                          : "instant"}
                        ) on {localTest.result.voice}.
                      </p>
                      <audio controls autoPlay src={localTest.audioUrl} style={{ width: "100%", marginTop: 6 }} />
                    </div>
                  ) : null}
                  {localTest.status === "error" ? <p className="ai-error">{localTest.message}</p> : null}
                </>
              )}
              {localTtsProblem || localRemoveError ? <p className="ai-error">{localRemoveError ?? localTtsProblem}</p> : null}
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
