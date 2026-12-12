import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ModelPicker, modelSub } from "../components/ModelPicker";
import { InfoButton } from "../components/InfoButton";
import { BackToSettings } from "../components/SettingsRows";
import { getDetailsModel, saveDetailsModel } from "../lib/libraryDetails";
import {
  getLocalSpeechConfig,
  getScriptModel,
  getSpeechModel,
  getVoice,
  saveAudioSetting,
  saveLocalSpeechConfig,
  SCRIPT_MODEL_KEY,
  SPEECH_MODEL_KEY,
  testLocalSpeech,
  VOICE_KEY,
  type LocalSpeechConfig,
} from "../lib/audio";
import { DEFAULT_SPEECH_MODEL, DEFAULT_VOICE, LOCAL_VOICE_SUGGESTIONS, QWEN3_TTS_DEFAULTS, VOICES } from "../lib/audioModel";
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
  const [localSpeech, setLocalSpeech] = useState<LocalSpeechConfig>({ url: "", model: "", voice: "", instruct: "" });
  const [localSaved, setLocalSaved] = useState(false);
  const [localTest, setLocalTest] = useState<
    | { status: "idle" }
    | { status: "testing" }
    | { status: "ok"; result: LocalSpeechTestResult }
    | { status: "error"; message: string }
  >({ status: "idle" });
  useEffect(() => {
    let live = true;
    void Promise.all([getVoice(), getSpeechModel(), getScriptModel(), desktop ? getLocalSpeechConfig() : null]).then(([v, s, m, loc]) => {
      if (!live) return;
      setVoice(v);
      setSpeechModel(s);
      setScriptModel(m);
      if (loc) setLocalSpeech(loc);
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
            <h2>Local speech server (this computer)</h2>
            <InfoButton title="Local speech server">
              <p>
                Generate audio for free on this computer&apos;s GPU using any OpenAI-compatible speech server (such as Qwen3-TTS via{" "}
                <code>scripts/qwen3-tts-server.py</code>).
              </p>
              <p>
                This setting stays only on this computer and never syncs. Finished Opus audio syncs to your phone automatically over LAN,
                while your phone keeps using OpenRouter when generating on the go.
              </p>
            </InfoButton>
          </div>
          <p className="muted ai-small">
            {localSpeech.url.trim()
              ? "Active on this computer — new audio pieces are synthesized locally instead of through OpenRouter."
              : "Off — this computer uses OpenRouter for speech. Set a local URL (or click Use Qwen3-TTS defaults) to generate audio locally."}
          </p>
          <div className="ai-row">
            <button
              type="button"
              className="ai-button ghost"
              onClick={() => {
                const preset: LocalSpeechConfig = { ...QWEN3_TTS_DEFAULTS };
                setLocalSpeech(preset);
                setLocalTest({ status: "idle" });
                void saveLocalSpeechConfig(preset).then(() => setLocalSaved(true));
              }}
            >
              Use Qwen3-TTS defaults
            </button>
            {localSpeech.url.trim() ? (
              <button
                type="button"
                className="ai-button ghost"
                onClick={() => {
                  const empty: LocalSpeechConfig = { url: "", model: "", voice: "", instruct: "" };
                  setLocalSpeech(empty);
                  setLocalTest({ status: "idle" });
                  void saveLocalSpeechConfig(empty).then(() => setLocalSaved(false));
                }}
              >
                Disable local speech
              </button>
            ) : null}
          </div>
          <label className="ai-row ai-field">
            <span>Server URL</span>
            <input
              className="ai-input"
              value={localSpeech.url}
              spellCheck={false}
              autoCapitalize="off"
              placeholder={QWEN3_TTS_DEFAULTS.url}
              onChange={(e) => {
                setLocalSaved(false);
                setLocalSpeech((prev) => ({ ...prev, url: e.target.value }));
              }}
              onBlur={() => void saveLocalSpeechConfig(localSpeech).then(() => setLocalSaved(true))}
            />
          </label>
          <label className="ai-row ai-field">
            <span>Local voice</span>
            <input
              className="ai-input"
              list="local-speech-voices"
              value={localSpeech.voice}
              spellCheck={false}
              autoCapitalize="off"
              placeholder={QWEN3_TTS_DEFAULTS.voice}
              onChange={(e) => {
                setLocalSaved(false);
                setLocalSpeech((prev) => ({ ...prev, voice: e.target.value }));
              }}
              onBlur={() => void saveLocalSpeechConfig(localSpeech).then(() => setLocalSaved(true))}
            />
            <datalist id="local-speech-voices">
              {LOCAL_VOICE_SUGGESTIONS.map((v) => (
                <option key={v.name} value={v.name}>
                  {v.note}
                </option>
              ))}
            </datalist>
          </label>
          <label className="ai-row ai-field">
            <span>Style instruction</span>
            <input
              className="ai-input"
              value={localSpeech.instruct}
              placeholder={QWEN3_TTS_DEFAULTS.instruct}
              onChange={(e) => {
                setLocalSaved(false);
                setLocalSpeech((prev) => ({ ...prev, instruct: e.target.value }));
              }}
              onBlur={() => void saveLocalSpeechConfig(localSpeech).then(() => setLocalSaved(true))}
            />
          </label>
          <label className="ai-row ai-field">
            <span>Local model</span>
            <input
              className="ai-input"
              value={localSpeech.model}
              spellCheck={false}
              autoCapitalize="off"
              placeholder={QWEN3_TTS_DEFAULTS.model}
              onChange={(e) => {
                setLocalSaved(false);
                setLocalSpeech((prev) => ({ ...prev, model: e.target.value }));
              }}
              onBlur={() => void saveLocalSpeechConfig(localSpeech).then(() => setLocalSaved(true))}
            />
          </label>
          <div className="ai-row">
            <button
              type="button"
              className="ai-button"
              disabled={!localSpeech.url.trim() || localTest.status === "testing"}
              onClick={() => {
                setLocalTest({ status: "testing" });
                void saveLocalSpeechConfig(localSpeech)
                  .then(() => testLocalSpeech())
                  .then((result) => {
                    setLocalSaved(true);
                    setLocalTest({ status: "ok", result });
                  })
                  .catch((e: unknown) => {
                    setLocalTest({ status: "error", message: errorMessage(e) });
                  });
              }}
            >
              {localTest.status === "testing" ? "Generating sample…" : "Test voice"}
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
                ) with {localTest.result.voice}.
              </p>
              <audio controls autoPlay src={`data:audio/wav;base64,${localTest.result.wavBase64}`} style={{ width: "100%", marginTop: 6 }} />
            </div>
          ) : null}
          {localTest.status === "error" ? <p className="ai-error">{localTest.message}</p> : null}
        </section>
      ) : null}
    </div>
  );
}
