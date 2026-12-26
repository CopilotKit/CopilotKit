import React, { useEffect, useMemo, useState } from "react";
import type { z } from "zod";
import {
  FONT_WEIGHT,
  backgroundColor,
  borderColor,
  formatFigure,
  parseDay,
  textColor,
  textFont,
} from "@copilotkit/shared/generative-ui";
import type {
  dataTableColumnSchema,
  dataTableSchema,
  rowSelectArgs,
} from "@copilotkit/shared/generative-ui";
import {
  FRAME,
  FocusRing,
  Heading,
  NUMERIC,
  SMALL_MUTED,
  rowsOf,
} from "./parts";
import type { Row } from "./parts";

export type DataTableProps = Partial<z.output<typeof dataTableSchema>> & {
  onRowSelect?: (args: z.input<typeof rowSelectArgs>) => Promise<unknown>;
};

type Column = z.output<typeof dataTableColumnSchema> & {
  format: NonNullable<z.output<typeof dataTableColumnSchema>["format"]>;
};

/** The columns: the given ones, else every field of the first row. */
export function columnsOf(props: DataTableProps, rows: Row[]): Column[] {
  const given = Array.isArray(props.columns) ? props.columns : [];
  const list =
    given.length > 0
      ? given.filter((column) => typeof column?.key === "string")
      : Object.keys(rows[0] ?? {}).map(
          (key): z.output<typeof dataTableColumnSchema> => ({ key }),
        );
  return list.map((column) => ({
    ...column,
    format:
      column.format ??
      (rows.some((row) => typeof row[column.key] === "number")
        ? "number"
        : "text"),
  }));
}

/** A cell as text. */
export function cellText(value: unknown, column: Column) {
  if (value === undefined || value === null) return "";
  if (column.format === "date") {
    const day = parseDay(value);
    return day
      ? new Intl.DateTimeFormat(undefined, {
          year: "numeric",
          month: "short",
          day: "numeric",
        }).format(day)
      : String(value);
  }
  if (column.format === "text") return String(value);
  return formatFigure(value, {
    format: column.format,
    currency: column.currency,
    unit: column.unit,
  });
}

function isNumeric(column: Column) {
  return (
    column.format === "number" ||
    column.format === "currency" ||
    column.format === "percent"
  );
}

/** The value a cell sorts by: numbers as numbers, days as times, text without case. */
function sortKey(value: unknown, column: Column): number | string {
  if (typeof value === "number") return value;
  if (column.format === "date")
    return parseDay(value)?.getTime() ?? String(value ?? "");
  return String(value ?? "").toLowerCase();
}

/**
 * Empty cells last, numbers before text, then numbers by size and text in
 * the reader's order. Comparing a number with text as text would break the
 * order: 2 < 10 < "15" < 2.
 */
function compare(a: number | string, b: number | string) {
  if (a === "" && b !== "") return 1;
  if (b === "" && a !== "") return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "number") return -1;
  if (typeof b === "number") return 1;
  return a.localeCompare(b);
}

/**
 * A CSV field, quoted when it holds a comma, a quote or a line break. Text
 * that a spreadsheet would run as a formula (=, +, -, @, their full-width
 * forms, or a tab, carriage return or line feed first) gets a leading
 * apostrophe, since the rows come from a query and the headers from the
 * model. Numbers, and text that is only a number such as "-12.5", stay
 * numbers.
 */
function escapeCsv(value: unknown) {
  let text = value === undefined || value === null ? "" : String(value);
  if (
    typeof value !== "number" &&
    /^[=+\-@\t\r\n＝＋－＠]/.test(text) &&
    !/^[+-]?\d+(\.\d+)?$/.test(text)
  ) {
    text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The table as CSV: the headers, then each row's raw values. */
export function toCsv(rows: Row[], columns: Column[]) {
  const escape = escapeCsv;
  return [
    columns.map((column) => escape(column.label ?? column.key)).join(","),
    ...rows.map((row) =>
      columns.map((column) => escape(row[column.key])).join(","),
    ),
  ].join("\n");
}

/** The sums of the number columns, for the Total row. */
export function totalsOf(rows: Row[], columns: Column[]) {
  const totals: Record<string, number> = {};
  for (const column of columns) {
    if (column.format !== "number" && column.format !== "currency") continue;
    totals[column.key] = rows.reduce(
      (sum, row) =>
        sum +
        (typeof row[column.key] === "number" ? (row[column.key] as number) : 0),
      0,
    );
  }
  return totals;
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

const CELL = {
  padding: "6px 8px",
  borderBottom: `1px solid ${borderColor("subtle")}`,
};

/**
 * Query rows as a table: formatted columns the user sorts by clicking a
 * header, pages, an optional Total row summed here, and a CSV download of
 * the raw values.
 */
export function DataTable(props: DataTableProps) {
  const rows = useMemo(() => rowsOf(props.data), [props.data]);
  const columns = columnsOf(props, rows);
  const [sort, setSort] = useState<
    { key: string; direction: "asc" | "desc" } | undefined
  >(
    props.sortBy
      ? { key: props.sortBy.key, direction: props.sortBy.direction ?? "desc" }
      : undefined,
  );
  // Only a new sortBy from the model resets the user's sort.
  const sortKeyGiven = JSON.stringify(props.sortBy ?? null);
  useEffect(() => {
    const given = JSON.parse(sortKeyGiven) as DataTableProps["sortBy"] | null;
    if (given)
      setSort({ key: given.key, direction: given.direction ?? "desc" });
  }, [sortKeyGiven]);
  const [page, setPage] = useState(0);
  // At least one row a page: 0.5 must not round down to an empty page.
  const pageSize =
    props.pageSize !== undefined && props.pageSize > 0
      ? Math.max(1, Math.floor(props.pageSize))
      : 10;
  const sorted = useMemo(() => {
    if (!sort) return rows;
    const column = columns.find((entry) => entry.key === sort.key);
    if (!column) return rows;
    const sign = sort.direction === "asc" ? 1 : -1;
    return [...rows].sort(
      (a, b) =>
        sign *
        compare(sortKey(a[column.key], column), sortKey(b[column.key], column)),
    );
  }, [rows, sort, columns]);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(page, pages - 1);
  const shown = sorted.slice(current * pageSize, (current + 1) * pageSize);
  const totals = props.totals ? totalsOf(rows, columns) : undefined;
  const select = props.onRowSelect;
  const button = {
    font: "inherit",
    ...textFont("xs"),
    padding: "2px 8px",
    borderRadius: 6,
    border: `1px solid ${borderColor("default")}`,
    background: "transparent",
    color: textColor("default"),
    cursor: "pointer",
  };
  return (
    <div data-bi="DataTable" style={FRAME}>
      <FocusRing />
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Heading>{props.title}</Heading>
        <button
          type="button"
          data-bi-csv=""
          style={button}
          onClick={() =>
            download(
              `${(props.title ?? "table").replace(/[^\w-]+/g, "-")}.csv`,
              toCsv(sorted, columns),
            )
          }
        >
          Download CSV
        </button>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table
          aria-label={props.title}
          style={{
            width: "100%",
            borderCollapse: "collapse",
            ...textFont("sm"),
          }}
        >
          <thead>
            <tr>
              {columns.map((column) => {
                const active = sort?.key === column.key;
                return (
                  <th
                    key={column.key}
                    scope="col"
                    aria-sort={
                      active
                        ? sort.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                    style={{
                      ...CELL,
                      textAlign: isNumeric(column) ? "end" : "start",
                      fontWeight: FONT_WEIGHT.medium,
                      color: textColor("secondary"),
                      borderBottom: `1px solid ${borderColor("default")}`,
                      whiteSpace: "nowrap",
                    }}
                  >
                    <button
                      type="button"
                      data-bi-press=""
                      onClick={() => {
                        setSort({
                          key: column.key,
                          direction:
                            active && sort.direction === "desc"
                              ? "asc"
                              : "desc",
                        });
                        setPage(0);
                      }}
                      style={{ all: "unset", cursor: "pointer" }}
                    >
                      {column.label ?? column.key}
                      {active ? (sort.direction === "asc" ? " ↑" : " ↓") : ""}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, index) => (
              <tr
                key={index}
                data-bi-row=""
                onClick={select ? () => void select({ row }) : undefined}
                style={select ? { cursor: "pointer" } : undefined}
              >
                {columns.map((column, at) => {
                  const text = cellText(row[column.key], column);
                  return (
                    <td
                      key={column.key}
                      style={{
                        ...CELL,
                        ...(isNumeric(column) ? NUMERIC : {}),
                        textAlign: isNumeric(column) ? "end" : "start",
                        whiteSpace:
                          isNumeric(column) || column.format === "date"
                            ? "nowrap"
                            : undefined,
                        color: textColor("default"),
                      }}
                    >
                      {select && at === 0 ? (
                        // A row is not a tab stop, so the first cell is a
                        // button that opens it from the keyboard. The click
                        // stops here, or the row would open it twice.
                        <button
                          type="button"
                          data-bi-press=""
                          aria-label={text ? undefined : "Open row"}
                          onClick={(event) => {
                            event.stopPropagation();
                            void select({ row });
                          }}
                          style={{ all: "unset", cursor: "pointer" }}
                        >
                          {text}
                        </button>
                      ) : (
                        text
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          {totals ? (
            <tfoot>
              <tr data-bi-total="">
                {columns.map((column, index) => (
                  <td
                    key={column.key}
                    style={{
                      ...CELL,
                      ...NUMERIC,
                      fontWeight: FONT_WEIGHT.semibold,
                      textAlign: isNumeric(column) ? "end" : "start",
                      background: backgroundColor("surface-secondary"),
                    }}
                  >
                    {Object.prototype.hasOwnProperty.call(totals, column.key)
                      ? cellText(totals[column.key], column)
                      : index === 0
                        ? "Total"
                        : ""}
                  </td>
                ))}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
      {pages > 1 ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            justifyContent: "flex-end",
          }}
        >
          <span style={SMALL_MUTED}>
            {current * pageSize + 1}–
            {Math.min(sorted.length, (current + 1) * pageSize)} of{" "}
            {sorted.length}
          </span>
          <button
            type="button"
            style={button}
            disabled={current === 0}
            onClick={() => setPage(current - 1)}
          >
            Previous
          </button>
          <button
            type="button"
            style={button}
            disabled={current >= pages - 1}
            onClick={() => setPage(current + 1)}
          >
            Next
          </button>
        </div>
      ) : null}
    </div>
  );
}
