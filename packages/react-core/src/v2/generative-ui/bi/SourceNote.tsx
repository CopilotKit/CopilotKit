import React from "react";
import type { z } from "zod";
import {
  FONT_WEIGHT,
  backgroundColor,
  safeHref,
  textColor,
  textFont,
} from "@copilotkit/shared/generative-ui";
import type { sourceNoteSchema } from "@copilotkit/shared/generative-ui";
import { SMALL_MUTED } from "./parts";

export type SourceNoteProps = Partial<z.output<typeof sourceNoteSchema>>;

/**
 * The line under an answer that says where its figures came from, what
 * dates and units they are in and what they are filtered to, with the query
 * behind "How this was calculated". A figure without its source and period
 * is a figure nobody can check.
 */
function hostOf(href: string) {
  try {
    return new URL(href).hostname || href;
  } catch {
    return href;
  }
}

export function SourceNote({
  source,
  url,
  dateRange,
  units,
  filters,
  asOf,
  sample,
  query,
}: SourceNoteProps) {
  const href = url ? safeHref(url) : undefined;
  // A link needs a name: without a source, the link's host names it.
  const named = source?.trim() || (href ? hostOf(href) : "");
  const parts: string[] = [];
  if (dateRange?.trim()) parts.push(dateRange.trim());
  if (units?.trim()) parts.push(units.trim());
  for (const filter of Array.isArray(filters) ? filters : []) {
    if (filter?.label && filter.value) {
      parts.push(`${filter.label}: ${filter.value}`);
    }
  }
  if (asOf?.trim()) parts.push(`As of ${asOf.trim()}`);
  return (
    <div data-bi="SourceNote" style={{ ...SMALL_MUTED, width: "100%" }}>
      <p style={{ margin: 0, display: "flex", flexWrap: "wrap", gap: 6 }}>
        <span>
          {"Source: "}
          {href ? (
            <a
              href={href}
              target="_blank"
              rel="noreferrer noopener"
              style={{ color: "inherit", textDecoration: "underline" }}
            >
              {named}
            </a>
          ) : (
            named
          )}
        </span>
        {parts.map((part, index) => (
          <span key={index}>
            <span aria-hidden="true">· </span>
            {part}
          </span>
        ))}
        {sample ? (
          <span
            data-bi-sample=""
            style={{
              padding: "0 6px",
              borderRadius: 9999,
              fontWeight: FONT_WEIGHT.medium,
              color: textColor("warning"),
              background: backgroundColor("warning"),
            }}
          >
            Sample data
          </span>
        ) : null}
      </p>
      {query?.trim() ? (
        <details style={{ marginTop: 4 }}>
          <summary style={{ cursor: "pointer" }}>
            How this was calculated
          </summary>
          <pre
            data-bi-query=""
            style={{
              margin: "6px 0 0",
              padding: 8,
              borderRadius: 6,
              overflowX: "auto",
              whiteSpace: "pre-wrap",
              ...textFont("xs"),
              fontFamily:
                "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
              color: textColor("default"),
              background: backgroundColor("surface-secondary"),
            }}
          >
            {query.trim()}
          </pre>
        </details>
      ) : null}
    </div>
  );
}
