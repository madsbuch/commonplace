import { setThemePref, useThemePref, type ThemePref } from "../lib/theme";
import { AutoIcon, EinkIcon, MoonIcon, SunIcon } from "./Icons";

const CHOICES: { pref: ThemePref; label: string; icon: () => React.JSX.Element }[] = [
  { pref: "light", label: "Light", icon: SunIcon },
  { pref: "system", label: "Follow the system", icon: AutoIcon },
  { pref: "dark", label: "Dark", icon: MoonIcon },
  { pref: "eink", label: "E-ink", icon: EinkIcon },
];

// Spec: APP-4, APP-5, APP-19
/** Light, dark, e-ink, or as the system is; between light and dark the new theme grows out of the button pressed. */
export function ThemeSwitch() {
  const pref = useThemePref();
  return (
    <div className="theme-switch" role="radiogroup" aria-label="Theme">
      {CHOICES.map(({ pref: p, label, icon: I }) => (
        <button
          key={p}
          type="button"
          role="radio"
          aria-checked={pref === p}
          aria-label={label}
          title={label}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setThemePref(p, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
          }}
        >
          <I />
        </button>
      ))}
    </div>
  );
}
