// Spec: LEAN-9, LEAN-10
import { describe, expect, test } from "bun:test";
import { applyLeanKeyEdit, LeanEditHistory, matchingBrackets, type KeyInput, type TextSelection } from "../src/lib/leanEditor";

function key(
  k: string,
  mods: Partial<Pick<KeyInput, "ctrlKey" | "metaKey" | "shiftKey" | "altKey">> = {},
): KeyInput {
  return {
    key: k,
    ctrlKey: mods.ctrlKey ?? false,
    metaKey: mods.metaKey ?? false,
    shiftKey: mods.shiftKey ?? false,
    altKey: mods.altKey ?? false,
  };
}

describe("LeanEditHistory (Ctrl+Z / redo)", () => {
  test("coalesces contiguous word typing and breaks at word boundaries and timeouts", () => {
    const h = new LeanEditHistory("");
    let t = 1000;
    const typeChar = (ch: string) => {
      const cur = h.current();
      const text = cur.text.slice(0, cur.start) + ch + cur.text.slice(cur.end);
      const pos = cur.start + ch.length;
      h.push({ text, start: pos, end: pos }, "type", t);
      t += 50;
    };

    for (const ch of "def foo") typeChar(ch);
    expect(h.current()).toEqual({ text: "def foo", start: 7, end: 7 });

    // First undo removes "foo", second removes "def " back to initial "".
    expect(h.undo()).toEqual({ text: "def ", start: 4, end: 4 });
    expect(h.undo()).toEqual({ text: "", start: 0, end: 0 });
    expect(h.undo()).toBeNull();

    // Redo walks forward cleanly.
    expect(h.redo()).toEqual({ text: "def ", start: 4, end: 4 });
    expect(h.redo()).toEqual({ text: "def foo", start: 7, end: 7 });
    expect(h.redo()).toBeNull();

    // Typing after a pause (> 600ms) starts a new undo entry even mid-word.
    t += 800;
    typeChar("!");
    expect(h.current().text).toBe("def foo!");
    expect(h.undo()?.text).toBe("def foo");
  });

  test("preserves selection across wrap + undo + redo and truncates redo on new edit", () => {
    const h = new LeanEditHistory("def f := x + 1");
    h.setSelection(9, 14);
    const wrapped = applyLeanKeyEdit(h.current(), key("("));
    expect(wrapped?.next).toEqual({ text: "def f := (x + 1)", start: 10, end: 15 });
    if (!wrapped) throw new Error("expected wrap edit");
    h.push(wrapped.next, "atomic", 100);

    // Undo restores the unwrapped text with "x + 1" still selected.
    expect(h.undo()).toEqual({ text: "def f := x + 1", start: 9, end: 14 });
    expect(h.canRedo()).toBe(true);

    // A new edit clears the redo branch.
    const bracketed = applyLeanKeyEdit(h.current(), key("["));
    if (!bracketed) throw new Error("expected bracket wrap");
    h.push(bracketed.next, "atomic", 200);
    expect(h.canRedo()).toBe(false);
    expect(h.current()).toEqual({ text: "def f := [x + 1]", start: 10, end: 15 });
  });

  test("syncExternal records remote changes without clobbering history", () => {
    const h = new LeanEditHistory("a");
    h.push({ text: "ab", start: 2, end: 2 }, "type", 100);
    h.syncExternal("ab");
    expect(h.undo()?.text).toBe("a");
    h.syncExternal("remote");
    expect(h.current().text).toBe("remote");
    expect(h.undo()?.text).toBe("a");
  });
});

describe("Selection wrapping and matching pairs", () => {
  test("wraps selected text with (, [, {, \", ⟨, « and keeps inner text selected", () => {
    const base: TextSelection = { text: "def f := x + 1", start: 9, end: 14 };
    expect(applyLeanKeyEdit(base, key("("))?.next).toEqual({ text: "def f := (x + 1)", start: 10, end: 15 });
    expect(applyLeanKeyEdit(base, key("["))?.next).toEqual({ text: "def f := [x + 1]", start: 10, end: 15 });
    expect(applyLeanKeyEdit(base, key("{"))?.next).toEqual({ text: "def f := {x + 1}", start: 10, end: 15 });
    expect(applyLeanKeyEdit(base, key('"'))?.next).toEqual({ text: 'def f := "x + 1"', start: 10, end: 15 });
    expect(applyLeanKeyEdit(base, key("⟨"))?.next).toEqual({ text: "def f := ⟨x + 1⟩", start: 10, end: 15 });
    expect(applyLeanKeyEdit(base, key("«"))?.next).toEqual({ text: "def f := «x + 1»", start: 10, end: 15 });

    // Supports Nordic/European keyboards where Alt / AltGr produces { and [.
    expect(applyLeanKeyEdit(base, key("{", { altKey: true }))?.next).toEqual({
      text: "def f := {x + 1}",
      start: 10,
      end: 15,
    });
    expect(applyLeanKeyEdit(base, key("[", { ctrlKey: true, altKey: true }))?.next).toEqual({
      text: "def f := [x + 1]",
      start: 10,
      end: 15,
    });
  });

  test("auto-closes pairs when followed by whitespace, EOF, or closing delimiters, not before words", () => {
    expect(applyLeanKeyEdit({ text: "f ", start: 2, end: 2 }, key("("))?.next).toEqual({
      text: "f ()",
      start: 3,
      end: 3,
    });
    expect(applyLeanKeyEdit({ text: "f ()", start: 3, end: 3 }, key("["))?.next).toEqual({
      text: "f ([])",
      start: 4,
      end: 4,
    });
    // Does not auto-close directly before an existing word.
    expect(applyLeanKeyEdit({ text: "foo", start: 0, end: 0 }, key("("))).toBeNull();
    // Never auto-closes single quotes (Lean primes like h') or backticks (`Nat.add).
    expect(applyLeanKeyEdit({ text: "h", start: 1, end: 1 }, key("'"))).toBeNull();
    expect(applyLeanKeyEdit({ text: "", start: 0, end: 0 }, key("`"))).toBeNull();
    // Does not auto-close escaped quotes or quotes right after an identifier.
    expect(applyLeanKeyEdit({ text: "\\", start: 1, end: 1 }, key('"'))).toBeNull();
    expect(applyLeanKeyEdit({ text: "x", start: 1, end: 1 }, key('"'))).toBeNull();
  });

  test("skips over existing closing delimiters and expands Lean backslash abbreviations first", () => {
    // Plain skip-over
    const skip = applyLeanKeyEdit({ text: "(x)", start: 2, end: 2 }, key(")"));
    expect(skip).toEqual({ next: { text: "(x)", start: 3, end: 3 }, changed: false });

    // Typing `)` after `\N` inside auto-closed `(n : \N|)` expands `\N` -> `ℕ` and steps past `)`!
    const expanded = applyLeanKeyEdit({ text: "theorem t (n : \\N)", start: 17, end: 17 }, key(")"));
    expect(expanded?.changed).toBe(true);
    expect(expanded?.beforeExpand).toEqual({ text: "theorem t (n : \\N)", start: 17, end: 17 });
    expect(expanded?.next).toEqual({ text: "theorem t (n : ℕ)", start: 17, end: 17 });
  });

  test("smart Backspace deletes both characters of an empty pair", () => {
    const res = applyLeanKeyEdit({ text: "f ()", start: 3, end: 3 }, key("Backspace"));
    expect(res).toEqual({ next: { text: "f ", start: 2, end: 2 }, changed: true });

    // Non-empty pair falls through to browser default Backspace.
    expect(applyLeanKeyEdit({ text: "f (x)", start: 4, end: 4 }, key("Backspace"))).toBeNull();
  });
});

describe("Indentation, Enter, comments, and line operations", () => {
  test("Tab and Shift+Tab indent and outdent single and multiple lines", () => {
    expect(applyLeanKeyEdit({ text: "simp", start: 0, end: 0 }, key("Tab"))?.next).toEqual({
      text: "  simp",
      start: 2,
      end: 2,
    });

    const multi: TextSelection = { text: "intro h\nexact h", start: 0, end: 15 };
    const indented = applyLeanKeyEdit(multi, key("Tab"))?.next;
    expect(indented).toEqual({ text: "  intro h\n  exact h", start: 2, end: 19 });
    if (!indented) throw new Error("expected indent");
    const outdented = applyLeanKeyEdit(indented, key("Tab", { shiftKey: true }))?.next;
    expect(outdented).toEqual({ text: "intro h\nexact h", start: 0, end: 15 });
  });

  test("Enter preserves indentation, indents after Lean block openers, and expands between brackets", () => {
    expect(applyLeanKeyEdit({ text: "  exact h", start: 9, end: 9 }, key("Enter"))?.next).toEqual({
      text: "  exact h\n  ",
      start: 12,
      end: 12,
    });
    expect(applyLeanKeyEdit({ text: "theorem t : True := by", start: 22, end: 22 }, key("Enter"))?.next).toEqual({
      text: "theorem t : True := by\n  ",
      start: 25,
      end: 25,
    });
    // Expands abbreviation before Enter too.
    const abbrEnter = applyLeanKeyEdit({ text: "def x : \\N", start: 10, end: 10 }, key("Enter"));
    expect(abbrEnter?.next).toEqual({ text: "def x : ℕ\n", start: 10, end: 10 });
    // Expands empty braces cleanly across three lines.
    expect(applyLeanKeyEdit({ text: "  {}", start: 3, end: 3 }, key("Enter"))?.next).toEqual({
      text: "  {\n    \n  }",
      start: 8,
      end: 8,
    });
  });

  test("Mod+/ toggles Lean -- comments on one or multiple lines", () => {
    const s1: TextSelection = { text: "  intro h\n  exact h", start: 3, end: 16 };
    const commented = applyLeanKeyEdit(s1, key("/", { ctrlKey: true }))?.next;
    expect(commented?.text).toBe("  -- intro h\n  -- exact h");
    if (!commented) throw new Error("expected commented");
    const uncommented = applyLeanKeyEdit(commented, key("/", { ctrlKey: true }))?.next;
    expect(uncommented?.text).toBe("  intro h\n  exact h");
  });

  test("Alt+Up/Down moves lines, Shift+Alt+Up/Down duplicates, Mod+Shift+K deletes, Mod+D selects word, Home toggles indent", () => {
    const src: TextSelection = { text: "a\nb\nc", start: 2, end: 3 };
    expect(applyLeanKeyEdit(src, key("ArrowUp", { altKey: true }))?.next).toEqual({ text: "b\na\nc", start: 0, end: 1 });
    expect(applyLeanKeyEdit(src, key("ArrowDown", { altKey: true }))?.next).toEqual({ text: "a\nc\nb", start: 4, end: 5 });
    expect(applyLeanKeyEdit(src, key("ArrowDown", { altKey: true, shiftKey: true }))?.next).toEqual({
      text: "a\nb\nb\nc",
      start: 4,
      end: 5,
    });
    expect(applyLeanKeyEdit(src, key("k", { ctrlKey: true, shiftKey: true }))?.next).toEqual({
      text: "a\nc",
      start: 2,
      end: 2,
    });

    // Mod+D selects Lean identifier including prime suffix
    expect(applyLeanKeyEdit({ text: "exact h' + 1", start: 7, end: 7 }, key("d", { ctrlKey: true }))?.next).toEqual({
      text: "exact h' + 1",
      start: 6,
      end: 8,
    });

    // Smart Home toggles between first non-whitespace and column 0
    expect(applyLeanKeyEdit({ text: "  simp", start: 5, end: 5 }, key("Home"))?.next).toEqual({
      text: "  simp",
      start: 2,
      end: 2,
    });
    expect(applyLeanKeyEdit({ text: "  simp", start: 2, end: 2 }, key("Home"))?.next).toEqual({
      text: "  simp",
      start: 0,
      end: 0,
    });
  });
});

describe("matchingBrackets", () => {
  test("matches nested brackets while ignoring Lean comments and strings", () => {
    const code = 'def f (a : (ℕ × ℕ)) := "(not a paren)" -- )\n/- nested /- ) -/ -/ + ⟨a.1, a.2⟩';
    expect(matchingBrackets(code, 7)).toEqual([6, 18]);
    expect(matchingBrackets(code, 12)).toEqual([11, 17]);
    expect(matchingBrackets(code, 19)).toEqual([6, 18]);
    // Inside string literal: ignored
    expect(matchingBrackets(code, 25)).toBeNull();
    // Angle brackets ⟨...⟩
    const openAngle = code.indexOf("⟨");
    const closeAngle = code.indexOf("⟩");
    expect(matchingBrackets(code, openAngle + 1)).toEqual([openAngle, closeAngle]);
  });
});
