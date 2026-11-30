import { ISO_COUNTRIES } from "@rgs/shared";

export const MIGRATION_FILENAME = "008_country_master.sql";

// NOTE: applyMigrations splits this text on ";" -- keep semicolons out of
// comments, string literals and dollar-quoted bodies. Seed literals are built
// by sqlText, which swaps any ";" for chr(59) so the splitter stays safe.
//
// Country master: crm_country_products becomes the one source of countries for
// the CRM and the website.
//   1. Website fields become optional. A row needs them only when it is active
//      (shown on the website), enforced by a check constraint.
//   2. A hidden flag takes a country out of the CRM case pickers.
//   3. Every ISO 3166-1 country that has no row gets one: not on the website,
//      no requirements yet, product code CC_COUNTRY. Existing rows are left
//      untouched. All start visible in the CRM: ops hide what they never use.

/** Quote a string as a SQL literal, keeping semicolons out of the raw text. */
function sqlText(value: string): string {
  const escaped = value.replace(/'/g, "''");
  return `'${escaped.replace(/;/g, "' || chr(59) || '")}'`;
}

const ISO_SEED_VALUES = ISO_COUNTRIES.map(
  (isoCountry) =>
    `(${sqlText(isoCountry.countryCode)}, ${sqlText(`${isoCountry.countryCode}_COUNTRY`)}, ${sqlText(
      isoCountry.countryName,
    )})`,
).join(",\n  ");

export const MIGRATION_SQL = `
alter table crm_country_products
  alter column visa_type drop not null,
  alter column region drop not null,
  alter column tier drop not null,
  alter column validity_days drop not null,
  alter column stay_days drop not null,
  alter column entry drop not null,
  alter column government_fee_inr drop not null,
  alter column service_fee_inr drop not null,
  alter column processing_days drop not null,
  add column if not exists hidden boolean not null default false;

alter table crm_country_products
  add constraint crm_country_products_active_needs_website_fields check (
    not active or (
      visa_type is not null and region is not null and tier is not null
      and validity_days is not null and stay_days is not null and entry is not null
      and government_fee_inr is not null and service_fee_inr is not null
      and processing_days is not null
    )
  ),
  add constraint crm_country_products_active_not_hidden check (not (active and hidden));

insert into crm_country_products (
  country_code, product_code, country_name, required_documents, active, hidden
)
select seed.country_code, seed.product_code, seed.country_name, '[]'::jsonb, false, false
from (values
  ${ISO_SEED_VALUES}
) as seed(country_code, product_code, country_name)
where not exists (
  select 1 from crm_country_products existing where existing.country_code = seed.country_code
);
`;
