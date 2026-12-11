/** Comet-style activity spinner used while a run is active. */
export function Spinner({ label = "Working" }: { label?: string }) {
  return (
    <svg
      className="spinner"
      viewBox="0 0 24 24"
      role="status"
      aria-label={label}
      focusable="false"
    >
      <circle className="spinner-track" cx="12" cy="12" r="9" />
      <circle className="spinner-tail" cx="12" cy="12" r="9" />
      <circle className="spinner-head" cx="12" cy="12" r="9" />
    </svg>
  );
}
