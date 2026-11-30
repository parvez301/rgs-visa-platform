import { afterEach, describe, expect, it } from "vitest";
import { CountryConfigEntrySchema, ISO_COUNTRIES, getCountryProduct } from "@rgs/shared";
import {
  listActiveCountryConfig,
  listCountryConfig,
  resolveCountryProduct,
  upsertCountryProduct,
} from "../../src/domain/config";
import { readCaseOrThrow } from "../../src/domain/crm/caseStore";
import { createCase } from "../../src/domain/crm/cases";
import { destinationCountryName, listDestinationCountries } from "../../src/domain/crm/destinationCountries";
import { createPartner } from "../../src/domain/crm/partners";
import { upsertTraveller } from "../../src/domain/crm/travellers";
import { buildTestContext, closeTestContexts, type TestContext } from "../helpers";

afterEach(closeTestContexts);

const TENANT_ID = "rgs";
const ADMIN_ID = "admin_1";
const ADMIN_EMAIL = "admin@example.com";

/** A CRM-only Config row as migration 008 seeds it. */
function crmOnlyRow(countryCode: string) {
  return {
    countryCode,
    productCode: `${countryCode}_COUNTRY`,
    countryName: ISO_COUNTRIES.find((isoCountry) => isoCountry.countryCode === countryCode)!.countryName,
    requiredDocuments: [] as { label: string }[],
    active: false,
    hidden: false,
  };
}

async function createCaseFor(context: TestContext, caseRef: string, destinationCountry: string) {
  const partner = await createPartner(
    context,
    TENANT_ID,
    { canonicalName: `Partner ${caseRef}`, partnerType: "AGENCY" },
    ADMIN_EMAIL,
  );
  const traveller = await upsertTraveller(context, TENANT_ID, { fullName: `TRAVELLER ${caseRef}` });
  return createCase(
    context,
    TENANT_ID,
    {
      caseRef,
      caseType: "VISA",
      visaType: "TOURIST",
      partnerId: partner.partnerId,
      destinationCountry,
      receivedDate: "2026-11-20",
      applicants: [{ applicantRef: "A1", travellerId: traveller.travellerId }],
    },
    ADMIN_EMAIL,
  );
}

describe("country master: Config holds every ISO country", () => {
  it("has at least one row for every ISO country after migration", async () => {
    const context = await buildTestContext();
    const { countryProducts, unreadableCountryProductIds } = await listCountryConfig(context);
    expect(unreadableCountryProductIds).toEqual([]);
    const configCountryCodes = new Set(countryProducts.map((entry) => entry.countryCode));
    for (const isoCountry of ISO_COUNTRIES) expect(configCountryCodes.has(isoCountry.countryCode)).toBe(true);
  });

  it("seeds a missing country as a CRM-only row: not on the website, no requirements, visible", async () => {
    const context = await buildTestContext();
    const { countryProducts } = await listCountryConfig(context);
    expect(countryProducts.find((entry) => entry.countryCode === "ZW")).toEqual(crmOnlyRow("ZW"));
  });

  it("leaves countries that already had a product alone (no extra row)", async () => {
    const context = await buildTestContext();
    const { countryProducts } = await listCountryConfig(context);
    const uaeRows = countryProducts.filter((entry) => entry.countryCode === "AE");
    expect(uaeRows.map((entry) => entry.productCode)).toEqual([getCountryProduct("AE").productCode]);
  });

  it("keeps CRM-only rows off the website and out of the portal product lookup", async () => {
    const context = await buildTestContext();
    const { countryProducts } = await listActiveCountryConfig(context);
    expect(countryProducts.some((product) => product.countryCode === "ZW")).toBe(false);
    await expect(resolveCountryProduct(context, "ZW")).rejects.toThrow();
  });

  it("lists every Config country in the CRM picker, with its hidden flag", async () => {
    const context = await buildTestContext();
    await upsertCountryProduct(context, ADMIN_ID, ADMIN_EMAIL, { ...crmOnlyRow("AQ"), hidden: true });
    const destinations = await listDestinationCountries(context);
    expect(destinations).toHaveLength(ISO_COUNTRIES.length);
    expect(destinations.find((destination) => destination.countryCode === "AQ")?.hidden).toBe(true);
    expect(destinations.find((destination) => destination.countryCode === "ZW")?.hidden).toBe(false);
  });

  it("names a destination from Config, so a renamed country reads the same everywhere", async () => {
    const context = await buildTestContext();
    await upsertCountryProduct(context, ADMIN_ID, ADMIN_EMAIL, { ...crmOnlyRow("ZW"), countryName: "Zimbabwe (Harare)" });
    expect(await destinationCountryName(context, "ZW")).toBe("Zimbabwe (Harare)");
  });
});

describe("country master: website fields are needed only on the website", () => {
  it("saves requirements on a CRM-only row without fees or days", async () => {
    const context = await buildTestContext();
    const saved = await upsertCountryProduct(context, ADMIN_ID, ADMIN_EMAIL, {
      ...crmOnlyRow("ZW"),
      requiredDocuments: [{ label: "Passport" }, { label: "Photo" }],
    });
    expect(saved.requiredDocuments.map((document) => document.label)).toEqual(["Passport", "Photo"]);
    const destinations = await listDestinationCountries(context);
    expect(destinations.find((destination) => destination.countryCode === "ZW")?.requiredDocuments).toEqual([
      "Passport",
      "Photo",
    ]);
  });

  it("refuses to put a row on the website while website fields are missing", async () => {
    const context = await buildTestContext();
    await expect(
      upsertCountryProduct(context, ADMIN_ID, ADMIN_EMAIL, { ...crmOnlyRow("ZW"), active: true }),
    ).rejects.toThrow(/fill in: visaType/);
  });

  it("refuses a row that is on the website and hidden at once", () => {
    const parsed = CountryConfigEntrySchema.safeParse({ ...getCountryProduct("AE"), active: true, hidden: true });
    expect(parsed.success).toBe(false);
  });

  it("still refuses duplicate document labels on a CRM-only row", () => {
    const parsed = CountryConfigEntrySchema.safeParse({
      ...crmOnlyRow("ZW"),
      requiredDocuments: [{ label: "Passport" }, { label: " passport " }],
    });
    expect(parsed.success).toBe(false);
  });

  it("blocks an incomplete active row at the database too", async () => {
    const context = await buildTestContext();
    await expect(
      context.sql.query(`update crm_country_products set active = true where country_code = 'ZW'`),
    ).rejects.toThrow();
  });
});

describe("country master: new requirements reach open cases with an empty checklist", () => {
  it("stamps open cases, skips closed ones and ones that already have a checklist", async () => {
    const context = await buildTestContext();
    const openCase = await createCaseFor(context, "ZW-OPEN", "ZW");
    const closedCase = await createCaseFor(context, "ZW-CLOSED", "ZW");
    await context.sql.query(`update crm_cases set case_status = 'CLOSED' where case_id = $1`, [closedCase.caseId]);
    expect(openCase.documentChecklist).toEqual([]);

    const saved = await upsertCountryProduct(context, ADMIN_ID, ADMIN_EMAIL, {
      ...crmOnlyRow("ZW"),
      requiredDocuments: [{ label: "Passport" }],
    });
    expect(saved.stampedCaseCount).toBe(1);
    expect((await readCaseOrThrow(context, TENANT_ID, openCase.caseId)).documentChecklist).toEqual([
      { label: "Passport", state: "MISSING" },
    ]);
    expect((await readCaseOrThrow(context, TENANT_ID, closedCase.caseId)).documentChecklist).toEqual([]);

    // A later edit never re-stamps over the desk's progress.
    const resaved = await upsertCountryProduct(context, ADMIN_ID, ADMIN_EMAIL, {
      ...crmOnlyRow("ZW"),
      requiredDocuments: [{ label: "Passport" }, { label: "Photo" }],
    });
    expect(resaved.stampedCaseCount).toBe(0);
    expect((await readCaseOrThrow(context, TENANT_ID, openCase.caseId)).documentChecklist).toHaveLength(1);
  });
});
