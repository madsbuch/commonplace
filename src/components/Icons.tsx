// The app's few icons: 20×20, drawn with the current colour.
import type { ReactNode } from "react";

function Icon(props: { children: ReactNode; size?: number }) {
  const s = props.size ?? 18;
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {props.children}
    </svg>
  );
}

export const BookIcon = () => (
  <Icon>
    <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z" />
    <path d="M4 20.5A2.5 2.5 0 0 0 6.5 23H20v-5" />
  </Icon>
);
export const LibraryIcon = () => (
  <Icon>
    <path d="M4 4h4v16H4zM10 4h4v16h-4z" />
    <path d="m16.5 5.2 3.8-1 3 15.5-3.8 1z" />
  </Icon>
);
export const ChatIcon = () => (
  <Icon>
    <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
  </Icon>
);
export const SyncIcon = () => (
  <Icon>
    <path d="M20 7a8 8 0 0 0-14.5 1M4 17a8 8 0 0 0 14.5-1" />
    <path d="M20 3v4h-4M4 21v-4h4" />
  </Icon>
);
export const CostIcon = () => (
  <Icon>
    <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
  </Icon>
);
export const KeyIcon = () => (
  <Icon>
    <circle cx="7.5" cy="15.5" r="4.5" />
    <path d="m10.7 12.3 9.8-9.8M17 6l3 3M14.5 8.5l2 2" />
  </Icon>
);
export const PulseIcon = () => (
  <Icon>
    <path d="M2 12h4l3-8 4 16 3-8h6" />
  </Icon>
);
export const UpdateIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 16V8" />
    <path d="m8.5 11.5 3.5-3.5 3.5 3.5" />
  </Icon>
);
export const LeanIcon = () => (
  <Icon>
    <path d="M6 4c2.5 0 3.6 1 4.6 3.2L18 20" />
    <path d="M11.4 9.6 6 20" />
  </Icon>
);
export const MicIcon = () => (
  <Icon>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" />
  </Icon>
);
export const DrawIcon = () => (
  <Icon>
    <path d="M4 20c3-1 4.5-4 7-4s2.5 3 5 3 3-2 4-3" />
    <path d="m14.5 4.5 3 3L10 15l-3.5.5.5-3.5z" />
  </Icon>
);
export const EraserIcon = () => (
  <Icon>
    <path d="M8 20h12" />
    <path d="M4.5 14.5 13 6a2 2 0 0 1 2.8 0l3.2 3.2a2 2 0 0 1 0 2.8L11 20H8l-3.5-3.5a1.4 1.4 0 0 1 0-2Z" />
  </Icon>
);
export const UndoIcon = () => (
  <Icon>
    <path d="M9 14 4 9l5-5" />
    <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
  </Icon>
);
export const RedoIcon = () => (
  <Icon>
    <path d="m15 14 5-5-5-5" />
    <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
  </Icon>
);
export const FullScreenIcon = () => (
  <Icon>
    <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
  </Icon>
);
export const HomeIcon = () => (
  <Icon>
    <path d="M4 10.5 12 4l8 6.5" />
    <path d="M6 9v10a1 1 0 0 0 1 1h3.5v-6h3v6H17a1 1 0 0 0 1-1V9" />
  </Icon>
);
export const PinIcon = () => (
  <Icon size={15}>
    <path d="M9 4h6l-1 5 3 3v2H7v-2l3-3z" />
    <path d="M12 14v6" />
  </Icon>
);
export const GripIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <circle cx="9" cy="6" r="1.6" />
    <circle cx="15" cy="6" r="1.6" />
    <circle cx="9" cy="12" r="1.6" />
    <circle cx="15" cy="12" r="1.6" />
    <circle cx="9" cy="18" r="1.6" />
    <circle cx="15" cy="18" r="1.6" />
  </svg>
);
export const HeadphonesIcon = () => (
  <Icon>
    <path d="M4 15v-3a8 8 0 0 1 16 0v3" />
    <path d="M4 15h3v6H5a1 1 0 0 1-1-1zM20 15h-3v6h2a1 1 0 0 0 1-1z" />
  </Icon>
);
export const PlayIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" />
  </svg>
);
export const PauseIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <rect x="6" y="4" width="4.5" height="16" rx="1" />
    <rect x="13.5" y="4" width="4.5" height="16" rx="1" />
  </svg>
);
export const SettingsIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
  </Icon>
);
export const SunIcon = () => (
  <Icon size={16}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </Icon>
);
export const MoonIcon = () => (
  <Icon size={16}>
    <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
  </Icon>
);
export const AutoIcon = () => (
  <Icon size={16}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none" />
  </Icon>
);
/** An e-reader: a tablet with lines of text on it. */
export const EinkIcon = () => (
  <Icon size={16}>
    <rect x="5" y="2.5" width="14" height="19" rx="2" />
    <path d="M8.5 7h7M8.5 10.5h7M8.5 14h4.5" />
  </Icon>
);
export const SearchIcon = () => (
  <Icon size={16}>
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.5-3.5" />
  </Icon>
);
export const SparkIcon = () => (
  <Icon size={18}>
    <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6" />
  </Icon>
);
// Spec: AUD-2
/** Listening from a section: a small play mark. */
export const ListenIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" />
  </svg>
);

/* Slash-menu block icons (all matching the 18×18, 1.7px stroke system). */

export const Heading1Icon = () => (
  <Icon>
    <path d="M4 6v12M12 6v12M4 12h8" />
    <path d="M17 10l2-2v10" />
  </Icon>
);
export const Heading2Icon = () => (
  <Icon>
    <path d="M3.5 6v12M11 6v12M3.5 12H11" />
    <path d="M15.5 10a2.5 2.5 0 0 1 5 0c0 2-5 4-5 8h5" />
  </Icon>
);
export const Heading3Icon = () => (
  <Icon>
    <path d="M3.5 6v12M11 6v12M3.5 12H11" />
    <path d="M15.5 9.5a2.3 2.3 0 0 1 4.5.7 2.2 2.2 0 0 1-2.2 2.3 2.4 2.4 0 0 1 2.4 2.5 2.5 2.5 0 0 1-4.7 1" />
  </Icon>
);
export const ParagraphIcon = () => (
  <Icon>
    <path d="M4 7h16M4 12h16M4 17h10" />
  </Icon>
);
export const BulletListIcon = () => (
  <Icon>
    <path d="M9 7h11M9 12h11M9 17h11" />
    <circle cx="4.5" cy="7" r="1" fill="currentColor" />
    <circle cx="4.5" cy="12" r="1" fill="currentColor" />
    <circle cx="4.5" cy="17" r="1" fill="currentColor" />
  </Icon>
);
export const NumberedListIcon = () => (
  <Icon>
    <path d="M10 7h10M10 12h10M10 17h10" />
    <path d="M4 6l1.5-1v4M4 11.5c.3-.5 1-.7 1.5-.3.6.4.4 1.2-.2 1.8L4 14.2h2M4 16.8c.5-.4 1.8-.4 1.8.6 0 .6-.6.8-1 .9.6.1 1.1.5 1.1 1 0 .9-1.3 1.1-1.9.6" />
  </Icon>
);
export const ChecklistIcon = () => (
  <Icon>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <path d="m8 12 2.7 2.7L16 9.3" />
  </Icon>
);
export const QuoteIcon = () => (
  <Icon>
    <path d="M5 6v12" strokeWidth={2.2} />
    <path d="M10 8h10M10 12h8M10 16h9" />
  </Icon>
);
export const StandoutIcon = () => (
  <Icon>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <path d="M12 9v3.5" />
    <circle cx="12" cy="15.5" r="0.6" fill="currentColor" />
  </Icon>
);
export const DisplayMathIcon = () => (
  <Icon>
    <path d="M18 5H7l6 7-6 7h11" />
  </Icon>
);
export const InlineMathIcon = () => (
  <Icon>
    <path d="M5 17 11 7M5 7l6 10" />
    <path d="M14.5 9.5a2 2 0 0 1 4 0c0 1.4-4 2.8-4 5h4" />
  </Icon>
);
export const CodeIcon = () => (
  <Icon>
    <path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5.5l-3 13" />
  </Icon>
);
export const SubpageIcon = () => (
  <Icon>
    <path d="M6 3.5h8l4 4V20.5H6z" />
    <path d="M14 3.5v4h4M9.5 12h5M9.5 15.5h3.5" />
  </Icon>
);
export const LinkItemIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="3.5" />
    <path d="M15.5 8.5v4.2a2.3 2.3 0 0 0 4.5.5 8 8 0 1 0-3.2 6.4" />
  </Icon>
);
export const ImageIcon = () => (
  <Icon>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <circle cx="9" cy="9.5" r="1.5" />
    <path d="m20.5 15-4.5-4.5-5.5 5.5-2.5-2.5-4.5 4.5" />
  </Icon>
);
export const TableIcon = () => (
  <Icon>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <path d="M3.5 9.5h17M3.5 14.5h17M9.5 4.5v15M15 4.5v15" />
  </Icon>
);
