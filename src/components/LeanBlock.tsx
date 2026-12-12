// ---------------------------------------------------------------------------
// A Lean block in the editor (LEAN-1 to LEAN-5, LEAN-9): its name (the
// module others import), its source in a textarea over Lean highlighting,
// what Lean found, and on a computer the proof state at the cursor.
//
// On a computer the block is checked a moment after typing pauses, as it is
// (saved or not); the verdict is saved and syncs. A phone only shows the
// verdict a computer reached, while it holds for the source as it is.
// ---------------------------------------------------------------------------

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { dbId } from "../blocks/ids";
import { LEAN_TABLES, leanCheck, leanGoal, leanHash, leanIndex, runsLean, storedVerdict } from "../lib/lean";
import { applyLeanKeyEdit, LeanEditHistory, matchingBrackets, type EditKind, type TextSelection } from "../lib/leanEditor";
import { leanHighlighter, type LeanHighlighter, type LeanToken } from "../lib/leanHighlight";
import { abbreviationAt, isModuleName, LEAN_MODULE_ROOT, verdictHolds } from "../lib/leanModel";
import { useTablesVersion } from "../lib/live";
import { go } from "../lib/navigation";
import type { LeanGoals, LeanMessage, LeanVerdict } from "../lib/schemas";
import { ago } from "../lib/sync";
import { useColorScheme } from "../lib/theme";
import { InfoButton } from "./InfoButton";
import { useNotedProblem } from "../lib/diagnostics";

/** Typing pauses this long before a computer checks the block. */
const CHECK_AFTER_MS = 900;
/** The cursor rests this long before the proof state is asked for. */
const GOAL_AFTER_MS = 200;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Where each line starts in `text`. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

interface Mark {
  from: number;
  to: number;
  severity: "error" | "warning";
}

/** Lean's errors and warnings as ranges of the text (an empty range marks the character after it). */
function marksOf(text: string, messages: readonly LeanMessage[]): Mark[] {
  const starts = lineStarts(text);
  const at = (line: number, column: number) => Math.min(text.length, (starts[line] ?? text.length) + column);
  return messages.flatMap((m): Mark[] => {
    if (m.severity !== "error" && m.severity !== "warning") return [];
    const from = at(m.line, m.column);
    const to = Math.max(at(m.endLine, m.endColumn), Math.min(text.length, from + 1));
    return to > from ? [{ from, to, severity: m.severity }] : [];
  });
}

/** The highlighted text, with Lean's errors, warnings, and matching brackets marked. */
function Highlighted(props: {
  text: string;
  hl: LeanHighlighter | null;
  dark: boolean;
  marks: readonly Mark[];
  brackets: readonly [number, number] | null;
}) {
  const { text, hl, dark, marks, brackets } = props;
  const lines = useMemo((): LeanToken[][] => (hl ? hl.tokens(text, dark) : text.split("\n").map((l) => [{ content: l }])), [text, hl, dark]);
  const boundaries = useMemo(() => {
    const pts = marks.flatMap((m) => [m.from, m.to]);
    if (brackets) pts.push(brackets[0], brackets[0] + 1, brackets[1], brackets[1] + 1);
    return pts;
  }, [marks, brackets]);
  const out: ReactNode[] = [];
  let offset = 0;
  lines.forEach((line, li) => {
    for (const token of line) {
      let start = 0;
      while (start < token.content.length) {
        const pos = offset + start;
        const inside = marks.find((m) => m.from <= pos && pos < m.to);
        const isBracket = brackets !== null && (pos === brackets[0] || pos === brackets[1]);
        // The piece runs to the next mark or bracket boundary, or the token's end.
        const next = Math.min(
          token.content.length,
          ...boundaries.filter((b) => b > pos).map((b) => b - offset),
        );
        const piece = token.content.slice(start, next);
        const cls = [inside ? `lean-mark ${inside.severity}` : "", isBracket ? "lean-bracket-match" : ""].filter(Boolean).join(" ");
        out.push(
          <span key={`${li}:${pos}`} style={token.color ? { color: token.color } : undefined} className={cls || undefined}>
            {piece}
          </span>,
        );
        start = next;
      }
      offset += token.content.length;
    }
    if (li < lines.length - 1) {
      out.push("\n");
      offset += 1;
    }
  });
  // A last empty line still takes its height, as in the textarea.
  if (text === "" || text.endsWith("\n")) out.push("\u200b");
  return <pre className="lean-highlight" aria-hidden>{out}</pre>;
}

function Status(props: { checking: boolean; problem: string | null; verdict: LeanVerdict | null; holds: boolean }) {
  const { checking, problem, verdict, holds } = props;
  const info = (
    <InfoButton title="Lean blocks">
      <p>
        Your computers verify Lean blocks with Lean and Mathlib, once Lean is set up on them (Settings → Lean): as you edit a block there,
        and by themselves when a block changed on another device. A phone shows what a computer found.
      </p>
      <p>A verdict holds for the source it was reached for, and for the blocks it imports as they were. Change either, and it shows as not verified until it's checked again.</p>
      <p>
        Name a block to use it from others: a block named <code>Peano</code> is imported with <code>import {LEAN_MODULE_ROOT}.Peano</code>, from any page.
      </p>
    </InfoButton>
  );
  if (checking) return <span className="lean-status checking">Checking…{info}</span>;
  if (problem) {
    return (
      <span className="lean-status problem" title={problem}>
        <button type="button" className="lean-link" onClick={() => go("/settings/lean")}>
          {problem.includes("set up") || problem.includes("installed") ? "Lean isn't set up here" : "Lean couldn't check it"}
        </button>
        {info}
      </span>
    );
  }
  if (!verdict || !holds) return <span className="lean-status none">Not verified{info}</span>;
  const errors = verdict.messages.filter((m) => m.severity === "error").length;
  const label = verdict.status === "verified" ? "✓ Verified" : verdict.status === "sorry" ? "Verified with sorry" : `${errors} ${errors === 1 ? "error" : "errors"}`;
  return (
    <span className={`lean-status ${verdict.status}`}>
      {label}
      <span className="lean-status-by">
        {" "}
        · {verdict.device}, {ago(verdict.checkedAt)}
      </span>
      {info}
    </span>
  );
}

// Spec: LEAN-1, LEAN-2, LEAN-3, LEAN-4, LEAN-5, LEAN-9, LEAN-10
export function LeanBlock(props: {
  editorId: string;
  name: string;
  source: string;
  editable: boolean;
  onChange: (changed: { name?: string; source?: string }) => void;
}) {
  const blockId = dbId(props.editorId);
  const computer = runsLean();
  const dark = useColorScheme() === "dark";
  const blockRef = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<LeanEditHistory>(new LeanEditHistory(props.source));
  const pendingSelRef = useRef<{ start: number; end: number } | null>(null);
  const [text, setText] = useState(props.source);
  const [name, setName] = useState(props.name);
  const [focused, setFocused] = useState(false);
  const [naming, setNaming] = useState(false);
  const [caret, setCaret] = useState<number | null>(null);
  const [selTick, setSelTick] = useState(0);

  // What arrives from elsewhere (sync) shows when it isn't being edited here.
  useEffect(() => {
    if (!focused) {
      historyRef.current.syncExternal(props.source);
      setText(props.source);
    }
  }, [props.source, focused]);
  useEffect(() => {
    if (!naming) setName(props.name);
  }, [props.name, naming]);

  // Apply programmatic cursor/selection updates right after React commits `value={text}`.
  useLayoutEffect(() => {
    const sel = pendingSelRef.current;
    const el = area.current;
    if (!sel || !el) return;
    pendingSelRef.current = null;
    el.setSelectionRange(sel.start, sel.end);
    setCaret(sel.start === sel.end ? sel.start : null);
  }, [text, selTick]);

  const [hl, setHl] = useState<LeanHighlighter | null>(null);
  useEffect(() => {
    let live = true;
    void leanHighlighter().then((h) => {
      if (live) setHl(h);
    });
    return () => {
      live = false;
    };
  }, []);

  // The stored verdict, and the book's named blocks (whom a name belongs to, and their hashes now).
  const version = useTablesVersion(LEAN_TABLES);
  const [stored, setStored] = useState<{ verdict: LeanVerdict | null; ids: Map<string, string>; hashes: Map<string, string> } | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.all([storedVerdict(blockId), leanIndex()]).then(([verdict, index]) => {
      if (live) setStored({ verdict, ...index });
    });
    return () => {
      live = false;
    };
  }, [blockId, version]);

  const [hash, setHash] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void leanHash(name, text).then((h) => {
      if (live) setHash(h);
    });
    return () => {
      live = false;
    };
  }, [name, text]);

  const verdict = stored?.verdict ?? null;
  const holds = verdict !== null && hash !== null && stored !== null && verdictHolds(verdict, hash, stored.hashes);

  // Spec: LEAN-3
  // On a computer: checked once typing pauses, whenever the verdict doesn't hold.
  const [checking, setChecking] = useState(false);
  // Spec: DIAG-1
  const [problem, setProblem] = useNotedProblem("lean");
  const loaded = stored !== null && hash !== null;
  useEffect(() => {
    if (!computer || !props.editable || !loaded || holds) return;
    const t = setTimeout(() => {
      setChecking(true);
      leanCheck(blockId, name, text)
        .then(() => setProblem(null))
        .catch((e: unknown) => setProblem(errorText(e)))
        .finally(() => setChecking(false));
    }, CHECK_AFTER_MS);
    return () => clearTimeout(t);
  }, [computer, props.editable, loaded, holds, blockId, name, text, setProblem]);

  // Spec: LEAN-4
  const [goals, setGoals] = useState<LeanGoals>(null);
  const goalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const askGoal = () => {
    const el = area.current;
    if (!computer || !props.editable || !el) return;
    if (goalTimer.current) clearTimeout(goalTimer.current);
    goalTimer.current = setTimeout(() => {
      const at = el.selectionStart;
      const before = el.value.slice(0, at);
      const line = before.split("\n").length - 1;
      const character = at - (before.lastIndexOf("\n") + 1);
      leanGoal(blockId, name, el.value, line, character)
        .then(setGoals)
        .catch(() => setGoals(null));
    }, GOAL_AFTER_MS);
  };
  useEffect(
    () => () => {
      if (goalTimer.current) clearTimeout(goalTimer.current);
    },
    [],
  );

  const applySelection = (start: number, end: number) => {
    pendingSelRef.current = { start, end };
    setSelTick((n) => n + 1);
  };

  const applySnapshot = (snap: TextSelection) => {
    applySelection(snap.start, snap.end);
    setText(snap.text);
    props.onChange({ source: snap.text });
    askGoal();
  };

  // Spec: LEAN-10
  const doUndo = () => {
    const prev = historyRef.current.undo();
    if (prev) applySnapshot(prev);
  };

  // Spec: LEAN-10
  const doRedo = () => {
    const next = historyRef.current.redo();
    if (next) applySnapshot(next);
  };

  const syncSelection = (el: HTMLTextAreaElement) => {
    if (el.value === historyRef.current.current().text) {
      historyRef.current.setSelection(el.selectionStart, el.selectionEnd);
    }
    setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : null);
    askGoal();
  };

  // Spec: LEAN-9, LEAN-10
  const onInput = (el: HTMLTextAreaElement) => {
    const raw: TextSelection = { text: el.value, start: el.selectionStart, end: el.selectionEnd };
    const prev = historyRef.current.current();
    const kind: EditKind =
      raw.text.length === prev.text.length + 1
        ? "type"
        : raw.text.length === prev.text.length - 1
          ? "delete"
          : "atomic";
    const hit = raw.start === raw.end ? abbreviationAt(raw.text, raw.start) : null;
    if (hit) {
      // Keep the raw typed state before expansion so one Ctrl+Z reverts the symbol back to `\name`.
      historyRef.current.push(raw, kind);
      const expandedText = raw.text.slice(0, hit.from) + hit.symbol + raw.text.slice(hit.to);
      const after = hit.from + hit.symbol.length + 1;
      const expanded: TextSelection = { text: expandedText, start: after, end: after };
      historyRef.current.push(expanded, "atomic");
      applySnapshot(expanded);
      return;
    }
    historyRef.current.push(raw, kind);
    setText(raw.text);
    setCaret(raw.start === raw.end ? raw.start : null);
    props.onChange({ source: raw.text });
    askGoal();
  };

  // Spec: LEAN-10
  // Attach native DOM listeners on the block container so events are handled
  // and stopped *before* bubbling to ProseMirror's native listeners on `.ProseMirror`
  // (React synthetic `onKeyDown` runs at `#root`, after ProseMirror has already acted).
  const suppressInputRef = useRef<{ type: "insertText" | "insertLineBreak"; data: string | null; at: number } | null>(null);
  const applyKeyInput = (input: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): boolean => {
    const el = area.current;
    if (!el || !props.editable) return false;
    const currentState: TextSelection = {
      text: el.value,
      start: el.selectionStart,
      end: el.selectionEnd,
    };
    historyRef.current.setSelection(currentState.start, currentState.end);
    const edit = applyLeanKeyEdit(currentState, input);
    if (!edit) return false;
    if (edit.beforeExpand) {
      historyRef.current.push(edit.beforeExpand, "type");
    }
    if (edit.changed) {
      historyRef.current.push(edit.next, "atomic");
      applySnapshot(edit.next);
    } else {
      historyRef.current.setSelection(edit.next.start, edit.next.end);
      applySelection(edit.next.start, edit.next.end);
      askGoal();
    }
    return true;
  };

  const handlersRef = useRef<{
    onKeyDown: (e: KeyboardEvent) => void;
    onKeyPress: (e: KeyboardEvent) => void;
    onKeyUp: () => void;
    onBeforeInput: (e: InputEvent) => void;
  }>({
    onKeyDown: () => undefined,
    onKeyPress: () => undefined,
    onKeyUp: () => undefined,
    onBeforeInput: () => undefined,
  });
  handlersRef.current = {
    onKeyDown: (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const lower = e.key.toLowerCase();
      // Let global Quick Open (Ctrl+K / Cmd+K without Shift) reach window.
      if (mod && !e.shiftKey && !e.altKey && lower === "k") return;
      e.stopPropagation();
      suppressInputRef.current = null;

      const el = area.current;
      if (!el || e.target !== el || !props.editable || e.isComposing) return;

      if (mod && !e.altKey && lower === "z") {
        e.preventDefault();
        if (e.shiftKey) doRedo();
        else doUndo();
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && lower === "y") {
        e.preventDefault();
        doRedo();
        return;
      }

      const handled = applyKeyInput({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
      });
      if (!handled) return;
      e.preventDefault();
      if (e.key === "Enter") {
        suppressInputRef.current = { type: "insertLineBreak", data: null, at: performance.now() };
      } else if (e.key.length === 1) {
        suppressInputRef.current = { type: "insertText", data: e.key, at: performance.now() };
      }
    },
    onKeyPress: (e: KeyboardEvent) => {
      e.stopPropagation();
      const sup = suppressInputRef.current;
      if (sup && performance.now() - sup.at < 80) {
        if ((sup.type === "insertLineBreak" && e.key === "Enter") || (sup.type === "insertText" && e.key === sup.data)) {
          e.preventDefault();
        }
      }
    },
    onKeyUp: () => {
      suppressInputRef.current = null;
    },
    onBeforeInput: (e: InputEvent) => {
      e.stopPropagation();
      if (!props.editable || e.target !== area.current) return;
      if (e.inputType === "historyUndo") {
        e.preventDefault();
        doUndo();
        return;
      }
      if (e.inputType === "historyRedo") {
        e.preventDefault();
        doRedo();
        return;
      }
      // Suppress stray follow-up beforeinput when keydown already handled this key.
      const sup = suppressInputRef.current;
      if (sup && performance.now() - sup.at < 80) {
        const matchesLineBreak =
          sup.type === "insertLineBreak" && (e.inputType === "insertLineBreak" || (e.inputType === "insertText" && e.data === "\n"));
        const matchesText = sup.type === "insertText" && e.inputType === "insertText" && e.data === sup.data;
        if (matchesLineBreak || matchesText) {
          suppressInputRef.current = null;
          e.preventDefault();
          return;
        }
      }
      suppressInputRef.current = null;
      // Fallback for soft keyboards / IMEs where keydown reports Unidentified.
      if (e.inputType === "insertLineBreak") {
        if (applyKeyInput({ key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })) {
          e.preventDefault();
        }
      } else if (e.inputType === "insertText" && e.data !== null && e.data.length === 1) {
        if (applyKeyInput({ key: e.data, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })) {
          e.preventDefault();
        }
      }
    },
  };

  useEffect(() => {
    const node = blockRef.current;
    if (!node) return;
    const onKeyDown = (e: KeyboardEvent) => handlersRef.current.onKeyDown(e);
    const onKeyPress = (e: KeyboardEvent) => handlersRef.current.onKeyPress(e);
    const onKeyUp = () => handlersRef.current.onKeyUp();
    const onBeforeInput = (e: InputEvent) => handlersRef.current.onBeforeInput(e);
    const stop = (e: Event) => e.stopPropagation();
    node.addEventListener("keydown", onKeyDown);
    node.addEventListener("keypress", onKeyPress);
    node.addEventListener("keyup", onKeyUp);
    node.addEventListener("beforeinput", onBeforeInput);
    node.addEventListener("paste", stop);
    node.addEventListener("cut", stop);
    node.addEventListener("copy", stop);
    return () => {
      node.removeEventListener("keydown", onKeyDown);
      node.removeEventListener("keypress", onKeyPress);
      node.removeEventListener("keyup", onKeyUp);
      node.removeEventListener("beforeinput", onBeforeInput);
      node.removeEventListener("paste", stop);
      node.removeEventListener("cut", stop);
      node.removeEventListener("copy", stop);
    };
  }, []);

  const messages = useMemo(() => (holds && verdict ? verdict.messages : []), [holds, verdict]);
  const marks = useMemo(() => marksOf(text, messages), [text, messages]);
  const brackets = useMemo(() => (focused && caret !== null ? matchingBrackets(text, caret) : null), [focused, text, caret]);
  const validName = name === "" || isModuleName(name);
  const owner = stored?.ids.get(name);
  const taken = name !== "" && owner !== undefined && owner !== blockId;

  return (
    <div ref={blockRef} className="lean-block" contentEditable={false}>
      <div className="lean-head">
        <span className="lean-badge">Lean</span>
        <label className={validName && !taken ? "lean-name" : "lean-name invalid"} title={taken ? `Another Lean block is ${LEAN_MODULE_ROOT}.${name}` : validName ? "" : "Letters, digits and _, in parts joined by dots"}>
          <span className="lean-root">{LEAN_MODULE_ROOT}.</span>
          <input
            value={name}
            placeholder="Name"
            aria-label="Module name"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            readOnly={!props.editable}
            onFocus={() => setNaming(true)}
            onBlur={() => setNaming(false)}
            onChange={(e) => {
              setName(e.target.value);
              props.onChange({ name: e.target.value });
            }}
          />
        </label>
        <Status checking={checking} problem={problem} verdict={verdict} holds={holds} />
      </div>
      <div className="lean-code">
        <Highlighted text={text} hl={hl} dark={dark} marks={marks} brackets={brackets} />
        <textarea
          ref={area}
          className="lean-input"
          value={text}
          readOnly={!props.editable}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          aria-label="Lean source"
          placeholder="theorem …"
          onChange={(e) => onInput(e.currentTarget)}
          onSelect={(e) => syncSelection(e.currentTarget)}
          onFocus={(e) => {
            setFocused(true);
            syncSelection(e.currentTarget);
          }}
          onBlur={() => {
            setFocused(false);
            setCaret(null);
            setGoals(null);
          }}
        />
      </div>
      {messages.length > 0 ? (
        <ol className="lean-messages" aria-label="What Lean said">
          {messages.map((m, i) => (
            <li key={i} className={`lean-message ${m.severity}`}>
              <span className="lean-message-line">{m.line + 1}</span>
              <pre>{m.text}</pre>
            </li>
          ))}
        </ol>
      ) : null}
      {focused && goals ? (
        <div className="lean-goals" aria-label="Proof state">
          {goals.goals.length > 0 ? goals.goals.map((g, i) => <pre key={i}>{g}</pre>) : null}
          {goals.term ? <pre className="lean-term">{goals.term}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}
