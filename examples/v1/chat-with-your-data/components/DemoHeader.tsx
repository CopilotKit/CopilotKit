// Shared header for the CopilotKit /examples demos. Copy this file verbatim
// into the demo's components folder; only the props differ per demo.

type DemoHeaderProps = {
  /** The demo's name, e.g. "Research Canvas". */
  title: string;
  /** One short sentence on what to try. Hidden below 640px. */
  description: string;
  /** GitHub URL of the demo's folder on main. */
  sourceHref: string;
  /** Optional controls rendered before the source link (e.g. a model picker). */
  children?: React.ReactNode;
};

export function DemoHeader({
  title,
  description,
  sourceHref,
  children,
}: DemoHeaderProps) {
  return (
    <header className="ck-glass relative z-10 flex h-14 shrink-0 items-center gap-4 px-4">
      <div className="flex min-w-0 flex-1 items-baseline gap-3">
        {/* From 640px up the description shows; it gives way before the title. */}
        <h1 className="truncate text-[18px] leading-5 font-light text-[var(--ck-text-primary)] sm:shrink-0">
          {title}
        </h1>
        <p className="hidden min-w-0 truncate text-sm text-[var(--ck-text-secondary)] sm:block">
          {description}
        </p>
      </div>
      {children}
      <a
        href={sourceHref}
        target="_blank"
        rel="noreferrer"
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--ck-radius-card)] px-3 text-sm font-medium text-[var(--ck-text-primary)] transition-colors hover:bg-[var(--ck-white-70)]"
      >
        View source
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M7 17 17 7" />
          <path d="M8 7h9v9" />
        </svg>
      </a>
    </header>
  );
}
