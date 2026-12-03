"use client";

import type { ReactNode } from "react";

interface Tab {
  id: string;
  label: string;
  content: ReactNode;
}

interface TabsProps {
  tabs: Tab[];
  activeTab: string;
  onTabChange: (tabId: string) => void;
  wrapperClassName?: string;
  navClassName?: string;
  buttonClassName?: string;
  activeButtonClassName?: string;
  inactiveButtonClassName?: string;
  contentClassName?: string;
}

export function Tabs({
  tabs,
  activeTab,
  onTabChange,
  wrapperClassName = "flex h-full min-h-0 flex-col",
  navClassName = "px-4 pt-2",
  buttonClassName = "h-11 flex-1 border-b-2 text-sm font-medium transition-colors",
  activeButtonClassName = "border-[var(--ck-text-primary)] text-[var(--ck-text-primary)]",
  inactiveButtonClassName = "border-transparent text-[var(--ck-text-secondary)] hover:border-[var(--ck-grey-600)] hover:text-[var(--ck-text-primary)]",
  contentClassName = "min-h-0 flex-1 overflow-y-auto p-4",
}: TabsProps) {
  return (
    <div className={wrapperClassName}>
      <nav className={navClassName}>
        <div
          role="tablist"
          className="flex w-full border-b border-[var(--ck-border-container)]"
        >
          {tabs.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`tab-${id}`}
              aria-selected={activeTab === id}
              // Only the active tab's panel is in the page (the React Flow
              // visualizer can't measure itself inside a hidden panel), so
              // only the active tab points at one.
              aria-controls={activeTab === id ? `tabpanel-${id}` : undefined}
              onClick={() => onTabChange(id)}
              className={`${buttonClassName} -mb-px ${
                activeTab === id
                  ? activeButtonClassName
                  : inactiveButtonClassName
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </nav>
      <div
        role="tabpanel"
        id={`tabpanel-${activeTab}`}
        aria-labelledby={`tab-${activeTab}`}
        className={contentClassName}
      >
        {tabs.find((tab) => tab.id === activeTab)?.content}
      </div>
    </div>
  );
}
