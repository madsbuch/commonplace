import { BackToSettings } from "../components/SettingsRows";
import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import jsQR from "jsqr";
import { createPortal } from "react-dom";
import { InfoButton } from "../components/InfoButton";
import { MoreMenu } from "../components/MoreMenu";
import { Alert, Button, Group, Loader, Paper, Stack, Text, TextInput, Title } from "@mantine/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  ASK_PREFIX,
  LOCAL_NETWORK_SETTINGS,
  PAIRING_PREFIX,
  ago,
  askToJoin,
  blockedByLocalNetwork,
  cancelPairing,
  checkConnection,
  copyLine,
  copyState,
  createPairingCode,
  describeHeld,
  getSyncStatus,
  isAndroid,
  joinBook,
  letIn,
  onSyncStatus,
  removeDevice,
  setDeviceName,
  syncNow,
} from "../lib/sync";
import type { CheckReport, SyncDevice, SyncStatus } from "../lib/sync";
import { detailsOf, messageOf, note, useNotedProblem } from "../lib/diagnostics";
import { einkShown } from "../lib/theme";

/** What went wrong, in words: an Android plugin rejects with `{ message }`, not an Error. */
const errMsg = messageOf;

// Spec: tandem.SYN-9
/**
 * Scans a QR code with the phone's camera, through the barcode plugin. The
 * camera shows behind the app (`windowed`), which steps aside for it
 * (`phone-scanning` on <html>) and draws a frame and a Cancel button over it:
 * the plugin's own full-screen view has no way back. Cancelled: null.
 */
async function scanWithPhone(): Promise<string | null> {
  try {
    const { scan, Format, checkPermissions, requestPermissions } = await import("@tauri-apps/plugin-barcode-scanner");
    let perm = await checkPermissions();
    if (perm !== "granted") perm = await requestPermissions();
    if (perm !== "granted") throw new Error(CAMERA_REFUSED);
    document.documentElement.classList.add("phone-scanning");
    try {
      const r = await scan({ formats: [Format.QRCode], windowed: true });
      return r.content || null;
    } finally {
      document.documentElement.classList.remove("phone-scanning");
    }
  } catch (e) {
    const said = errMsg(e);
    if (said.includes("cancelled")) return null;
    // Spec: DIAG-1
    note("warning", "sync", `Scanning with the camera failed: ${said}`, detailsOf(e));
    throw new Error(said.includes("No permission to use camera") ? CAMERA_REFUSED : `The camera couldn't scan: ${said}`);
  }
}

/** What the page says when Android doesn't let the app use the camera; it offers the app's settings. */
const CAMERA_REFUSED = "Commonplace isn't allowed to use the camera. Allow it in the app's settings, then scan again.";

/** Whether the page's problem is the camera's, which no connection check helps with. */
function cameraProblem(error: string): boolean {
  return error === CAMERA_REFUSED || error.startsWith("The camera");
}

async function openCameraSettings(): Promise<void> {
  const { openAppSettings } = await import("@tauri-apps/plugin-barcode-scanner");
  await openAppSettings();
}

async function cancelPhoneScan(): Promise<void> {
  const { cancel } = await import("@tauri-apps/plugin-barcode-scanner");
  await cancel().catch(() => undefined);
}

/** Over the phone's camera while it scans: where to aim, and a way out. */
function PhoneScanOverlay() {
  return createPortal(
    <div className="phone-scan-overlay">
      <div className="phone-scan-frame" />
      <p>Point the camera at the code on the other device.</p>
      <button type="button" onClick={() => void cancelPhoneScan()}>
        Cancel
      </button>
    </div>,
    document.body,
  );
}

// Spec: tandem.SYN-21, SYN-27
/** The computer's webcam, read frame by frame until a code starting with `prefix` shows up (as in Tally). */
function WebcamScanner({ prefix, onCode, onError }: { prefix: string; onCode: (c: string) => void; onError: (e: string) => void }) {
  const video = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    let stream: MediaStream | null = null;
    let frame = 0;
    let done = false;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const tick = () => {
      if (done) return;
      const v = video.current;
      if (v && ctx && v.readyState >= 2 && v.videoWidth > 0) {
        canvas.width = v.videoWidth;
        canvas.height = v.videoHeight;
        ctx.drawImage(v, 0, 0);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const hit = jsQR(img.data, img.width, img.height);
        if (hit?.data.startsWith(prefix)) {
          done = true;
          onCode(hit.data);
          return;
        }
      }
      frame = requestAnimationFrame(tick);
    };
    if (!navigator.mediaDevices) {
      onError("There's no camera here. Paste the code instead.");
    } else {
      navigator.mediaDevices
        .getUserMedia({ video: { facingMode: "environment" } })
        .then((s) => {
          if (done) {
            s.getTracks().forEach((tr) => tr.stop());
            return;
          }
          stream = s;
          if (video.current) {
            video.current.srcObject = s;
            void video.current.play();
          }
          frame = requestAnimationFrame(tick);
        })
        .catch((e: unknown) => onError(`The camera isn't available (${errMsg(e)}). Paste the code instead.`));
    }
    return () => {
      done = true;
      cancelAnimationFrame(frame);
      stream?.getTracks().forEach((tr) => tr.stop());
    };
  }, [prefix, onCode, onError]);
  return <video ref={video} className="pairing-camera" muted playsInline />;
}

/** A pairing code as a QR code: SVG, so it's sharp at any size, with the standard quiet zone. */
async function qrImage(code: string): Promise<string> {
  const svg = await QRCode.toString(code, { type: "svg", margin: 4, errorCorrectionLevel: "L", color: { dark: "#000000", light: "#ffffff" } });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function DeviceRow({ d, onRemove }: { d: SyncDevice; onRemove: (d: SyncDevice) => void }) {
  return (
    <Group justify="space-between" wrap="nowrap">
      <div>
        <Text fw={500}>
          {d.name}{" "}
          <Text span c="dimmed" size="sm">
            · {d.platform === "android" ? "phone" : "computer"}
          </Text>
        </Text>
        <Text size="sm" c="dimmed">
          {d.lastSyncAt
            ? `Synced ${ago(d.lastSyncAt)}${d.complete ? " · identical" : " · not identical yet"}`
            : "Not synced yet"}
        </Text>
      </div>
      {/* Spec: APP-12 */}
      <MoreMenu label={`More for ${d.name}`} actions={[{ label: "Remove from the book", danger: true, onClick: () => onRemove(d) }]} />
    </Group>
  );
}

/** A question asked in place, instead of a native dialog (which the desktop app doesn't show). */
function Confirm(props: { text: string; confirmLabel: string; onConfirm: () => void; onCancel: () => void }) {
  return (
    <Alert color="orange" variant="light">
      <Text size="sm" style={{ whiteSpace: "pre-line" }} mb="sm">
        {props.text}
      </Text>
      <Group gap="xs">
        <Button size="xs" color="red" onClick={props.onConfirm}>
          {props.confirmLabel}
        </Button>
        <Button size="xs" variant="default" onClick={props.onCancel}>
          Cancel
        </Button>
      </Group>
    </Alert>
  );
}

/**
 * Sync: this device's name, the book's other devices, pairing a new one (a QR
 * code to scan, or the same code copied and pasted), and joining another
 * device's book. Either side can scan: a phone with its camera, a computer
 * with its webcam.
 */
export default function SyncPage() {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  // Spec: DIAG-1
  const [error, setError] = useNotedProblem("sync");
  // Spec: tandem.SYN-23
  const [check, setCheck] = useState<CheckReport | null>(null);
  const [checking, setChecking] = useState(false);
  const checkRef = useRef<HTMLDivElement>(null);
  const runCheck = useCallback(() => {
    setChecking(true);
    // Spec: APP-17
    checkRef.current?.scrollIntoView({ block: "nearest", behavior: einkShown() ? "auto" : "smooth" });
    void checkConnection()
      .then(setCheck)
      .catch((e: unknown) => setCheck({ verdict: `The check couldn't run: ${errMsg(e)}`, fix: null, lines: [] }))
      .finally(() => setChecking(false));
  }, []);
  const openLocalNetwork = () => void openUrl(LOCAL_NETWORK_SETTINGS).catch((e: unknown) => setError(`Couldn't open System Settings (${errMsg(e)}).`));
  const [name, setName] = useState("");
  const [code, setCode] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [joining, setJoining] = useState<"idle" | "scanning" | "working">("idle");
  const [pasted, setPasted] = useState("");
  const [joined, setJoined] = useState<string | null>(null);
  /** A code in hand on a device that holds data: joining waits for the author's yes. */
  const [pending, setPending] = useState<string | null>(null);
  const [removing, setRemoving] = useState<SyncDevice | null>(null);
  // Spec: SYN-27
  /** This device's own code, asking to join, and its QR; "confirm" while a device holding data asks first. */
  const [ask, setAsk] = useState<{ code: string; qr: string } | "confirm" | null>(null);
  /** Scanning the code a new device shows, to let it in. */
  const [letting, setLetting] = useState<"idle" | "scanning" | "working">("idle");
  const [letInDone, setLetInDone] = useState<string | null>(null);
  const android = isAndroid();

  const refresh = useCallback(async () => {
    try {
      const s = await getSyncStatus();
      setStatus(s);
      setName((n) => n || s.name);
    } catch (e) {
      setError(errMsg(e));
    }
  }, [setError]);

  useEffect(() => {
    void refresh();
    const off = onSyncStatus(() => void refresh());
    // Device lists and "synced N min ago" move on their own.
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => {
      off();
      window.clearInterval(timer);
    };
  }, [refresh]);

  // Leaving the page takes the code down.
  useEffect(() => () => void cancelPairing().catch(() => {}), []);

  async function showCode() {
    setError(null);
    setAsk(null);
    setLetInDone(null);
    try {
      const c = await createPairingCode();
      setCode(c);
      setCopied(false);
      setQr(await qrImage(c));
      void refresh();
    } catch (e) {
      setError(errMsg(e));
    }
  }

  async function hideCode() {
    await cancelPairing().catch(() => {});
    setCode(null);
    setQr(null);
  }

  async function copyCode() {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch (e) {
      setError(`Couldn't copy the code (${errMsg(e)}).`);
    }
  }

  // Spec: SYN-27, tandem.SYN-22
  /** Shows this device's own code for a device of the book to scan; one holding data asks first. */
  async function showAsk(replace: boolean) {
    setError(null);
    if (!replace && status && !status.canJoin) {
      setAsk("confirm");
      return;
    }
    try {
      setCode(null);
      setQr(null);
      const c = await askToJoin(replace);
      setAsk({ code: c, qr: await qrImage(c) });
      void refresh();
    } catch (e) {
      setAsk(null);
      setError(errMsg(e));
    }
  }

  async function hideAsk() {
    await cancelPairing().catch(() => {});
    setAsk(null);
  }

  // Spec: SYN-27
  // A device of the book scanned the code: joined (or why not).
  const asked = status?.asked ?? null;
  useEffect(() => {
    if (ask === null || ask === "confirm" || !asked) return;
    setAsk(null);
    if (asked.joined) {
      const { outcome, backup } = asked.joined;
      setJoined(
        (outcome.complete
          ? `Joined ${outcome.peer_name}'s book: everything is here.`
          : `Joined ${outcome.peer_name}'s book; the rest follows on the next sync.`) +
          (backup ? ` What this device held before is saved at ${backup}.` : ""),
      );
    } else if (asked.error) {
      setError(asked.error);
    }
  }, [ask, asked, setError]);

  // Spec: SYN-27
  /** The code a new device shows, in hand: it's let in and gets the whole book. */
  const takeAsk = useCallback(
    (raw: string) => {
      const c = raw.trim();
      setError(null);
      if (!c.startsWith(ASK_PREFIX)) {
        setLetting("idle");
        setError(
          c.startsWith(PAIRING_PREFIX)
            ? "That's a pairing code: scan it from the device that joins (Join another device's book → Scan code)."
            : "That isn't a code from a Commonplace device asking to join.",
        );
        return;
      }
      setLetting("working");
      letIn(c)
        .then((o) => {
          setLetInDone(
            o.complete ? `Added ${o.peer_name}: it has a full copy of the book.` : `Added ${o.peer_name}; the rest follows on the next sync.`,
          );
          void refresh();
        })
        .catch((e: unknown) => setError(errMsg(e)))
        .finally(() => setLetting("idle"));
    },
    [refresh, setError],
  );
  const letScanFailed = useCallback(
    (e: string) => {
      setLetting("idle");
      setError(e);
    },
    [setError],
  );

  async function scanAsk() {
    setError(null);
    setLetInDone(null);
    setLetting("scanning");
    if (!android) return;
    try {
      const c = await scanWithPhone();
      if (c) takeAsk(c);
      else setLetting("idle");
    } catch (e) {
      setLetting("idle");
      setError(errMsg(e));
    }
  }

  const join = useCallback(
    async (c: string, replace: boolean) => {
      setJoining("working");
      setPending(null);
      setError(null);
      try {
        const { outcome, backup } = await joinBook(c, replace);
        setJoined(
          (outcome.complete
            ? `Joined ${outcome.peer_name}'s book: everything is here.`
            : `Joined ${outcome.peer_name}'s book; the rest follows on the next sync.`) +
            (backup ? ` What this device held before is saved at ${backup}.` : ""),
        );
        setPasted("");
        void refresh();
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setJoining("idle");
      }
    },
    [refresh, setError],
  );

  // Spec: tandem.SYN-9, tandem.SYN-22
  /** A code in hand: an empty device joins at once; one holding data asks first. */
  const takeCode = useCallback(
    (raw: string) => {
      const c = raw.trim();
      setJoining("idle");
      setError(null);
      if (!c.startsWith(PAIRING_PREFIX)) {
        setError("That isn't a Commonplace pairing code.");
        return;
      }
      if (status?.canJoin) void join(c, false);
      else setPending(c);
    },
    [status?.canJoin, join, setError],
  );
  const scanFailed = useCallback((e: string) => {
    setJoining("idle");
    setError(e);
  }, [setError]);

  async function scan() {
    setError(null);
    if (!android) {
      setJoining("scanning");
      return;
    }
    setJoining("scanning");
    try {
      const c = await scanWithPhone();
      if (c) takeCode(c);
      else setJoining("idle");
    } catch (e) {
      setJoining("idle");
      setError(errMsg(e));
    }
  }

  // Leaving the page while the camera is up puts it away.
  useEffect(() => {
    if (!android || (joining !== "scanning" && letting !== "scanning")) return;
    return () => void cancelPhoneScan();
  }, [android, joining, letting]);

  async function saveName() {
    const n = name.trim();
    if (!n || n === status?.name) return;
    try {
      await setDeviceName(n);
      void refresh();
    } catch (e) {
      setError(errMsg(e));
    }
  }

  async function remove(d: SyncDevice) {
    setRemoving(null);
    try {
      await removeDevice(d.id);
      void refresh();
    } catch (e) {
      setError(errMsg(e));
    }
  }

  const others = status?.devices.filter((d) => !d.isSelf) ?? [];
  const state = status ? copyState(status) : null;
  // A device became identical while the code was up: the pairing worked.
  const paired = code !== null && others.some((d) => d.lastCompleteAt && Date.now() - Date.parse(d.lastCompleteAt) < 60_000);

  return (
    <div className="screen">
      <BackToSettings />
      <div className="with-info" style={{ marginBottom: 16 }}>
        <Title order={1}>Sync</Title>
        {/* Spec: APP-9 */}
        <InfoButton title="Sync">
          <p>
            Your devices keep one shared copy of the book, synced directly over the local network whenever they can see each other.
            Nothing goes through a server.
          </p>
          <p>A computer also keeps a copy of the whole database every day for two weeks, then one a week for about three months.</p>
        </InfoButton>
      </div>

      {error && (
        <Alert color="red" variant="light" mb="md" withCloseButton onClose={() => setError(null)}>
          {error}
          {/* Spec: tandem.SYN-23, tandem.SYN-24 */}
          <Group gap="xs" mt="sm">
            {error === CAMERA_REFUSED ? (
              <Button size="xs" onClick={() => void openCameraSettings().catch((e: unknown) => setError(errMsg(e)))}>
                Open app settings
              </Button>
            ) : null}
            {blockedByLocalNetwork(error) ? (
              <Button size="xs" onClick={openLocalNetwork}>
                Open Local Network settings
              </Button>
            ) : null}
            {cameraProblem(error) ? null : (
              <Button size="xs" variant="default" onClick={runCheck} loading={checking}>
                Check the connection
              </Button>
            )}
          </Group>
        </Alert>
      )}

      {status === null ? (
        <Loader size="sm" />
      ) : (
        <Stack gap="lg">
          {state && state.kind !== "none" && (
            <Paper withBorder p="md" radius="md">
              <Text size="sm" mb="xs">
                {copyLine(state)}
              </Text>
              {status.lastError && (
                <Text size="sm" c="dimmed" mb="xs">
                  Last problem: {status.lastError}
                </Text>
              )}
              <Button size="xs" variant="default" onClick={() => void syncNow()} loading={status.syncing}>
                Sync now
              </Button>
            </Paper>
          )}

          <Paper withBorder p="md" radius="md">
            <TextInput
              label="This device's name"
              value={name}
              maxLength={60}
              onChange={(e) => setName(e.currentTarget.value)}
              onBlur={() => void saveName()}
            />
          </Paper>

          {others.length > 0 && (
            <Paper withBorder p="md" radius="md">
              <Title order={3} size="h5" mb="sm">
                Devices of this book
              </Title>
              <Stack gap="sm">
                {others.map((d) =>
                  removing?.id === d.id ? (
                    <Confirm
                      key={d.id}
                      text={`Remove ${d.name} from the book? It stops syncing; what it already has stays on it.`}
                      confirmLabel="Remove"
                      onConfirm={() => void remove(d)}
                      onCancel={() => setRemoving(null)}
                    />
                  ) : (
                    <DeviceRow key={d.id} d={d} onRemove={setRemoving} />
                  ),
                )}
              </Stack>
            </Paper>
          )}

          <Paper withBorder p="md" radius="md">
            <div className="with-info" style={{ marginBottom: 8 }}>
              <Title order={3} size="h5">
                Add a device
              </Title>
              <InfoButton title="Adding a device">
                <p>This device shows a code; the other one scans it (Sync → Scan code) or pastes it, and gets a full copy of this book.</p>
                <p>
                  Or the other way round, for a device without a camera: it shows a code (Sync → Show a code to scan), and this one scans
                  it and lets it in.
                </p>
                <p>
                  A code works for one device, for ten minutes, on this network. A device that already holds something saves a copy of it
                  and then replaces it with this book, once you agree.
                </p>
              </InfoButton>
            </div>
            {code && qr ? (
              <>
                <Text size="sm" mb="sm">
                  {paired ? "Paired. The new device has a full copy." : "Waiting for the other device to scan this."}
                </Text>
                <div className="pairing-qr">
                  <img src={qr} alt="Pairing code" />
                </div>
                <Group gap="xs">
                  <Button size="xs" variant="default" onClick={() => void copyCode()}>
                    {copied ? "Copied" : "Copy code"}
                  </Button>
                  <Button size="xs" variant="subtle" onClick={() => void hideCode()}>
                    Done
                  </Button>
                </Group>
              </>
            ) : letting === "working" ? (
              <Group gap="sm">
                <Loader size="xs" />
                <Text size="sm">Letting it in and copying everything over…</Text>
              </Group>
            ) : (
              <>
                {letInDone && (
                  <Text size="sm" mb="sm">
                    {letInDone}
                  </Text>
                )}
                {letting === "scanning" && android && <PhoneScanOverlay />}
                {letting === "scanning" && !android && (
                  <div className="pairing-camera-wrap">
                    <WebcamScanner prefix={ASK_PREFIX} onCode={takeAsk} onError={letScanFailed} />
                  </div>
                )}
                <Group gap="xs">
                  <Button size="xs" onClick={() => void showCode()}>
                    Show pairing code
                  </Button>
                  {/* Spec: SYN-27 */}
                  {letting === "scanning" && !android ? (
                    <Button size="xs" variant="default" onClick={() => setLetting("idle")}>
                      Stop scanning
                    </Button>
                  ) : (
                    <Button size="xs" variant="default" onClick={() => void scanAsk()}>
                      Scan the new device's code
                    </Button>
                  )}
                </Group>
              </>
            )}
          </Paper>

          <Paper withBorder p="md" radius="md">
            <div className="with-info" style={{ marginBottom: 8 }}>
              <Title order={3} size="h5">
                Join another device's book
              </Title>
              <InfoButton title="Joining a book">
                <p>Scan the code another device shows (Sync → Add a device), or paste it. Both must be on the same network.</p>
                <p>
                  Without a camera, show a code here instead, and scan it with a device of the book (Sync → Add a device → Scan the new
                  device's code).
                </p>
                <p>
                  An empty device simply becomes a copy of that book. One that holds something asks first; then a complete copy of its
                  database is saved in the app's backups folder, and what's here is replaced by the book.
                </p>
              </InfoButton>
            </div>
            {joined ? (
              <Text size="sm">{joined}</Text>
            ) : ask === "confirm" ? (
              <Confirm
                text={`This device holds ${describeHeld(status.held)}. Joining replaces all of it with the book of the device that scans the code; a complete copy of it is saved first.`}
                confirmLabel="Replace and show code"
                onConfirm={() => void showAsk(true)}
                onCancel={() => setAsk(null)}
              />
            ) : ask ? (
              <>
                {/* Spec: SYN-27 */}
                <Text size="sm" mb="sm">
                  Scan this with a device of the book: Sync → Add a device → Scan the new device's code.
                </Text>
                <div className="pairing-qr">
                  <img src={ask.qr} alt="Code asking to join" />
                </div>
                <Button size="xs" variant="subtle" onClick={() => void hideAsk()}>
                  Cancel
                </Button>
              </>
            ) : pending ? (
              <Confirm
                text={`This device holds ${describeHeld(status.held)}. Joining replaces all of it with the other device's book; a complete copy of it is saved first.`}
                confirmLabel="Replace and join"
                onConfirm={() => void join(pending, true)}
                onCancel={() => setPending(null)}
              />
            ) : joining === "working" ? (
              <Group gap="sm">
                <Loader size="xs" />
                <Text size="sm">Copying everything over…</Text>
              </Group>
            ) : (
              <>
                {joining === "scanning" && android && <PhoneScanOverlay />}
                {joining === "scanning" && !android && (
                  <div className="pairing-camera-wrap">
                    <WebcamScanner prefix={PAIRING_PREFIX} onCode={takeCode} onError={scanFailed} />
                  </div>
                )}
                <Group gap="xs" mb="sm">
                  {joining === "scanning" && !android ? (
                    <Button size="xs" variant="default" onClick={() => setJoining("idle")}>
                      Stop scanning
                    </Button>
                  ) : (
                    <Button size="xs" onClick={() => void scan()}>
                      Scan code
                    </Button>
                  )}
                  <Button size="xs" variant="default" onClick={() => void showAsk(false)}>
                    Show a code to scan
                  </Button>
                </Group>
                <Group gap="xs" wrap="nowrap" align="flex-end">
                  <TextInput
                    style={{ flex: 1 }}
                    aria-label="Pairing code"
                    placeholder="…or paste the code"
                    value={pasted}
                    onChange={(e) => setPasted(e.currentTarget.value)}
                  />
                  <Button size="sm" disabled={!pasted.trim().startsWith(PAIRING_PREFIX)} onClick={() => takeCode(pasted)}>
                    Join
                  </Button>
                </Group>
              </>
            )}
          </Paper>

          {/* Spec: tandem.SYN-23 */}
          <Paper withBorder p="md" radius="md" ref={checkRef} className="sync-check">
            <Group justify="space-between" align="center" mb={check ? "sm" : 0}>
              <Title order={3} size="h4">
                Connection
              </Title>
              <Button size="sm" variant="default" onClick={runCheck} loading={checking}>
                Check the connection
              </Button>
            </Group>
            {check ? (
              <>
                <Text fw={600} className="sync-check-verdict">
                  {check.verdict}
                </Text>
                {check.fix === "local-network" ? (
                  <Button size="sm" mt="sm" onClick={openLocalNetwork}>
                    Open Local Network settings
                  </Button>
                ) : null}
                <ul className="sync-check-lines">
                  {check.lines.map((l, i) => (
                    <li key={i} className={l.ok === false ? "bad" : l.ok ? "good" : ""}>
                      <span aria-hidden>{l.ok === false ? "✗" : l.ok ? "✓" : "·"}</span> {l.text}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </Paper>

          {status.lastRoundAt && (
            <Text size="xs" c="dimmed" ta="center">
              Last looked for devices {ago(status.lastRoundAt)}
            </Text>
          )}
        </Stack>
      )}
    </div>
  );
}
