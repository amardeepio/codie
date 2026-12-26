import type { ReactNode, SVGProps } from "react";

export type IconName =
  | "spark"
  | "folder"
  | "chevron-down"
  | "chevron-right"
  | "branch"
  | "search"
  | "plus"
  | "chat"
  | "gear"
  | "sliders"
  | "dots"
  | "shield"
  | "globe"
  | "mic"
  | "speaker"
  | "stop"
  | "at"
  | "terminal"
  | "flask"
  | "chart"
  | "close"
  | "arrow-up"
  | "check"
  | "refresh"
  | "file"
  | "edit"
  | "trash"
  | "download"
  | "layout"
  | "eye"
  | "eye-off"
  | "external"
  | "star"
  | "archive"
  | "cut"
  | "copy"
  | "paste"
  | "undo"
  | "redo"
  | "select-all";

const PATHS: Record<IconName, ReactNode> = {
  spark: (
    <path d="M12 3.5 14 9l5.5 2-5.5 2-2 5.5L10 13 4.5 11 10 9l2-5.5Z" />
  ),
  folder: (
    <path d="M3.5 7a2 2 0 0 1 2-2h3.2l1.8 2H18.5a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7Z" />
  ),
  "chevron-down": <path d="m6.5 9.5 5.5 5 5.5-5" />,
  "chevron-right": <path d="m9.5 6.5 5 5.5-5 5.5" />,
  branch: (
    <>
      <circle cx="6.5" cy="6" r="2.2" />
      <circle cx="6.5" cy="18" r="2.2" />
      <circle cx="17.5" cy="8" r="2.2" />
      <path d="M6.5 8.2v7.6M17.5 10.2c0 3.4-2.6 4.6-6.8 5.2" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.2" />
      <path d="m15.6 15.6 4.4 4.4" />
    </>
  ),
  plus: <path d="M12 5.5v13M5.5 12h13" />,
  chat: (
    <path d="M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5h-7l-4 3v-3H5A1.5 1.5 0 0 1 3.5 15V7A1.5 1.5 0 0 1 5 5.5Z" />
  ),
  gear: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3.5v2.2M12 18.3v2.2M20.5 12h-2.2M5.7 12H3.5M18 6l-1.6 1.6M7.6 16.4 6 18M18 18l-1.6-1.6M7.6 7.6 6 6" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="17" cy="17" r="2" />
    </>
  ),
  dots: (
    <>
      <circle cx="5.5" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.3" fill="currentColor" stroke="none" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3.5 5.5 6v5.4c0 4.2 2.7 7 6.5 8.6 3.8-1.6 6.5-4.4 6.5-8.6V6L12 3.5Z" />
      <path d="m9.2 11.8 2 2 3.6-3.8" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M4 12h16M12 4c2.2 2.2 3.3 5 3.3 8S14.2 17.8 12 20c-2.2-2.2-3.3-5-3.3-8S9.8 6.2 12 4Z" />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="3.5" width="6" height="10.5" rx="3" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5M9 20.5h6" />
    </>
  ),
  speaker: (
    <>
      <path d="M4 9.5h3.2L12 6v12l-4.8-3.5H4z" />
      <path d="M15.5 9.2a4 4 0 0 1 0 5.6M18 6.7a7.4 7.4 0 0 1 0 10.6" />
    </>
  ),
  stop: <rect x="7" y="7" width="10" height="10" rx="2" />,
  at: (
    <>
      <circle cx="12" cy="12" r="3.4" />
      <path d="M15.4 8.6v4.8c0 1.8 1 2.6 2.4 2.2 1.6-.5 2.4-2.1 2.4-4a8.2 8.2 0 1 0-3.4 6.7" />
    </>
  ),
  terminal: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2.4" />
      <path d="m7.5 10 2.6 2.4-2.6 2.4M12.5 15h4" />
    </>
  ),
  flask: (
    <>
      <path d="M9.5 3.5h5M10.5 3.5v5.2L5.7 17a2 2 0 0 0 1.7 3h9.2a2 2 0 0 0 1.7-3l-4.8-8.3V3.5" />
      <path d="M7.4 14.5h9.2" />
    </>
  ),
  chart: (
    <>
      <path d="M4 19.5h16" />
      <path d="M7 19.5v-6M12 19.5v-11M17 19.5v-8" />
    </>
  ),
  close: <path d="m6.5 6.5 11 11M17.5 6.5l-11 11" />,
  "arrow-up": <path d="M12 19V5.5M6.5 11 12 5.5 17.5 11" />,
  check: <path d="m5 12.5 4.6 4.5L19 7.5" />,
  refresh: (
    <>
      <path d="M20 12a8 8 0 1 1-2.5-5.8" />
      <path d="M20 4.5V9h-4.5" />
    </>
  ),
  file: (
    <>
      <path d="M6 3.5h7l5 5v12H6v-17Z" />
      <path d="M13 3.5V9h5" />
    </>
  ),
  edit: (
    <>
      <path d="M4.5 19.5h4L19 9a2.1 2.1 0 0 0-3-3L5.5 16.5l-1 3Z" />
      <path d="m14.5 7.5 2 2" />
    </>
  ),
  trash: (
    <>
      <path d="M4.5 6.5h15M9.5 6.5v-2h5v2" />
      <path d="M6.5 6.5 7.4 19.5h9.2l.9-13" />
      <path d="M10.2 10.5v6M13.8 10.5v6" />
    </>
  ),
  download: <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14" />,
  layout: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M14.5 4.5v15M14.5 13.5h6" />
    </>
  ),
  eye: (
    <>
      <path d="M3.5 12s3.2-5 8.5-5 8.5 5 8.5 5-3.2 5-8.5 5-8.5-5-8.5-5Z" />
      <circle cx="12" cy="12" r="2.4" />
    </>
  ),
  "eye-off": (
    <>
      <path d="M4.5 4.5l15 15" />
      <path d="M9.8 7.3A8.8 8.8 0 0 1 12 7c5.3 0 8.5 5 8.5 5a14 14 0 0 1-2.5 2.9" />
      <path d="M6.7 9.1A14 14 0 0 0 3.5 12s3.2 5 8.5 5c1 0 1.9-.2 2.7-.5" />
    </>
  ),
  external: (
    <>
      <path d="M14 4.5h5.5V10" />
      <path d="M19 5 11 13" />
      <path d="M18.5 14v4a1.5 1.5 0 0 1-1.5 1.5H5.5A1.5 1.5 0 0 1 4 18V6.5A1.5 1.5 0 0 1 5.5 5H10" />
    </>
  ),
  star: (
    <path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9L12 3.5Z" />
  ),
  archive: (
    <>
      <rect x="3.5" y="4.5" width="17" height="4" rx="1.2" />
      <path d="M5 8.5v9a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5v-9" />
      <path d="M10 12h4" />
    </>
  ),
  cut: (
    <>
      <circle cx="6.5" cy="7" r="2.5" />
      <circle cx="6.5" cy="17" r="2.5" />
      <path d="m8.5 8.5 10 7.5M8.5 15.5l10-7.5" />
    </>
  ),
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-6a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" />
    </>
  ),
  paste: (
    <>
      <rect x="5.5" y="5.5" width="13" height="15" rx="2" />
      <path d="M9 5.5V4.2a1.2 1.2 0 0 1 1.2-1.2h3.6A1.2 1.2 0 0 1 15 4.2v1.3M9 12h6M9 15.5h4" />
    </>
  ),
  undo: <path d="M9 7 4.5 11.5 9 16M5 11.5h9a5 5 0 0 1 5 5v1" />,
  redo: <path d="m15 7 4.5 4.5L15 16M19 11.5h-9a5 5 0 0 0-5 5v1" />,
  "select-all": (
    <>
      <path d="M5 8V5h3M16 5h3v3M19 16v3h-3M8 19H5v-3" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
    </>
  ),
};

interface IconProps extends Omit<SVGProps<SVGSVGElement>, "name"> {
  name: IconName;
  size?: number;
}

export function Icon({ name, size = 16, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {PATHS[name]}
    </svg>
  );
}
