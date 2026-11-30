#!/usr/bin/env node
/**
 * Applies pending schema migrations (services/api/src/db/migrate.ts) to the
 * database in DATABASE_URL. Each migration runs in one transaction and is
 * recorded in schema_migrations, so a second run is a no-op.
 *
 * Take a backup first. Prints applied filenames before and after, never the URL.
 */
import { applyMigrations } from "@rgs/api/src/db/migrate";
import { createPgSqlClient, databaseUrlFromEnvironment } from "@rgs/api/src/lib/sql";

const databaseUrl = databaseUrlFromEnvironment(process.env);
if (databaseUrl === undefined) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const sql = createPgSqlClient(databaseUrl);

async function listAppliedMigrations(): Promise<string[]> {
  const result = await sql.query<{ filename: string }>(
    `select filename from schema_migrations order by filename`,
  );
  return result.rows.map((row) => row.filename);
}

try {
  const appliedBefore = await listAppliedMigrations();
  await applyMigrations(sql);
  const appliedAfter = await listAppliedMigrations();
  const newlyApplied = appliedAfter.filter((filename) => !appliedBefore.includes(filename));
  console.log(
    newlyApplied.length === 0
      ? "No pending migrations."
      : `Applied: ${newlyApplied.join(", ")}`,
  );
} finally {
  await sql.end();
}
