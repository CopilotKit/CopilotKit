/**
 * Prod D0-gone predicate (spec §2.4) — a PURE fold over the per-cell `CellModel`
 * objects the shared `buildCellModel` fold produces (the SAME objects the
 * dashboard renders as DepthChips). There is NO standalone raw-DB re-derivation
 * here: "gone" is defined ENTIRELY in terms of `buildCellModel`'s outputs, so
 * the monitor's column verdict equals what the dashboard paints BY CONSTRUCTION.
 *
 * Two pure concerns live here, kept out of the monitor's stateful `tick()` so
 * they are unit-testable in isolation (spec §6.1):
 *
 *   1. `cellGone` / `columnGone` — the §2.4 predicate over `CellModel` fields.
 *   2. `wiredSupportedCells` — the per-slug (slug, featureId) enumeration the
 *      monitor runs `buildCellModel` over, derived from the SAME registry the
 *      dashboard's catalog is generated from (`showcase/scripts/generate-registry.ts`
 *      `determineCellStatus`), so the monitor evaluates the same wired+supported
 *      cell universe the dashboard's `page-stats` iterates.
 */

import type { CellModel } from "../../shared/cell-model/cell-model.js";

/**
 * The subset of `CellModel` the column-gone predicate reads. Declared as a
 * structural pick (not the whole `CellModel`) so the predicate is trivially
 * exercisable from a fixture without constructing a full model, and so a test
 * can assert these EXACT fields equal what `buildCellModel` produces (the §10.1
 * "no divergence" property).
 */
export interface CellGoneInput {
  achievedDepth: CellModel["achievedDepth"];
  chipColor: CellModel["chipColor"];
  isStaleCell: CellModel["isStaleCell"];
  surfaceState: CellModel["surfaceState"];
  blockedBy?: CellModel["blockedBy"];
}

/**
 * §2.4 per-cell "gone" verdict — the backend-gone signature a human reads as an
 * unavailable integration or a red-D0 cell:
 *
 *   achievedDepth === 0   — the ladder collapsed to the floor (no rung passed)
 *   blockedBy or red      — a shared check or the feature ran and failed, NOT
 *                           gray no-data/stale
 *   !isStaleCell          — fresh, not stale-by-age (a stale column is
 *                           inconclusive, handled by the producer-liveness gate)
 *   surfaceState ∉ { "unreachable", "pending" }
 *                         — the comm-error overlay is handled by the monitor's
 *                           §2.5 producer-liveness gate, NOT counted as spec-red
 *                           here (a `pending` teardown is not an outage; an
 *                           `unreachable` overlay is decided at the column/
 *                           producer level, never as a per-cell spec failure).
 */
export function cellGone(model: CellGoneInput): boolean {
  return (
    model.achievedDepth === 0 &&
    (model.blockedBy !== undefined || model.chipColor === "red") &&
    !model.isStaleCell &&
    model.surfaceState !== "unreachable" &&
    model.surfaceState !== "pending"
  );
}

/**
 * §5.2 per-cell "fresh-healthy" verdict — POSITIVE evidence that the backend
 * serves again: the D3 page and the D4 chat round-trip passed, NOT mere absence
 * of red.
 *
 *   achievedDepth >= 4     — the walk stops at the first rung that is not
 *                            fresh green, so depth 4 means that D3 and D4 both
 *                            passed and that no D1/D2 check failed
 *   !isStaleCell           — fresh evidence
 *   surfaceState ∉ { "unreachable", "pending" }
 *                          — no comm-error overlay masking the result
 *
 * The chip color is not part of the rule. D5/D6 judge one feature, so a feature
 * that is red, amber or not mapped to D5 does not hold a backend outage open.
 *
 * The KEY property (B-F1): a cell with missing or stale D3/D4 evidence is NEVER
 * `cellHealthy` — a gone column going to NO-DATA can no longer masquerade as
 * recovered.
 */
export function cellHealthy(model: CellGoneInput): boolean {
  return (
    model.achievedDepth >= 4 &&
    !model.isStaleCell &&
    model.surfaceState !== "unreachable" &&
    model.surfaceState !== "pending"
  );
}

/**
 * The single per-cell classification every monitor state derives from (the
 * structural lever, §2.3/§2.4/§5.2). A cell is EXACTLY one of:
 *   - `"gone"`    — `cellGone`: unavailable or red-D0 (backend gone).
 *   - `"healthy"` — `cellHealthy`: fresh D3 and D4 passes (backend serves).
 *   - `"unknown"` — EVERYTHING else: missing or stale evidence, a D3/D4
 *                   failure above the floor, or a comm-error overlay. UNKNOWN is
 *                   neither gone nor recovered; it is inconclusive and HOLDs.
 *
 * `cellGone` and `cellHealthy` are mutually exclusive by construction (one
 * needs depth 0, the other depth 4 or more), so the order here is only
 * for exhaustiveness — a cell can never satisfy both.
 */
export type CellVerdict = "gone" | "healthy" | "unknown";
export function classifyCell(model: CellGoneInput): CellVerdict {
  if (cellGone(model)) return "gone";
  if (cellHealthy(model)) return "healthy";
  return "unknown";
}

/**
 * §2.4 column-gone predicate: a column is fully gone ONLY when it has at least
 * one wired+supported cell AND every such cell classifies `"gone"`. Fails safe:
 * a zero-wired column, an all-gray/no-data column, or a stale column returns
 * `false` (those classify `"unknown"` — the producer-idle / no-data case,
 * handled by the §2.5 producer-liveness gate, never paged as an outage).
 */
export function columnGone(cells: readonly CellGoneInput[]): boolean {
  if (cells.length === 0) return false;
  return cells.every((c) => classifyCell(c) === "gone");
}

/**
 * §5.2 fresh-healthy predicate: a column is fresh-healthy (positive recovery
 * evidence) ONLY when it has ≥1 wired+supported cell AND every such cell
 * classifies `"healthy"` (fresh D3 and D4 passes). This
 * is the positive evidence a CLOSE/recovery requires (§2.5/§5.2 F1 hardening):
 * absence-of-gone is NOT recovery.
 *
 * B-F1: a column with ANY `"unknown"` cell (missing or stale D3/D4 evidence /
 * comm-error) is NOT fresh-healthy — it is inconclusive and HOLDs. In
 * particular a gone column that goes to NO-DATA classifies
 * every cell `"unknown"`, so it can no longer auto-recover; it stays open (or
 * SUSPENDED, per the producer-liveness gate).
 */
export function columnFreshHealthy(cells: readonly CellGoneInput[]): boolean {
  if (cells.length === 0) return false;
  return cells.every((c) => classifyCell(c) === "healthy");
}

// ───────────────────────────────────────────────────────────────────────
// Wired+supported cell enumeration (registry-derived)
// ───────────────────────────────────────────────────────────────────────

/**
 * One (slug, featureId) cell the monitor evaluates. Mirrors the dashboard
 * `page-stats` iteration: a `status === "wired"` catalog cell, evaluated with
 * `isSupported: true` (a wired cell can never also be unsupported — see
 * `computeHealthStats`).
 */
export interface WiredCell {
  slug: string;
  featureId: string;
}

/**
 * The minimal registry-integration shape the enumeration reads. Matches the
 * `integrations[]` entries in the generated `registry.json` (which the harness
 * runtime ships at `/app/data/registry.json`).
 */
export interface RegistryIntegration {
  slug: string;
  deployed?: boolean;
  features?: string[];
  not_supported_features?: string[];
  demos?: Array<{ id: string; route?: string }>;
}

/**
 * The minimal `registry.json` shape: the integrations list plus the
 * feature-registry feature ids (the cross-join axis the catalog is built over).
 */
export interface RegistryDoc {
  feature_registry?: {
    features?: Array<{ id: string; kind?: string }>;
  };
  integrations?: RegistryIntegration[];
}

/**
 * The `status === "wired"` classification, byte-for-byte the rule
 * `showcase/scripts/generate-registry.ts` `determineCellStatus` applies (which
 * is what the dashboard catalog — and therefore `page-stats` — enumerates over).
 * Pinned against the generator by `d0-gone-predicate.test.ts` so the monitor's
 * wired-cell universe cannot drift from the dashboard's.
 *
 *   unsupported — feature listed in `not_supported_features`
 *   unshipped   — feature not in `features`, OR no matching demo, OR a demo
 *                 with no route
 *   wired       — feature in `features` AND a matching demo WITH a route
 */
function isWiredCell(
  featureId: string,
  integration: RegistryIntegration,
): boolean {
  const notSupported = integration.not_supported_features ?? [];
  if (notSupported.includes(featureId)) return false;
  const features = integration.features ?? [];
  if (!features.includes(featureId)) return false;
  const demo = (integration.demos ?? []).find((d) => d.id === featureId);
  if (!demo) return false;
  return typeof demo.route === "string" && demo.route.length > 0;
}

/**
 * Enumerate the wired+supported (slug, featureId) cells for a registry doc,
 * grouped per slug. Cross-joins the feature-registry feature ids against every
 * integration (the same cross-join the catalog generator performs), keeping
 * only `wired` cells — EXCLUDING `docs-only` features (they have no route/probe
 * and are excluded from the catalog's wired/stub/unshipped/unsupported
 * accounting, so a slug's wired set matches the dashboard exactly).
 *
 * The result is keyed by slug; a slug with zero wired cells is present with an
 * empty array (the column-gone predicate fails safe on it).
 */
export function wiredSupportedCells(
  registry: RegistryDoc,
): Map<string, WiredCell[]> {
  const featureEntries = registry.feature_registry?.features ?? [];
  const featureIds = featureEntries
    .filter((f) => f.kind !== "docs-only")
    .map((f) => f.id);
  const byslug = new Map<string, WiredCell[]>();
  for (const integration of registry.integrations ?? []) {
    const cells: WiredCell[] = [];
    for (const featureId of featureIds) {
      if (isWiredCell(featureId, integration)) {
        cells.push({ slug: integration.slug, featureId });
      }
    }
    byslug.set(integration.slug, cells);
  }
  return byslug;
}
