#!/usr/bin/env node
/**
 * One-off: imports the drafted requirement checklists
 * (docs/research/2026-11-30-country-requirements-draft.csv) into Config.
 * Only rows still CRM-only with an EMPTY checklist are written, so anything
 * ops already edited is left alone. Goes through upsertCountryProduct, so each
 * save is validated, logged as CONFIG_CHANGED, and stamps open cases that are
 * still waiting for a checklist. Usage: tsx src/importCountryRequirementsCli.ts <csv> [--apply]
 */
import { readFileSync } from "node:fs";
import { buildProductionContext } from "@rgs/api/src/http/handler";
import { listCountryConfig, upsertCountryProduct } from "@rgs/api/src/domain/config";

const [csvPath, applyFlag] = process.argv.slice(2);
if (csvPath === undefined) throw new Error("csv path required");
const shouldApply = applyFlag === "--apply";

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (inQuotes) {
      if (character === '"' && line[index + 1] === '"') { current += '"'; index += 1; }
      else if (character === '"') inQuotes = false;
      else current += character;
    } else if (character === '"') inQuotes = true;
    else if (character === ",") { cells.push(current); current = ""; }
    else current += character;
  }
  cells.push(current);
  return cells;
}

const [headerLine, ...bodyLines] = readFileSync(csvPath, "utf8").trim().split("\n");
const headers = splitCsvLine(headerLine!);
const draftRows = bodyLines.map((line) => {
  const cells = splitCsvLine(line);
  return Object.fromEntries(headers.map((header, index) => [header, cells[index] ?? ""]));
});

const context = buildProductionContext();
const { countryProducts } = await listCountryConfig(context);
const entryByKey = new Map(countryProducts.map((entry) => [`${entry.countryCode}#${entry.productCode}`, entry]));

let writtenCount = 0;
let skippedCount = 0;
let stampedCaseCount = 0;
const failures: string[] = [];
for (const draftRow of draftRows) {
  const current = entryByKey.get(`${draftRow["countryCode"]}#${draftRow["productCode"]}`);
  if (current === undefined || current.active || current.requiredDocuments.length > 0) {
    skippedCount += 1;
    continue;
  }
  const requiredDocuments = draftRow["requiredDocuments"]!.split(";").map((label) => ({ label: label.trim() }));
  if (!shouldApply) { writtenCount += 1; continue; }
  try {
    const saved = await upsertCountryProduct(context, "system-import", "country-requirements-import", {
      ...current,
      requiredDocuments,
    });
    writtenCount += 1;
    stampedCaseCount += saved.stampedCaseCount;
  } catch (error) {
    failures.push(`${draftRow["countryCode"]}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
console.log({ mode: shouldApply ? "apply" : "dry-run", draftRows: draftRows.length, writtenCount, skippedCount, stampedCaseCount, failures });
await context.sql?.end();
