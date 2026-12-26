import {
  BI_CATALOG_ID,
  biDeclarations,
  withComponents,
} from "@copilotkit/shared/generative-ui";
import { createGenerativeUI } from "../catalog";
import { standardUI } from "../standard";
import { Breakdown } from "./Breakdown";
import { DataTable } from "./DataTable";
import { DataView } from "./DataView";
import { Drivers } from "./Drivers";
import { FilterBar } from "./FilterBar";
import { GoalProgress } from "./GoalProgress";
import { KpiCard } from "./KpiCard";
import { Ranking } from "./Ranking";
import { SourceNote } from "./SourceNote";
import { TrendChart } from "./TrendChart";

export const biComponents = withComponents(biDeclarations, {
  KpiCard,
  FilterBar,
  SourceNote,
  Breakdown,
  TrendChart,
  Ranking,
  Drivers,
  GoalProgress,
  DataTable,
  DataView,
});

/**
 * Experimental. The business-intelligence catalog: the standard components,
 * plus ten for questions about the business. The number and its change
 * (`KpiCard`), how it moves over time (`TrendChart`), what is biggest
 * (`Ranking`), why it changed (`Drivers`), whether it is on track
 * (`GoalProgress`), how a total splits (`Breakdown`), the exact values
 * (`DataTable`, `DataView`), the filters of an answer (`FilterBar`) and where
 * its figures came from (`SourceNote`).
 *
 * Every BI component takes raw numbers from a query and works out every
 * change, share, total and rank itself, so the model never does arithmetic.
 *
 * @example
 * ```tsx
 * <CopilotKitProvider runtimeUrl="/api/copilotkit" generativeUI={{ ui: biUI }} />
 * ```
 */
export const biUI = createGenerativeUI({
  id: BI_CATALOG_ID,
  extends: [standardUI],
  components: biComponents,
});
