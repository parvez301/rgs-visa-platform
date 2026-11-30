import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import {
  COUNTRY_TIERS,
  DOC_TYPES,
  DOC_TYPE_LABELS,
  missingWebsiteFields,
  portalDocTypesFromProduct,
  REGIONS,
  VISA_TYPES,
  type CountryConfigEntry,
  type CountryTier,
  type DocType,
  type RequiredDocument,
  type Region,
  type VisaType,
} from "@rgs/shared";
import { AdminShell } from "../components/AdminShell";
import { adminApi } from "../lib/adminApi";
import { useAuth } from "../lib/auth";
import {
  buildImportPreview,
  configCsvFilename,
  parseConfigCsv,
  serializeConfigCsv,
  type ImportPreviewRow,
} from "../lib/configCsv";

type TierFilter =
  | "ALL"
  | "FULFILLED"
  | "INFO_ONLY"
  | "INACTIVE"
  | "NO_REQUIREMENTS"
  | "HIDDEN";

const TIER_FILTER_OPTIONS: Array<{ value: TierFilter; label: string }> = [
  { value: "ALL", label: "All" },
  { value: "FULFILLED", label: "Website · Fulfilled" },
  { value: "INFO_ONLY", label: "Website · Info only" },
  { value: "INACTIVE", label: "Not on website" },
  { value: "NO_REQUIREMENTS", label: "No requirements" },
  { value: "HIDDEN", label: "Hidden in CRM" },
];

/** Plain-language names for the website fields an active row still needs. */
const WEBSITE_FIELD_LABELS: Record<string, string> = {
  visaType: "Visa type",
  region: "Region",
  tier: "Tier",
  validityDays: "Validity days",
  stayDays: "Stay days",
  entry: "Entry",
  governmentFeeInr: "Government fee",
  serviceFeeInr: "Service fee",
  processingDays: "Processing days",
};

const TIER_BADGE_CLASSES: Record<CountryTier, string> = {
  FULFILLED: "bg-emerald-100 text-emerald-900",
  INFO_ONLY: "bg-sky-100 text-sky-900",
};

function parseNonNegativeInt(rawValue: string): number | null {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0 || !/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed) || parsed < 0) return null;
  return parsed;
}

function parsePositiveInt(rawValue: string): number | null {
  const parsed = parseNonNegativeInt(rawValue);
  if (parsed === null || parsed <= 0) return null;
  return parsed;
}

function sortCatalog(products: CountryConfigEntry[]): CountryConfigEntry[] {
  return [...products].sort((leftProduct, rightProduct) => {
    if (leftProduct.active !== rightProduct.active) {
      return leftProduct.active ? -1 : 1;
    }
    return leftProduct.countryName.localeCompare(rightProduct.countryName);
  });
}

export function ConfigPage() {
  const { idToken } = useAuth();
  const queryClient = useQueryClient();
  const [editingProduct, setEditingProduct] = useState<CountryConfigEntry | null>(null);
  const [hasSuccessfulPut, setHasSuccessfulPut] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedRegion, setSelectedRegion] = useState<Region | "ALL">("ALL");
  const [selectedTierFilter, setSelectedTierFilter] = useState<TierFilter>("ALL");
  const [importPreviewRows, setImportPreviewRows] = useState<ImportPreviewRow[] | null>(
    null,
  );
  const [acceptedImportRowNumbers, setAcceptedImportRowNumbers] = useState<Set<number>>(
    new Set(),
  );
  const [importProgress, setImportProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);
  const [importFailures, setImportFailures] = useState<
    Array<{ rowNumber: number; countryName: string; message: string }>
  >([]);
  const [isImporting, setIsImporting] = useState(false);

  const countriesQuery = useQuery({
    queryKey: ["admin-countries"],
    queryFn: () => adminApi.listCountries(idToken!),
    enabled: idToken !== null,
  });

  /**
   * Two caches hold the catalog: this screen's, and the CRM destination picker
   * (`crm/destination-countries`), which carries the document labels the New
   * case drawer previews. A 30s `staleTime` means a save that refreshed only
   * this one would leave the drawer showing the pre-edit checklist.
   */
  function invalidateCountryCatalog(): void {
    void queryClient.invalidateQueries({ queryKey: ["admin-countries"] });
    void queryClient.invalidateQueries({ queryKey: ["crm", "destination-countries"] });
  }

  const products = countriesQuery.data ?? [];
  const onWebsiteCount = products.filter((product) => product.active).length;
  const withoutRequirementsCount = products.filter(
    (product) => product.requiredDocuments.length === 0,
  ).length;
  const showSeedButton = !hasSuccessfulPut;

  const filteredProducts = useMemo(() => {
    const normalizedQuery = searchQuery.trim().toLowerCase();
    const matched = products.filter((countryProduct) => {
      if (selectedRegion !== "ALL" && countryProduct.region !== selectedRegion) {
        return false;
      }
      if (selectedTierFilter === "INACTIVE" && countryProduct.active) return false;
      if (selectedTierFilter === "NO_REQUIREMENTS" && countryProduct.requiredDocuments.length > 0) {
        return false;
      }
      if (selectedTierFilter === "HIDDEN" && !countryProduct.hidden) return false;
      if (selectedTierFilter === "FULFILLED") {
        if (!countryProduct.active || countryProduct.tier !== "FULFILLED") return false;
      }
      if (selectedTierFilter === "INFO_ONLY") {
        if (!countryProduct.active || countryProduct.tier !== "INFO_ONLY") return false;
      }
      if (normalizedQuery.length === 0) return true;
      return (
        countryProduct.countryName.toLowerCase().includes(normalizedQuery) ||
        countryProduct.countryCode.toLowerCase().includes(normalizedQuery)
      );
    });
    return sortCatalog(matched);
  }, [products, searchQuery, selectedRegion, selectedTierFilter]);

  const putMutation = useMutation({
    mutationFn: (countryProduct: CountryConfigEntry) =>
      adminApi.putCountry(idToken!, countryProduct),
    onSuccess: (savedEntry) => {
      setHasSuccessfulPut(true);
      setEditingProduct(null);
      const stampedCaseCount = savedEntry.stampedCaseCount ?? 0;
      setToastMessage(
        stampedCaseCount > 0
          ? `Saved. Live now for the CRM and website. Checklist added to ${stampedCaseCount} open case${stampedCaseCount === 1 ? "" : "s"}.`
          : "Saved. Live now for the CRM and website.",
      );
      invalidateCountryCatalog();
    },
    onError: (error) =>
      setFormError(error instanceof Error ? error.message : "Save failed"),
  });

  const seedMutation = useMutation({
    mutationFn: () => adminApi.seedCountries(idToken!),
    onSuccess: (result) => {
      setToastMessage(`Seeded ${result.seededCount} country products`);
      invalidateCountryCatalog();
    },
  });

  useEffect(() => {
    if (!toastMessage) return;
    const timeoutId = window.setTimeout(() => setToastMessage(null), 4000);
    return () => window.clearTimeout(timeoutId);
  }, [toastMessage]);

  return (
    <AdminShell>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold">Country config</h1>
          <p className="mt-1 text-ink-soft">
            The one country list for the CRM and the website: names, required documents, fees and
            timelines.
          </p>
          {products.length > 0 && (
            <p className="mt-1 text-sm text-ink-soft">
              {products.length} countries · {onWebsiteCount} on website
              {withoutRequirementsCount > 0 && (
                <span className="ml-1 font-medium text-amber-800">
                  · {withoutRequirementsCount} without requirements
                </span>
              )}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => {
              const csvText = serializeConfigCsv(products);
              const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
              const objectUrl = URL.createObjectURL(blob);
              const anchor = document.createElement("a");
              anchor.href = objectUrl;
              anchor.download = configCsvFilename();
              anchor.click();
              URL.revokeObjectURL(objectUrl);
            }}
            disabled={products.length === 0}
            className="rounded-full border border-line px-4 py-2 text-sm font-semibold hover:border-ink transition-colors disabled:opacity-60"
          >
            Export CSV
          </button>
          <label className="cursor-pointer rounded-full border border-line px-4 py-2 text-sm font-semibold hover:border-ink transition-colors">
            Import CSV
            <input
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(changeEvent) => {
                const file = changeEvent.target.files?.[0];
                changeEvent.target.value = "";
                if (!file) return;
                void file.text().then((csvText) => {
                  const parsedRows = parseConfigCsv(csvText);
                  const previewRows = buildImportPreview(parsedRows, products);
                  const defaultAccepted = new Set(
                    previewRows
                      .filter(
                        (previewRow) =>
                          previewRow.kind === "changed" || previewRow.kind === "new",
                      )
                      .map((previewRow) => previewRow.rowNumber),
                  );
                  setAcceptedImportRowNumbers(defaultAccepted);
                  setImportFailures([]);
                  setImportProgress(null);
                  setImportPreviewRows(previewRows);
                });
              }}
            />
          </label>
          {showSeedButton && (
            <button
              type="button"
              disabled={seedMutation.isPending}
              onClick={() => seedMutation.mutate()}
              className="rounded-full border border-line px-4 py-2 text-sm font-semibold hover:border-ink transition-colors disabled:opacity-60"
            >
              Seed catalog
            </button>
          )}
        </div>
      </div>

      <div className="mb-4 flex flex-col gap-3">
        <input
          type="search"
          placeholder="Search by country name or code…"
          value={searchQuery}
          onChange={(changeEvent) => setSearchQuery(changeEvent.target.value)}
          className="w-full max-w-md rounded-xl border border-line bg-paper px-4 py-2.5 text-sm focus:border-ink/30"
        />

        <div className="flex flex-wrap gap-2">
          <FilterChip
            label="All regions"
            isActive={selectedRegion === "ALL"}
            onSelect={() => setSelectedRegion("ALL")}
          />
          {REGIONS.map((region) => (
            <FilterChip
              key={region}
              label={region}
              isActive={selectedRegion === region}
              onSelect={() => setSelectedRegion(region)}
            />
          ))}
        </div>

        <div className="flex flex-wrap gap-2">
          {TIER_FILTER_OPTIONS.map((tierOption) => (
            <FilterChip
              key={tierOption.value}
              label={tierOption.label}
              isActive={selectedTierFilter === tierOption.value}
              onSelect={() => setSelectedTierFilter(tierOption.value)}
            />
          ))}
        </div>
      </div>

      {toastMessage && (
        <p className="mb-4 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
          {toastMessage}
        </p>
      )}

      {countriesQuery.isLoading ? (
        <p className="text-ink-soft">Loading config…</p>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-line bg-paper">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-line bg-mist text-ink-soft">
              <tr>
                <th className="px-4 py-3 font-medium">Country</th>
                <th className="px-4 py-3 font-medium">Region</th>
                <th className="px-4 py-3 font-medium">Tier</th>
                <th className="px-4 py-3 font-medium">Visa type</th>
                <th className="px-4 py-3 font-medium">Fees</th>
                <th className="px-4 py-3 font-medium">Processing</th>
                <th className="px-4 py-3 font-medium">Documents</th>
                <th className="px-4 py-3 font-medium">Website</th>
                <th className="px-4 py-3 font-medium" />
              </tr>
            </thead>
            <tbody>
              {filteredProducts.map((countryProduct) => (
                <tr
                  key={`${countryProduct.countryCode}#${countryProduct.productCode}`}
                  className={`border-b border-line last:border-0 ${
                    countryProduct.hidden ? "text-ink-soft" : ""
                  }`}
                >
                  <td className="px-4 py-3 font-medium">
                    {countryProduct.countryName}
                    <span className="ml-2 mrz text-[10px] text-ink-soft">
                      {countryProduct.countryCode}
                    </span>
                    {countryProduct.hidden && (
                      <span className="ml-2 rounded-full bg-mist px-2 py-0.5 text-[10px] font-semibold text-ink-soft">
                        Hidden
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-ink-soft">{countryProduct.region ?? "—"}</td>
                  <td className="px-4 py-3">
                    {countryProduct.tier === undefined ? (
                      "—"
                    ) : (
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${TIER_BADGE_CLASSES[countryProduct.tier]}`}
                      >
                        {countryProduct.tier}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs">{countryProduct.visaType ?? "—"}</td>
                  <td className="px-4 py-3">
                    {countryProduct.governmentFeeInr === undefined &&
                    countryProduct.serviceFeeInr === undefined
                      ? "—"
                      : `₹${countryProduct.governmentFeeInr ?? "—"} + ₹${countryProduct.serviceFeeInr ?? "—"}`}
                  </td>
                  <td className="px-4 py-3">
                    {countryProduct.processingDays === undefined ? "—" : `${countryProduct.processingDays}d`}
                  </td>
                  <td
                    className={`px-4 py-3 ${
                      countryProduct.requiredDocuments.length === 0 ? "text-amber-800" : ""
                    }`}
                  >
                    {countryProduct.requiredDocuments.length === 0
                      ? "None yet"
                      : countryProduct.requiredDocuments.length}
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`inline-block h-2.5 w-2.5 rounded-full ${
                        countryProduct.active ? "bg-emerald-500" : "bg-ink-soft/40"
                      }`}
                      title={countryProduct.active ? "On website" : "Not on website"}
                    />
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => {
                        setFormError(null);
                        setEditingProduct({
                          ...countryProduct,
                          requiredDocuments: countryProduct.requiredDocuments.map((requiredDocument) => ({
                            ...requiredDocument,
                          })),
                        });
                      }}
                      className="text-sm font-semibold text-rgs-red hover:underline"
                    >
                      Edit
                    </button>
                  </td>
                </tr>
              ))}
              {filteredProducts.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-ink-soft">
                    No countries match these filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {editingProduct && (
        <ConfigEditDrawer
          countryProduct={editingProduct}
          formError={formError}
          isSaving={putMutation.isPending}
          onClose={() => setEditingProduct(null)}
          onChange={setEditingProduct}
          onSave={() => {
            setFormError(null);
            if (editingProduct.countryName.trim().length === 0) {
              setFormError("Enter a country name.");
              return;
            }
            const missingFields = missingWebsiteFields(editingProduct);
            if (editingProduct.active && missingFields.length > 0) {
              setFormError(
                `To show this country on the website, fill in: ${missingFields
                  .map((fieldName) => WEBSITE_FIELD_LABELS[fieldName] ?? fieldName)
                  .join(", ")}. Or untick "On website".`,
              );
              return;
            }
            if (editingProduct.active && editingProduct.hidden) {
              setFormError('A country on the website cannot be hidden in the CRM. Untick one of them.');
              return;
            }
            // Blank fields are allowed on a country that is not on the website.
            const feeValues = [
              editingProduct.governmentFeeInr,
              editingProduct.serviceFeeInr,
            ].filter((value): value is number => value !== undefined);
            const dayValues = [
              editingProduct.processingDays,
              editingProduct.stayDays,
              editingProduct.validityDays,
            ].filter((value): value is number => value !== undefined);
            if (
              feeValues.some(
                (value) => !Number.isFinite(value) || Number.isNaN(value) || value < 0,
              )
            ) {
              setFormError("Fee fields must be whole numbers ≥ 0.");
              return;
            }
            if (
              dayValues.some(
                (value) => !Number.isFinite(value) || Number.isNaN(value) || value <= 0,
              )
            ) {
              setFormError("Day fields must be positive whole numbers.");
              return;
            }
            if (
              editingProduct.tier === "FULFILLED" &&
              missingFields.length === 0 &&
              editingProduct.requiredDocuments.length === 0
            ) {
              setFormError(
                "Cannot activate a Fulfilled country without a documents checklist. Add at least one required document, or switch tier to Info only.",
              );
              return;
            }
            const portalDocTypes = portalDocTypesFromProduct(editingProduct);
            if (new Set(portalDocTypes).size !== portalDocTypes.length) {
              setFormError(
                "Each portal document type can be used only once. Remove the duplicate portal upload.",
              );
              return;
            }
            putMutation.mutate(editingProduct);
          }}
        />
      )}

      {importPreviewRows && (
        <CsvImportDrawer
          previewRows={importPreviewRows}
          acceptedRowNumbers={acceptedImportRowNumbers}
          isImporting={isImporting}
          importProgress={importProgress}
          importFailures={importFailures}
          onClose={() => {
            if (isImporting) return;
            setImportPreviewRows(null);
            setImportFailures([]);
            setImportProgress(null);
          }}
          onToggleRow={(rowNumber, isAccepted) => {
            setAcceptedImportRowNumbers((previousAccepted) => {
              const nextAccepted = new Set(previousAccepted);
              if (isAccepted) nextAccepted.add(rowNumber);
              else nextAccepted.delete(rowNumber);
              return nextAccepted;
            });
          }}
          onConfirm={async () => {
            if (!idToken) return;
            const rowsToPut = importPreviewRows.filter(
              (previewRow) =>
                previewRow.product &&
                acceptedImportRowNumbers.has(previewRow.rowNumber) &&
                (previewRow.kind === "changed" || previewRow.kind === "new"),
            );
            if (rowsToPut.length === 0) return;
            setIsImporting(true);
            setImportFailures([]);
            setImportProgress({ completed: 0, total: rowsToPut.length });
            const failures: Array<{
              rowNumber: number;
              countryName: string;
              message: string;
            }> = [];
            for (let rowIndex = 0; rowIndex < rowsToPut.length; rowIndex += 1) {
              const previewRow = rowsToPut[rowIndex]!;
              try {
                await adminApi.putCountry(idToken, previewRow.product!);
              } catch (error) {
                failures.push({
                  rowNumber: previewRow.rowNumber,
                  countryName: previewRow.product!.countryName,
                  message: error instanceof Error ? error.message : "Save failed",
                });
              }
              setImportProgress({ completed: rowIndex + 1, total: rowsToPut.length });
            }
            setImportFailures(failures);
            setIsImporting(false);
            setHasSuccessfulPut(true);
            invalidateCountryCatalog();
            if (failures.length === 0) {
              setToastMessage(
                `Imported ${rowsToPut.length} countr${rowsToPut.length === 1 ? "y" : "ies"}`,
              );
              setImportPreviewRows(null);
              setImportProgress(null);
            }
          }}
        />
      )}
    </AdminShell>
  );
}

function FilterChip({
  label,
  isActive,
  onSelect,
}: {
  label: string;
  isActive: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
        isActive
          ? "bg-ink text-paper"
          : "border border-line bg-paper text-ink-soft hover:border-ink/30"
      }`}
    >
      {label}
    </button>
  );
}

function ConfigEditDrawer({
  countryProduct,
  formError,
  isSaving,
  onClose,
  onChange,
  onSave,
}: {
  countryProduct: CountryConfigEntry;
  formError: string | null;
  isSaving: boolean;
  onClose: () => void;
  onChange: (countryProduct: CountryConfigEntry) => void;
  onSave: () => void;
}) {
  /** A blank number field means "not set": allowed until the country goes on the website. */
  function updateFeeField(
    fieldName: "governmentFeeInr" | "serviceFeeInr",
    rawValue: string,
  ): void {
    if (rawValue.trim() === "") {
      onChange({ ...countryProduct, [fieldName]: undefined });
      return;
    }
    const parsedValue = parseNonNegativeInt(rawValue);
    onChange({
      ...countryProduct,
      [fieldName]: parsedValue ?? (Number.parseInt(rawValue, 10) || 0),
    });
  }

  function updateDayField(
    fieldName: "processingDays" | "stayDays" | "validityDays",
    rawValue: string,
  ): void {
    if (rawValue.trim() === "") {
      onChange({ ...countryProduct, [fieldName]: undefined });
      return;
    }
    const parsedValue = parsePositiveInt(rawValue);
    onChange({
      ...countryProduct,
      [fieldName]: parsedValue ?? (Number.parseInt(rawValue, 10) || 0),
    });
  }

  const [newDocumentLabel, setNewDocumentLabel] = useState("");
  const [documentError, setDocumentError] = useState<string | null>(null);

  function setRequiredDocuments(requiredDocuments: RequiredDocument[]): void {
    onChange({ ...countryProduct, requiredDocuments });
  }

  function addDocument(): void {
    const label = newDocumentLabel.trim();
    if (label.length === 0) {
      setDocumentError("Enter a document label.");
      return;
    }
    const isDuplicate = countryProduct.requiredDocuments.some(
      (requiredDocument) => requiredDocument.label.trim().toLowerCase() === label.toLowerCase(),
    );
    if (isDuplicate) {
      setDocumentError(`"${label}" is already in the list.`);
      return;
    }
    setDocumentError(null);
    setNewDocumentLabel("");
    setRequiredDocuments([...countryProduct.requiredDocuments, { label }]);
  }

  function setPortalDocType(documentIndex: number, rawValue: string): void {
    setRequiredDocuments(
      countryProduct.requiredDocuments.map((requiredDocument, index) => {
        if (index !== documentIndex) return requiredDocument;
        if (rawValue === "") return { label: requiredDocument.label };
        return { label: requiredDocument.label, portalDocType: rawValue as DocType };
      }),
    );
  }

  function moveDocument(documentIndex: number, direction: -1 | 1): void {
    const targetIndex = documentIndex + direction;
    if (targetIndex < 0 || targetIndex >= countryProduct.requiredDocuments.length) return;
    const nextDocuments = [...countryProduct.requiredDocuments];
    const [moved] = nextDocuments.splice(documentIndex, 1);
    nextDocuments.splice(targetIndex, 0, moved!);
    setRequiredDocuments(nextDocuments);
  }

  function removeDocument(documentIndex: number): void {
    setRequiredDocuments(
      countryProduct.requiredDocuments.filter((_, index) => index !== documentIndex),
    );
  }

  const inputClasses =
    "w-full rounded-xl border border-line bg-paper px-3 py-2 text-sm focus:border-ink/30";

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-ink/40">
      <div className="flex h-full w-full max-w-md flex-col bg-paper shadow-xl">
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          <h2 className="font-bold">{countryProduct.countryName}</h2>
          <button type="button" onClick={onClose} className="text-sm text-ink-soft">
            Close
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          <label className="block">
            <span className="mb-1 block text-sm font-medium">Country name</span>
            <input
              type="text"
              className={inputClasses}
              value={countryProduct.countryName}
              onChange={(changeEvent) =>
                onChange({ ...countryProduct, countryName: changeEvent.target.value })
              }
            />
            <span className="mt-1 block text-xs text-ink-soft">
              Shown in the CRM case pickers, emails and on the website.
            </span>
          </label>

          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={countryProduct.hidden}
              onChange={(changeEvent) =>
                onChange({ ...countryProduct, hidden: changeEvent.target.checked })
              }
            />
            Hidden in CRM (leave out of the New case country list)
          </label>

          <p className="rounded-xl bg-mist px-3 py-2 text-xs text-ink-soft">
            The fields below are needed only to show the country on the website. Leave them blank
            for a CRM-only country.
          </p>

          <label className="block">
            <span className="mb-1 block text-sm font-medium">Region</span>
            <select
              className={inputClasses}
              value={countryProduct.region ?? ""}
              onChange={(changeEvent) =>
                onChange({
                  ...countryProduct,
                  region: (changeEvent.target.value || undefined) as Region | undefined,
                })
              }
            >
              <option value="">—</option>
              {REGIONS.map((region) => (
                <option key={region} value={region}>
                  {region}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block text-sm font-medium">Tier</span>
            <select
              className={inputClasses}
              value={countryProduct.tier ?? ""}
              onChange={(changeEvent) =>
                onChange({
                  ...countryProduct,
                  tier: (changeEvent.target.value || undefined) as CountryTier | undefined,
                })
              }
            >
              <option value="">—</option>
              {COUNTRY_TIERS.map((tier) => (
                <option key={tier} value={tier}>
                  {tier}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block text-sm font-medium">Visa type</span>
            <select
              className={inputClasses}
              value={countryProduct.visaType ?? ""}
              onChange={(changeEvent) =>
                onChange({
                  ...countryProduct,
                  visaType: (changeEvent.target.value || undefined) as VisaType | undefined,
                })
              }
            >
              <option value="">—</option>
              {VISA_TYPES.map((visaType) => (
                <option key={visaType} value={visaType}>
                  {visaType}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block text-sm font-medium">Entry</span>
            <select
              className={inputClasses}
              value={countryProduct.entry ?? ""}
              onChange={(changeEvent) =>
                onChange({
                  ...countryProduct,
                  entry: (changeEvent.target.value || undefined) as "SINGLE" | "MULTIPLE" | undefined,
                })
              }
            >
              <option value="">—</option>
              <option value="SINGLE">SINGLE</option>
              <option value="MULTIPLE">MULTIPLE</option>
            </select>
          </label>

          <label className="block">
            <span className="mb-1 block text-sm font-medium">Official URL</span>
            <input
              type="url"
              className={inputClasses}
              value={countryProduct.officialUrl ?? ""}
              placeholder="https://…"
              onChange={(changeEvent) =>
                onChange({
                  ...countryProduct,
                  officialUrl: changeEvent.target.value.trim() || undefined,
                })
              }
            />
            {countryProduct.officialUrl && (
              <a
                href={countryProduct.officialUrl}
                target="_blank"
                rel="noreferrer"
                className="mt-1.5 inline-block text-xs font-medium text-rgs-red hover:underline break-all"
              >
                {countryProduct.officialUrl}
              </a>
            )}
          </label>

          {(
            [
              ["governmentFeeInr", "Government fee (INR)", "fee"],
              ["serviceFeeInr", "Service fee (INR)", "fee"],
              ["processingDays", "Processing days", "day"],
              ["stayDays", "Stay days", "day"],
              ["validityDays", "Validity days", "day"],
            ] as const
          ).map(([fieldName, fieldLabel, fieldKind]) => (
            <label key={fieldName} className="block">
              <span className="mb-1 block text-sm font-medium">{fieldLabel}</span>
              <input
                type="number"
                min={fieldKind === "fee" ? 0 : 1}
                step={1}
                className={inputClasses}
                value={countryProduct[fieldName] ?? ""}
                onChange={(changeEvent) =>
                  fieldKind === "fee"
                    ? updateFeeField(
                        fieldName as "governmentFeeInr" | "serviceFeeInr",
                        changeEvent.target.value,
                      )
                    : updateDayField(
                        fieldName as "processingDays" | "stayDays" | "validityDays",
                        changeEvent.target.value,
                      )
                }
              />
            </label>
          ))}

          <div>
            <p className="mb-1 text-sm font-medium">Required documents</p>
            <p className="mb-2 text-xs text-ink-soft">
              Client-visible checklist. Pick a portal upload only when the portal can collect
              that document.
            </p>
            {countryProduct.requiredDocuments.length === 0 ? (
              <p className="mb-2 text-xs text-ink-soft">No documents yet.</p>
            ) : (
              <ul className="mb-3 space-y-2">
                {countryProduct.requiredDocuments.map((requiredDocument, documentIndex) => (
                  <li
                    key={`${documentIndex}-${requiredDocument.label}`}
                    className="rounded-xl border border-line px-3 py-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-sm">{requiredDocument.label}</span>
                      <div className="flex shrink-0 gap-1 text-xs">
                        <button
                          type="button"
                          aria-label={`Move ${requiredDocument.label} up`}
                          disabled={documentIndex === 0}
                          onClick={() => moveDocument(documentIndex, -1)}
                          className="rounded border border-line px-1.5 py-0.5 disabled:opacity-40"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          aria-label={`Move ${requiredDocument.label} down`}
                          disabled={documentIndex === countryProduct.requiredDocuments.length - 1}
                          onClick={() => moveDocument(documentIndex, 1)}
                          className="rounded border border-line px-1.5 py-0.5 disabled:opacity-40"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          aria-label={`Remove ${requiredDocument.label}`}
                          onClick={() => removeDocument(documentIndex)}
                          className="rounded border border-line px-1.5 py-0.5 text-rgs-red"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                    <select
                      aria-label={`Portal upload for ${requiredDocument.label}`}
                      className={`${inputClasses} mt-2`}
                      value={requiredDocument.portalDocType ?? ""}
                      onChange={(changeEvent) =>
                        setPortalDocType(documentIndex, changeEvent.target.value)
                      }
                    >
                      <option value="">—</option>
                      {DOC_TYPES.map((docType) => (
                        <option key={docType} value={docType}>
                          {docType} ({DOC_TYPE_LABELS[docType]})
                        </option>
                      ))}
                    </select>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex gap-2">
              <input
                type="text"
                aria-label="Document label"
                className={inputClasses}
                placeholder="e.g. Office form"
                value={newDocumentLabel}
                onChange={(changeEvent) => {
                  setNewDocumentLabel(changeEvent.target.value);
                  setDocumentError(null);
                }}
                onKeyDown={(keyEvent) => {
                  if (keyEvent.key === "Enter") {
                    keyEvent.preventDefault();
                    addDocument();
                  }
                }}
              />
              <button
                type="button"
                onClick={addDocument}
                className="shrink-0 rounded-full border border-line px-4 py-2 text-sm font-semibold hover:border-ink transition-colors"
              >
                Add document
              </button>
            </div>
            {documentError && <p className="mt-1 text-xs text-rgs-red">{documentError}</p>}
          </div>

          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={countryProduct.active}
              onChange={(changeEvent) =>
                onChange({ ...countryProduct, active: changeEvent.target.checked })
              }
            />
            On website (shown on marketing / portal)
          </label>

          {formError && (
            <p className="rounded-xl border border-rgs-red/30 bg-rgs-red/5 px-3 py-2 text-sm text-rgs-red">
              {formError}
            </p>
          )}
        </div>
        <div className="border-t border-line px-5 py-4">
          <button
            type="button"
            disabled={isSaving}
            onClick={onSave}
            className="w-full rounded-full bg-ink px-4 py-3 text-sm font-semibold text-paper hover:bg-ink/90 disabled:opacity-60"
          >
            {isSaving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

function CsvImportDrawer({
  previewRows,
  acceptedRowNumbers,
  isImporting,
  importProgress,
  importFailures,
  onClose,
  onToggleRow,
  onConfirm,
}: {
  previewRows: ImportPreviewRow[];
  acceptedRowNumbers: Set<number>;
  isImporting: boolean;
  importProgress: { completed: number; total: number } | null;
  importFailures: Array<{ rowNumber: number; countryName: string; message: string }>;
  onClose: () => void;
  onToggleRow: (rowNumber: number, isAccepted: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const actionableCount = previewRows.filter(
    (previewRow) =>
      (previewRow.kind === "changed" || previewRow.kind === "new") &&
      acceptedRowNumbers.has(previewRow.rowNumber),
  ).length;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-ink/40">
      <div className="flex h-full w-full max-w-2xl flex-col bg-paper shadow-xl">
        <div className="flex items-center justify-between border-b border-line px-5 py-4">
          <div>
            <h2 className="font-bold">Import CSV preview</h2>
            <p className="mt-0.5 text-xs text-ink-soft">
              Validate with schema, accept rows, then PUT sequentially. No deletes.
            </p>
          </div>
          <button
            type="button"
            disabled={isImporting}
            onClick={onClose}
            className="text-sm text-ink-soft disabled:opacity-50"
          >
            Close
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-line text-ink-soft">
              <tr>
                <th className="py-2 pr-2 font-medium">Accept</th>
                <th className="py-2 pr-2 font-medium">Row</th>
                <th className="py-2 pr-2 font-medium">Country</th>
                <th className="py-2 pr-2 font-medium">Diff</th>
                <th className="py-2 font-medium">Notes</th>
              </tr>
            </thead>
            <tbody>
              {previewRows.map((previewRow) => {
                const canAccept =
                  previewRow.kind === "changed" || previewRow.kind === "new";
                const rowHighlight =
                  previewRow.kind === "changed"
                    ? "bg-amber-50"
                    : previewRow.kind === "new"
                      ? "bg-emerald-50"
                      : previewRow.kind === "invalid"
                        ? "bg-rgs-red/5"
                        : "";
                return (
                  <tr
                    key={previewRow.rowNumber}
                    className={`border-b border-line last:border-0 ${rowHighlight}`}
                  >
                    <td className="py-2 pr-2">
                      {canAccept ? (
                        <input
                          type="checkbox"
                          disabled={isImporting}
                          checked={acceptedRowNumbers.has(previewRow.rowNumber)}
                          onChange={(changeEvent) =>
                            onToggleRow(previewRow.rowNumber, changeEvent.target.checked)
                          }
                        />
                      ) : (
                        <span className="text-ink-soft">—</span>
                      )}
                    </td>
                    <td className="py-2 pr-2 mrz text-xs">{previewRow.rowNumber}</td>
                    <td className="py-2 pr-2 font-medium">
                      {previewRow.product?.countryName ??
                        previewRow.existingProduct?.countryName ??
                        "—"}
                    </td>
                    <td className="py-2 pr-2 text-xs font-semibold uppercase tracking-wide">
                      {previewRow.kind}
                    </td>
                    <td className="py-2 text-xs text-ink-soft">
                      {previewRow.validationError ??
                        (previewRow.kind === "changed"
                          ? "Will overwrite existing row"
                          : previewRow.kind === "new"
                            ? "New product code"
                            : previewRow.kind === "unchanged"
                              ? "Identical — skipped"
                              : "")}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {importProgress && (
            <p className="mt-4 text-sm text-ink-soft">
              Progress: {importProgress.completed} / {importProgress.total}
            </p>
          )}

          {importFailures.length > 0 && (
            <div className="mt-4 space-y-1 rounded-xl border border-rgs-red/30 bg-rgs-red/5 px-3 py-2 text-sm text-rgs-red">
              <p className="font-semibold">Failures</p>
              {importFailures.map((failure) => (
                <p key={`${failure.rowNumber}-${failure.message}`}>
                  Row {failure.rowNumber} ({failure.countryName}): {failure.message}
                </p>
              ))}
            </div>
          )}
        </div>

        <div className="border-t border-line px-5 py-4">
          <button
            type="button"
            disabled={isImporting || actionableCount === 0}
            onClick={() => void onConfirm()}
            className="w-full rounded-full bg-ink px-4 py-3 text-sm font-semibold text-paper hover:bg-ink/90 disabled:opacity-60"
          >
            {isImporting
              ? `Saving ${importProgress?.completed ?? 0}/${importProgress?.total ?? 0}…`
              : `Apply ${actionableCount} accepted row${actionableCount === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </div>
  );
}

