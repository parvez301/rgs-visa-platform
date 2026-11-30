export const MIGRATION_FILENAME = "009_case_passport_count.sql";

// NOTE: applyMigrations splits this text on ";" -- keep semicolons out of
// comments and string literals.
//
// CRM-119: how many passports a case holds or expects. Null means one per
// applicant, so every existing case keeps its meaning with no backfill.
export const MIGRATION_SQL = `
alter table crm_cases
  add column if not exists passport_count integer
  check (passport_count is null or (passport_count >= 0 and passport_count <= 99));
`;
