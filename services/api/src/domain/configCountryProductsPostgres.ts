import {
  CountryConfigEntrySchema,
  entryFromCountryProduct,
  type CountryConfigEntry,
  type CountryProduct,
} from "@rgs/shared";
import { corruptRecord } from "../lib/errors";
import type { SqlClient } from "../lib/sql";
import { candidateFromColumns, type DbRow } from "../lib/sqlColumns";
import { collectReadableRecords, describeFirstZodIssue } from "../lib/storedRecords";

/**
 * Postgres storage for the country catalog (`crm_country_products`, migration
 * 005, widened by 008), primary key `(country_code, product_code)`. Rows parse
 * through `CountryConfigEntrySchema`: website fields may be null on a row that
 * is not on the website. The table is seeded by the
 * migration, so an empty table is a real (empty) catalog, not a cue to fall
 * back to the in-memory seed.
 */

const PRODUCT_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["countryCode", "country_code"],
  ["productCode", "product_code"],
  ["countryName", "country_name"],
  ["visaType", "visa_type"],
  ["region", "region"],
  ["tier", "tier"],
  ["validityDays", "validity_days"],
  ["stayDays", "stay_days"],
  ["entry", "entry"],
  ["governmentFeeInr", "government_fee_inr"],
  ["serviceFeeInr", "service_fee_inr"],
  ["processingDays", "processing_days"],
  ["requiredDocuments", "required_documents"],
  ["active", "active"],
  ["hidden", "hidden"],
  ["officialUrl", "official_url"],
];

function rowId(productRow: DbRow): string {
  const countryCode = productRow["country_code"];
  const productCode = productRow["product_code"];
  if (typeof countryCode === "string" && typeof productCode === "string") {
    return `${countryCode}#${productCode}`;
  }
  return String(productCode ?? countryCode ?? "an unidentifiable row");
}

function rowToCountryConfigEntry(productRow: DbRow): CountryConfigEntry {
  const parsed = CountryConfigEntrySchema.safeParse(candidateFromColumns(productRow, PRODUCT_COLUMNS));
  if (parsed.success) return parsed.data;
  throw corruptRecord("Country product", rowId(productRow), describeFirstZodIssue(parsed.error));
}

/** Every catalog row; a row that will not parse is skipped and named. */
export async function listCountryProductsPostgres(
  sql: SqlClient,
): Promise<{ countryProducts: CountryConfigEntry[]; unreadableCountryProductIds: string[] }> {
  const result = await sql.query<DbRow>(
    `select country_code, product_code, country_name, visa_type, region, tier,
            validity_days, stay_days, entry, government_fee_inr, service_fee_inr,
            processing_days, required_documents, active, hidden, official_url
       from crm_country_products
      order by country_code, product_code`,
  );
  const { records, unreadableRecordIds } = await collectReadableRecords(
    result.rows,
    rowToCountryConfigEntry,
    { entityDescription: "country product" },
  );
  return { countryProducts: records, unreadableCountryProductIds: unreadableRecordIds };
}

const INSERT_PRODUCT_SQL = `insert into crm_country_products (
       country_code, product_code, country_name, visa_type, region, tier,
       validity_days, stay_days, entry, government_fee_inr, service_fee_inr,
       processing_days, required_documents, active, official_url, hidden
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16)`;

function entryParams(entry: CountryConfigEntry): unknown[] {
  return [
    entry.countryCode,
    entry.productCode,
    entry.countryName,
    entry.visaType ?? null,
    entry.region ?? null,
    entry.tier ?? null,
    entry.validityDays ?? null,
    entry.stayDays ?? null,
    entry.entry ?? null,
    entry.governmentFeeInr ?? null,
    entry.serviceFeeInr ?? null,
    entry.processingDays ?? null,
    JSON.stringify(entry.requiredDocuments),
    entry.active,
    entry.officialUrl ?? null,
    entry.hidden,
  ];
}

/** An upsert on the primary key. The caller has already validated the entry. */
export async function upsertCountryProductPostgres(
  sql: SqlClient,
  entry: CountryConfigEntry,
): Promise<void> {
  await sql.query(
    `${INSERT_PRODUCT_SQL}
     on conflict (country_code, product_code) do update set
       country_name = excluded.country_name,
       visa_type = excluded.visa_type,
       region = excluded.region,
       tier = excluded.tier,
       validity_days = excluded.validity_days,
       stay_days = excluded.stay_days,
       entry = excluded.entry,
       government_fee_inr = excluded.government_fee_inr,
       service_fee_inr = excluded.service_fee_inr,
       processing_days = excluded.processing_days,
       required_documents = excluded.required_documents,
       active = excluded.active,
       official_url = excluded.official_url,
       hidden = excluded.hidden`,
    entryParams(entry),
  );
}

/**
 * Inserts the given seed products that have no row yet; existing rows (desk
 * edits included) are left untouched. Returns how many rows were newly inserted.
 */
export async function seedCountryProductsPostgres(
  sql: SqlClient,
  seedProducts: readonly CountryProduct[],
): Promise<number> {
  let insertedCount = 0;
  for (const seedProduct of seedProducts) {
    const result = await sql.query(
      `${INSERT_PRODUCT_SQL}
       on conflict (country_code, product_code) do nothing
       returning product_code`,
      entryParams(entryFromCountryProduct(seedProduct)),
    );
    insertedCount += result.rows.length;
  }
  return insertedCount;
}
