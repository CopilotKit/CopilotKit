"use client";

import { createContext, useContext } from "react";
import type { ReactNode } from "react";

const FixturePreviewContext = createContext(false);

export function useFixturePreview() {
  return useContext(FixturePreviewContext);
}

export function FixturePreview({ children }: { children: ReactNode }) {
  return (
    <FixturePreviewContext.Provider value={true}>
      <div className="flex h-full w-full flex-col">
        <p className="shrink-0 border-b border-border bg-muted px-4 py-2 text-sm text-foreground">
          <strong>Fixture preview.</strong> This demo replays sample responses.
          Use a suggested prompt to try it.
        </p>
        <div className="min-h-0 flex-1">{children}</div>
      </div>
    </FixturePreviewContext.Provider>
  );
}
