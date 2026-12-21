import { Catalog } from "../../catalog/catalog";
import {
  BASIC_FUNCTIONS,
  BASIC_FUNCTIONS_V09,
  createBasicCatalogFunctions,
} from "../../functions/basic-functions";
import type { BasicFunctionOptions } from "../../functions/basic-functions";
import { BASIC_COMPONENTS, BASIC_COMPONENTS_V09 } from "./components";

/** The id of the A2UI 1.0 basic catalog. */
export const BASIC_CATALOG_ID =
  "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";

/** The id of the A2UI v0.9 basic catalog, as its catalog document names it. */
export const BASIC_CATALOG_ID_V09 =
  "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json";

/** The short v0.9 id that many v0.9 agents send in `createSurface`. */
export const BASIC_CATALOG_ID_V09_ALIAS =
  "https://a2ui.org/specification/v0_9/basic_catalog.json";

/** Every id that names a basic catalog, v1.0 first. */
export const BASIC_CATALOG_IDS: readonly string[] = [
  BASIC_CATALOG_ID,
  BASIC_CATALOG_ID_V09,
  BASIC_CATALOG_ID_V09_ALIAS,
];

/**
 * Creates the basic catalog: the 18 basic components and the basic
 * functions of one protocol version.
 *
 * @param options - `version` (`"v1.0"` by default) picks the component
 * schemas, the catalog id and the function set; `locale` sets the locale of
 * the format functions.
 * @example
 * ```ts
 * const catalog = createBasicCatalog({ locale: "de-DE" });
 * const v09 = createBasicCatalog({ version: "v0.9" });
 * ```
 */
export function createBasicCatalog(options: BasicFunctionOptions = {}) {
  const isV09 = options.version === "v0.9";
  return new Catalog(
    isV09 ? BASIC_CATALOG_ID_V09 : BASIC_CATALOG_ID,
    isV09 ? BASIC_COMPONENTS_V09 : BASIC_COMPONENTS,
    createBasicCatalogFunctions(options),
  );
}

/** The A2UI 1.0 basic catalog, with `en-US` formatting. */
export const basicCatalog = new Catalog(
  BASIC_CATALOG_ID,
  BASIC_COMPONENTS,
  BASIC_FUNCTIONS,
);

/** The A2UI v0.9 basic catalog, with `en-US` formatting. */
export const basicCatalogV09 = new Catalog(
  BASIC_CATALOG_ID_V09,
  BASIC_COMPONENTS_V09,
  BASIC_FUNCTIONS_V09,
);
