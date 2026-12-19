import { describe, expect, test } from "bun:test";
import { animates, resolveTheme, schemeOf } from "../src/lib/themeModel";

describe("themes", () => {
  // Spec: APP-4, APP-19
  test("following the system means e-ink on an e-ink device, else the system's light or dark", () => {
    expect(resolveTheme("system", { dark: false, eink: true })).toBe("eink");
    expect(resolveTheme("system", { dark: true, eink: true })).toBe("eink");
    expect(resolveTheme("system", { dark: true, eink: false })).toBe("dark");
    expect(resolveTheme("system", { dark: false, eink: false })).toBe("light");
  });

  // Spec: APP-4, APP-19
  test("a theme the author picks stands, e-ink anywhere and light or dark on an e-ink device", () => {
    expect(resolveTheme("eink", { dark: true, eink: false })).toBe("eink");
    expect(resolveTheme("light", { dark: false, eink: true })).toBe("light");
    expect(resolveTheme("dark", { dark: false, eink: true })).toBe("dark");
  });

  // Spec: APP-5
  test("only a change between light and dark animates, and not with reduced motion", () => {
    expect(animates("light", "dark", false)).toBe(true);
    expect(animates("dark", "light", true)).toBe(false);
    expect(animates("light", "eink", false)).toBe(false);
    expect(animates("eink", "dark", false)).toBe(false);
    expect(animates(null, "dark", false)).toBe(false);
    expect(animates("dark", "dark", false)).toBe(false);
  });

  test("e-ink draws Mantine and BlockNote as a light scheme", () => {
    expect(schemeOf("eink")).toBe("light");
    expect(schemeOf("dark")).toBe("dark");
  });
});
