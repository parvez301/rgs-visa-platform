import {
  COUNTRY_PRODUCTS,
  CountryConfigEntrySchema,
  UnknownCountryProductError,
  countryProductFromEntry,
  requiredDocumentsFromLegacyDocTypes,
  type CountryConfigEntry,
  type CountryProduct,
  type DocType,
} from "@rgs/shared";
import type { AppContext } from "../lib/context";
import { logActivity } from "../lib/context";
import { badRequest } from "../lib/errors";
import {
  listCountryProductsPostgres,
  seedCountryProductsPostgres,
  upsertCountryProductPostgres,
} from "./configCountryProductsPostgres";
import { stampEmptyChecklistsForCountry } from "./crm/caseDocumentChecklist";
import { requireSql } from "./crm/postgresClient";

/**
 * Rows written before `requiredDocuments` existed carry `docsRequired` (portal
 * DocTypes) instead. Read such a row as if it had been migrated: one
 * checklist line per legacy DocType. A row that already has a non-empty `requiredDocuments` wins,
 * and the legacy/read-time-only attributes are dropped either way so they never
 * reach the schema or the response.
 */
export function coerceLegacyCountryProduct(raw: Record<string, unknown>): unknown {
  if (Array.isArray(raw["requiredDocuments"]) && raw["requiredDocuments"].length > 0) {
    const {
      docsRequired: _legacyDocTypes,
      requiredDocumentLabels: _readTimeLabels,
      ...withoutLegacyAttributes
    } = raw;
    return withoutLegacyAttributes;
  }
  if (Array.isArray(raw["docsRequired"])) {
    const {
      docsRequired,
      requiredDocumentLabels: _readTimeLabels,
      ...withoutLegacyAttributes
    } = raw;
    return {
      ...withoutLegacyAttributes,
      requiredDocuments: requiredDocumentsFromLegacyDocTypes(docsRequired as DocType[]),
    };
  }
  const { docsRequired: _legacyDocTypes, requiredDocumentLabels: _readTimeLabels, ...rest } = raw;
  return { ...rest, requiredDocuments: raw["requiredDocuments"] ?? [] };
}

/** Config rows as the admin Config screen and the CRM see them. */
export interface CountryConfigListing {
  countryProducts: CountryConfigEntry[];
  /**
   * Catalog rows that could not be reassembled even after the seed-merge
   * heal. Named rather than merely absent: a country that silently drops out
   * of the catalog stops being sellable on the public site, and nothing else
   * would say why.
   */
  unreadableCountryProductIds: string[];
}

/** The website/portal view: only full products, so callers keep strict types. */
export interface ActiveCountryCatalog {
  countryProducts: CountryProduct[];
  unreadableCountryProductIds: string[];
}

/**
 * The country master: every row in `crm_country_products` (every ISO country
 * since migration 008). Admins edit it on the Config screen and it wins
 * everywhere: CRM pickers and checklists, portal, API guards, pricing.
 */
export async function listCountryConfig(context: AppContext): Promise<CountryConfigListing> {
  return listCountryProductsPostgres(requireSql(context));
}

/** The countries on the website (active rows), as full products. */
export async function listActiveCountryConfig(
  context: AppContext,
): Promise<ActiveCountryCatalog> {
  const catalog = await listCountryConfig(context);
  const countryProducts: CountryProduct[] = [];
  const unreadableCountryProductIds = [...catalog.unreadableCountryProductIds];
  for (const entry of catalog.countryProducts) {
    if (!entry.active) continue;
    const countryProduct = countryProductFromEntry(entry);
    // The schema and the DB constraint both stop an incomplete active row, so
    // this only names a row that slipped past both.
    if (countryProduct === null) unreadableCountryProductIds.push(`${entry.countryCode}#${entry.productCode}`);
    else countryProducts.push(countryProduct);
  }
  return { countryProducts, unreadableCountryProductIds };
}

/**
 * The product the portal sells for a country. A Config row without website
 * fields (a CRM-only country) is not a product, so it resolves as unknown.
 */
export async function resolveCountryProduct(
  context: AppContext,
  countryCode: string,
  productCode?: string,
): Promise<CountryProduct> {
  const allEntries = (await listCountryConfig(context)).countryProducts;
  for (const candidate of allEntries) {
    if (candidate.countryCode !== countryCode) continue;
    if (productCode !== undefined && candidate.productCode !== productCode) continue;
    const countryProduct = countryProductFromEntry(candidate);
    if (countryProduct !== null) return countryProduct;
  }
  throw new UnknownCountryProductError(countryCode, productCode);
}

/** Result of a Config save: the saved row and how many open cases got its checklist. */
export interface UpsertCountryConfigResult extends CountryConfigEntry {
  stampedCaseCount: number;
}

export async function upsertCountryProduct(
  context: AppContext,
  adminId: string,
  adminEmail: string,
  productInput: unknown,
): Promise<UpsertCountryConfigResult> {
  // Clients (and older admin builds) may still send the legacy or read-time
  // attributes; persist `requiredDocuments` only.
  const { docsRequired: _legacyDocTypes, requiredDocumentLabels: _readTimeLabels, ...sanitizedInput } =
    typeof productInput === "object" && productInput !== null
      ? (productInput as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const parseResult = CountryConfigEntrySchema.safeParse(sanitizedInput);
  if (!parseResult.success) {
    const firstIssue = parseResult.error.issues[0];
    throw badRequest(
      firstIssue
        ? `${firstIssue.path.join(".")}: ${firstIssue.message}`
        : "Invalid country config",
    );
  }
  const countryProduct = parseResult.data;

  // Migrations 005 and 008 seed the table; no first-write seeding needed.
  await upsertCountryProductPostgres(requireSql(context), countryProduct);
  await logActivity(
    context,
    "CONFIG_CHANGED",
    adminId,
    undefined,
    {
      countryCode: countryProduct.countryCode,
      productCode: countryProduct.productCode,
      // Event meta holds scalars only: an unset website field is left out.
      ...(countryProduct.governmentFeeInr !== undefined ? { governmentFeeInr: countryProduct.governmentFeeInr } : {}),
      ...(countryProduct.serviceFeeInr !== undefined ? { serviceFeeInr: countryProduct.serviceFeeInr } : {}),
      ...(countryProduct.processingDays !== undefined ? { processingDays: countryProduct.processingDays } : {}),
      active: countryProduct.active,
      hidden: countryProduct.hidden,
    },
    { actorEmail: adminEmail, actorRole: "admin" },
  );
  // New requirements reach the open cases that are still waiting for a checklist.
  const stampedCaseCount = await stampEmptyChecklistsForCountry(
    context,
    countryProduct.countryCode,
    adminEmail,
  );
  return { ...countryProduct, stampedCaseCount };
}

/** Copies the static seed catalog into rows that don't exist yet. Idempotent. */
export async function seedCountryConfig(context: AppContext): Promise<number> {
  return seedCountryProductsPostgres(requireSql(context), COUNTRY_PRODUCTS);
}
