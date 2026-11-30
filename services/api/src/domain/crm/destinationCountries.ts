import { labelsForCountryCode } from "@rgs/shared";
import type { AppContext } from "../../lib/context";
import { listCountryConfig } from "../config";

export interface DestinationCountry {
  countryCode: string;
  countryName: string;
  /**
   * Exactly what create-case will stamp on the case, so the New case drawer can
   * preview it. Carried here rather than fetched from the Config catalog route
   * because Ops and Finance have `config: "none"` and would get a 403 there.
   * Empty when the country has no requirements in Config yet.
   */
  requiredDocuments: string[];
  /**
   * Set in Config to keep the country out of the New case picker. The Edit
   * drawer still shows it when a case already uses it.
   */
  hidden: boolean;
}

/**
 * Unique destinations for the CRM New/Edit case pickers, read from the country
 * master (Config) only: one entry per country code, every ISO country since
 * migration 008.
 *
 * The HTTP route gates on CRM screen access so Ops can load full country
 * names, and the document preview, without config permission. Countries that
 * are not on the website still appear: the desk opens cases for them too.
 */
export async function listDestinationCountries(
  context: AppContext,
): Promise<DestinationCountry[]> {
  const { countryProducts: configEntries } = await listCountryConfig(context);
  const destinationByCode = new Map<string, { countryName: string; hidden: boolean }>();

  for (const configEntry of configEntries) {
    const existing = destinationByCode.get(configEntry.countryCode);
    if (existing === undefined) {
      destinationByCode.set(configEntry.countryCode, {
        countryName: configEntry.countryName,
        hidden: configEntry.hidden,
      });
      continue;
    }
    // Prefer the longer name when rows disagree (e.g. "UAE" vs full name).
    if (configEntry.countryName.length > existing.countryName.length) {
      existing.countryName = configEntry.countryName;
    }
    // A country is hidden only when every one of its rows is hidden.
    existing.hidden = existing.hidden && configEntry.hidden;
  }

  return [...destinationByCode.entries()]
    .map(([countryCode, destination]) => ({
      countryCode,
      countryName: destination.countryName,
      requiredDocuments: labelsForCountryCode(configEntries, countryCode),
      hidden: destination.hidden,
    }))
    .sort((left, right) =>
      left.countryName.localeCompare(right.countryName, "en", { sensitivity: "base" }),
    );
}

/**
 * A destination's display name from the country master, for mail and other
 * copy. Falls back to the code when Config has no row for it.
 */
export async function destinationCountryName(context: AppContext, countryCode: string): Promise<string> {
  const { countryProducts: configEntries } = await listCountryConfig(context);
  let countryName: string | undefined;
  for (const configEntry of configEntries) {
    if (configEntry.countryCode !== countryCode) continue;
    if (countryName === undefined || configEntry.countryName.length > countryName.length) {
      countryName = configEntry.countryName;
    }
  }
  return countryName ?? countryCode;
}
