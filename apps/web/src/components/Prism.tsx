import { useId } from "react";

const symbols = {
  play: "M6.5 4.8a1.4 1.4 0 0 1 2.1-1.2l12 7.2a1.4 1.4 0 0 1 0 2.4l-12 7.2a1.4 1.4 0 0 1-2.1-1.2z",
  pause: "M6.5 4h2v16h-2z M15.5 4h2v16h-2z",
  film: "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2Z M7 3v18M17 3v18 M3 8h4M3 12h18M3 16h4M17 8h4M17 16h4",
  home: "M3 11 10.4 4a2.4 2.4 0 0 1 3.2 0l7.4 7v7a2.5 2.5 0 0 1-2.5 2.5H15V15a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v5.5H5.5A2.5 2.5 0 0 1 3 18z",
  cloud: "M7 19a5 5 0 0 1-1.3-9.8 6.7 6.7 0 0 1 13.1 1A4.5 4.5 0 0 1 17.5 19Z",
  transfer: "M7 21V3m-4 4 4-4 4 4m6-4v18m-4-4 4 4 4-4",
  settings:
    "M9.5 4 10 2.5h4l.7 2.4 2.5 1.4 2.4-.5 2 3.4-1.6 1.9v2.5l1.4 1.6-2 3.4-2.3-.5-2.5 1.4-.6 2h-4l-.6-2-2.5-1.4-2.3.5-2-3.4L4 13.6v-2.7L2.5 9.2l2-3.4 2.4.5L9.3 5Z M15.4 12a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 0 1 6.8 0Z",
  logout:
    "M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M10 12h11m-4.5-4.5L21 12l-4.5 4.5",
  hangup:
    "M2 12.1C3.8 9.4 7.1 8 12 8s8.2 1.4 10 4.1c.6 1 .3 2.3-.7 2.8l-3.1 1.4a1.7 1.7 0 0 1-2.4-1.2l-.5-2.3a14.9 14.9 0 0 0-6.6 0l-.5 2.3a1.7 1.7 0 0 1-2.4 1.2l-3.1-1.4c-1-.5-1.3-1.8-.7-2.8Z",
  upload: "M12 16V3m-5 5 5-5 5 5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3",
  download: "M12 3v13m-5-5 5 5 5-5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Zm-2.1 5.4 5 5",
  plus: "M12 4v16M4 12h16",
  x: "m5.5 5.5 13 13m0-13-13 13",
  trash:
    "M3 6h18M9 6V3h6v3M5.5 6l1 13a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2l1-13M10 10v7m4-7v7",
  subtitles:
    "M5 4.5h14q2.5 0 2.5 2.5v10q0 2.5-2.5 2.5H5q-2.5 0-2.5-2.5V7q0-2.5 2.5-2.5ZM6 11h3m3 0h6M6 15h7m3 0h2",
  refresh:
    "M20.5 9a9 9 0 0 0-15.4-3.1L3 8m0-5v5h5m-4.5 7a9 9 0 0 0 15.4 3.1L21 16m0 5v-5h-5",
  "chevron-up": "m5.5 15.5 6.5-7 6.5 7",
  "chevron-down": "m5.5 8.5 6.5 7 6.5-7",
  "chevron-right": "m9 5.5 6.5 6.5L9 18.5",
  "chevron-left": "m15 5.5-6.5 6.5 6.5 6.5",
  pin: "m14 3 7 7-2.4.4-4.4 4.4-.7 4-8.3-8.3 4-.7 4.4-4.4zM9 15l-6 6",
  user: "M16 7.5a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4.5 20.5c0-4.1 3.1-6.5 7.5-6.5s7.5 2.4 7.5 6.5",
  users:
    "M13.5 8a3.8 3.8 0 1 1-7.6 0 3.8 3.8 0 0 1 7.6 0ZM2.5 20c0-3.6 2.8-5.5 7.2-5.5s7.2 1.9 7.2 5.5M16.8 4.6a3.6 3.6 0 0 1 0 6.8M19 14.7c1.9 1 2.7 2.6 2.7 5.3",
  radio:
    "M14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM7.4 7.6a6.4 6.4 0 0 0 0 8.8m9.2-8.8a6.4 6.4 0 0 1 0 8.8M4.4 4.4a10.8 10.8 0 0 0 0 15.2M19.6 4.4a10.8 10.8 0 0 1 0 15.2",
  "arrow-right": "M4 12h16m-7-7 7 7-7 7",
  "arrow-left": "M20 12H4m7-7-7 7 7 7",
  check: "m4 12 5.5 5.5L20 6.5",
  list: "M4 6h.01M4 12h.01M4 18h.01M9 6h11M9 12h11M9 18h11",
  monitor: "M5 4h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM12 17v3m-4 1h8",
  tv: "M5 6h14q2 0 2 2v10q0 2-2 2H5q-2 0-2-2V8q0-2 2-2ZM9 2l3 4 4-4",
  folder:
    "M3 6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
  server:
    "M5 3.5h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2v-3q0-2 2-2ZM5 13.5h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2v-3q0-2 2-2ZM7 7h.2M7 17h.2",
  mic: "M8.5 6a3.5 3.5 0 0 1 7 0v5a3.5 3.5 0 0 1-7 0ZM5 11a7 7 0 0 0 14 0m-7 7v3.5",
  "mic-off":
    "M3 3l18 18M9 5a3.5 3.5 0 0 1 6.5 1v5M8.5 9v2a3.5 3.5 0 0 0 5.9 2.5M5 11a7 7 0 0 0 11.9 5M19 11a7 7 0 0 1-.6 2.8M12 18v3.5",
  volume: "M3 9h4l5-5v16l-5-5H3zM16 8a6 6 0 0 1 0 8m2.9-11a10 10 0 0 1 0 14",
  "volume-off": "M3 9h4l5-5v16l-5-5H3zM16 9l6 6m0-6-6 6",
  "headphones-off":
    "M3 3l18 18M8 4a9 9 0 0 1 13 8v4M5 6.5A9 9 0 0 0 3 12v5M3 14a2 2 0 0 1 2-2h2a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a3 3 0 0 1-3-3ZM16 16v4a1 1 0 0 0 1 1h1a3 3 0 0 0 2-.8M17 12h2a2 2 0 0 1 2 2",
  headphones:
    "M3 17v-5a9 9 0 1 1 18 0v5M3 14a2 2 0 0 1 2-2h2a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a3 3 0 0 1-3-3zm18 0a2 2 0 0 0-2-2h-2a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h1a3 3 0 0 0 3-3z",
  sliders:
    "M3 7h4m5 0h9M3 17h9m5 0h4M12 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM17 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z",
  activity: "M2 12h5l3-9 4 18 3-9h5",
  copy: "M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM5 16a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2",
  wifi: "M2 8a15.6 15.6 0 0 1 20 0M5.5 12a10 10 0 0 1 13 0m-9.5 4a4.5 4.5 0 0 1 6 0m-3 3h.01",
  info: "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM12 11v5.5m0-9h.01",
  waveform: "M3 10v4m4.5-8v12M12 2v20m4.5-15v10M21 9v6",
  "tab-audio":
    "M10 19V6l11-2v13M10 10l11-2M10 19c0 3.3-7 4.3-7 .9C3 17 10 16 10 19Zm11-2c0 3.3-7 4.3-7 .9 0-2.9 7-3.9 7-.9Z",
  keyboard:
    "M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15.5h8",
  pip: "M7.5 19H5a2.5 2.5 0 0 1-2.5-2.5v-10A2.5 2.5 0 0 1 5 4h14a2.5 2.5 0 0 1 2.5 2.5V9M12 12h8q1.5 0 1.5 1.5v5Q21.5 20 20 20h-8q-1.5 0-1.5-1.5v-5Q10.5 12 12 12Z",
  fullscreen:
    "M3 9V5a2 2 0 0 1 2-2h4m6 0h4a2 2 0 0 1 2 2v4m0 6v4a2 2 0 0 1-2 2h-4m-6 0H5a2 2 0 0 1-2-2v-4",
  minimize:
    "M3 9h4a2 2 0 0 0 2-2V3m6 0v4a2 2 0 0 0 2 2h4m0 6h-4a2 2 0 0 0-2 2v4m-6 0v-4a2 2 0 0 0-2-2H3",
  expand: "M14 3h7v7m0-7-7 7M3 14v7h7m-7 0 7-7",
  shrink: "M21 10h-7V3m0 7 7-7M10 21v-7H3m7 0-7 7",
  repeat:
    "m15 2 4 4-4 4M4 11V9a3 3 0 0 1 3-3h12M9 22l-4-4 4-4m11-1v2a3 3 0 0 1-3 3H5",
  rewind: "M12 5 3 12l9 7Zm9 0-9 7 9 7Z",
  forward: "M3 5l9 7-9 7Zm9 0 9 7-9 7Z",
  eye: "M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  "eye-off":
    "M3.2 3.2l17.6 17.6M6 6.9A17 17 0 0 0 2 12s3.6 7 10 7a10 10 0 0 0 5.4-1.6M9.3 5.4A10 10 0 0 1 12 5c6.4 0 10 7 10 7a16 16 0 0 1-2.5 3.6M9.9 9.9a3 3 0 0 0 4.2 4.2",
  dots: "M5 12h.1M12 12h.1M19 12h.1",
  more: "M5 12h.1M12 12h.1M19 12h.1",
  alert:
    "M10 4a2.3 2.3 0 0 1 4 0l8 14a2 2 0 0 1-1.8 3H3.8A2 2 0 0 1 2 18ZM12 9v4m0 3.5h.01",
  grid: "M3 4a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM14 4a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1ZM3 15a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM14 15a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1Z",
  lock: "M6.5 10h11q2 0 2 2v7q0 2-2 2h-11q-2 0-2-2v-7q0-2 2-2ZM7.5 10V7a4.5 4.5 0 0 1 9 0v3M12 14v3",
  help: "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM9 9a3 3 0 1 1 4.4 2.7q-1.4.7-1.4 2M12 17h.01",
  clock: "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM12 6.5V12l3.5 2.5",
  palette:
    "M12 3a9 9 0 1 0 0 18c2.8 0 1-3.3 3-4.8 1.7-1.3 6 .5 6-4.2a9 9 0 0 0-9-9ZM6.5 11.5h.1M9 7.5h.1M14 7h.1M17.5 10.5h.1",
} as const;

export type IconName = keyof typeof symbols;
export function Icon({
  name,
  size = 20,
  className,
}: {
  name: IconName;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={className ? `sw-icon ${className}` : "sw-icon"}
      aria-hidden="true"
      focusable="false"
      fill={name === "play" || name === "pause" ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={name === "more" || name === "dots" ? 3.4 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={symbols[name]} />
    </svg>
  );
}

/** Indeterminate waits only. The two reels never represent a percentage. */
export function FilmLeader() {
  return (
    <span className="sw-leader" aria-hidden="true">
      <i />
      <i />
    </span>
  );
}

export function Brand({
  compact = false,
  className = "",
}: {
  compact?: boolean;
  className?: string;
}) {
  const id = useId();
  return (
    <span className={`sw-brand ${className}`}>
      <svg
        className="sw-brand__mark"
        viewBox="0 0 44 44"
        width="38"
        height="38"
        fill="none"
        aria-hidden="true"
      >
        <defs>
          <linearGradient
            id={id}
            x1="4"
            y1="2"
            x2="31"
            y2="39"
            gradientUnits="userSpaceOnUse"
          >
            <stop stopColor="#edfff9" />
            <stop offset=".48" stopColor="#9bf4db" />
            <stop offset="1" stopColor="#62b8f7" />
          </linearGradient>
        </defs>
        <path
          d="M7.5 11.2C7.5 5.8 12.5 3 17 5.6L36.5 17c4 2.4 4 7.6 0 10L17 38.4c-4.5 2.6-9.5-.2-9.5-5.6V22.3c0-2 1.2-3.9 3-4.9l9.3-5.2"
          stroke={`url(#${id})`}
          strokeWidth="5.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M8 29.4l12.8-7.6c1.6-.9 3.5-.9 5.1 0l7.8 4.7"
          stroke="#e5fff7"
          strokeWidth="4.3"
          strokeLinecap="round"
        />
      </svg>
      <span className={compact ? "sr-only" : "sw-brand__name"}>
        SimpleWatch
      </span>
    </span>
  );
}
