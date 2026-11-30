import { crm } from "@rgs/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../../lib/auth";
import { toServerLedgerFilters, type ClientOnlyLedgerFilters } from "../ledger/filters";
import { crmClient, type LedgerLoad, type LedgerQueryFilters } from "./crmClient";

/**
 * Query keys are namespaced under "crm" so nothing here can collide with the
 * visa-platform pages sharing this QueryClient.
 */
export const crmQueryKeys = {
  // Sorted on a COPY: `listLedgerRows` already canonicalizes (dedupes and
  // sorts) the same status list server-side (R9), so a client key built from
  // the caller's own order would treat ["NEW","SUBMITTED"] and
  // ["SUBMITTED","NEW"] as two different queries for one identical server
  // response -- harmless on its own, but a later invalidation keyed off the
  // canonical order would then miss the entry built from the other order.
  // `[...statuses].sort()` never touches the array the caller passed in.
  //
  // The fourth segment fingerprints the server-side filters beyond
  // status/partner (search, country, ...), so changing one refetches instead
  // of serving another filter set's rows. It is "" when none are sent, which
  // keeps the key for a plain status/partner query exactly as it was; the
  // `["crm", "ledger"]` prefix mutations invalidate by is untouched.
  ledger: (
    statuses: crm.CaseStatus[],
    partnerId: string | undefined,
    extraFilters: Omit<LedgerQueryFilters, "statuses" | "partnerId"> = {},
  ) =>
    ["crm", "ledger", [...statuses].sort().join(","), partnerId ?? "", ledgerFiltersFingerprint(extraFilters)] as const,
  case: (caseId: string) => ["crm", "case", caseId] as const,
  caseEvents: (caseId: string) => ["crm", "case", caseId, "events"] as const,
  partners: () => ["crm", "partners"] as const,
  // NOT under ["crm", "ledger"]: mutations.ts rewrites every query under that
  // prefix as a LedgerLoad, and a counts object there would be corrupted.
  caseStatusCounts: () => ["crm", "case-status-counts"] as const,
  reviewSummary: () => ["crm", "review", "summary"] as const,
  reviewGroups: () => ["crm", "review", "groups"] as const,
  reviewItem: (reviewItemId: string) => ["crm", "review", reviewItemId] as const,
  proposals: () => ["crm", "proposals"] as const,
  statusEmailTemplates: () => ["crm", "status-email-templates"] as const,
  memories: (scope: string, partnerId: string | undefined) =>
    ["crm", "memories", scope, partnerId ?? ""] as const,
};

/** Stable string for a filter set: fixed key order, billing statuses sorted, empties dropped. */
export function ledgerFiltersFingerprint(extraFilters: Omit<LedgerQueryFilters, "statuses" | "partnerId">): string {
  const parts: string[] = [];
  if (extraFilters.destinationCountry) parts.push(`country=${extraFilters.destinationCountry}`);
  if (extraFilters.caseType) parts.push(`caseType=${extraFilters.caseType}`);
  if (extraFilters.billingStatuses && extraFilters.billingStatuses.length > 0) {
    parts.push(`billing=${[...extraFilters.billingStatuses].sort().join(",")}`);
  }
  if (extraFilters.appointmentDateOn) parts.push(`appt=${extraFilters.appointmentDateOn}`);
  if (extraFilters.expectedCollectionDateOn) parts.push(`collect=${extraFilters.expectedCollectionDateOn}`);
  if (extraFilters.search) parts.push(`search=${extraFilters.search}`);
  return parts.join("|");
}

/**
 * Streams ledger pages into the query cache as they arrive so the first ~500
 * rows can paint while later pages keep loading. `isFetching` stays true
 * until the walk finishes; callers treat `data !== undefined` as "ready to
 * show rows" rather than waiting on `isLoading` alone.
 */
export function useLedgerRows(
  statuses: crm.CaseStatus[],
  partnerId?: string,
  clientFilters?: ClientOnlyLedgerFilters,
) {
  const { idToken } = useAuth();
  const queryClient = useQueryClient();
  // The extra filters ride on the query string — see toServerLedgerFilters.
  const serverFilters = toServerLedgerFilters(clientFilters);
  const queryKey = crmQueryKeys.ledger(statuses, partnerId, serverFilters);

  const query = useQuery({
    queryKey,
    queryFn: async (): Promise<LedgerLoad> => {
      let latestLoad: LedgerLoad | undefined;
      const finalLoad = await crmClient.loadLedger(
        idToken!,
        { statuses, ...(partnerId ? { partnerId } : {}), ...serverFilters },
        {
          onPage(partialLoad) {
            latestLoad = partialLoad;
            queryClient.setQueryData(queryKey, partialLoad);
          },
        },
      );
      return latestLoad ?? finalLoad;
    },
    enabled: idToken !== null,
    // The ledger is a 1.4 MB read; the app's 30s default would re-fetch it
    // every time a desk agent tabs back. Five minutes, and every mutation
    // invalidates it explicitly, so staleness is never how a change appears.
    staleTime: 5 * 60_000,
  });

  return {
    ...query,
    /** True after the first page landed while later pages are still in flight. */
    isFetchingMore: query.isFetching && query.data !== undefined,
  };
}

export function useCase(caseId: string) {
  const { idToken } = useAuth();
  return useQuery({
    queryKey: crmQueryKeys.case(caseId),
    queryFn: () => crmClient.getCase(idToken!, caseId),
    enabled: idToken !== null,
  });
}

export function useCaseEvents(caseId: string) {
  const { idToken } = useAuth();
  return useQuery({
    queryKey: crmQueryKeys.caseEvents(caseId),
    queryFn: () => crmClient.listCaseEvents(idToken!, caseId),
    enabled: idToken !== null,
  });
}

export function useCaseStatusCounts() {
  const { idToken } = useAuth();
  return useQuery({
    queryKey: crmQueryKeys.caseStatusCounts(),
    queryFn: () => crmClient.getCaseStatusCounts(idToken!),
    enabled: idToken !== null,
  });
}

export function usePartners() {
  const { idToken } = useAuth();
  return useQuery({
    queryKey: crmQueryKeys.partners(),
    queryFn: () => crmClient.listPartners(idToken!),
    enabled: idToken !== null,
  });
}

export function useReviewSummary() {
  const { idToken } = useAuth();
  return useQuery({
    queryKey: crmQueryKeys.reviewSummary(),
    queryFn: () => crmClient.fetchReviewSummary(idToken!),
    enabled: idToken !== null,
  });
}

export function useReviewGroups() {
  const { idToken } = useAuth();
  return useQuery({
    queryKey: crmQueryKeys.reviewGroups(),
    queryFn: () => crmClient.listReviewGroups(idToken!),
    enabled: idToken !== null,
  });
}

export function useReviewItem(reviewItemId: string) {
  const { idToken } = useAuth();
  return useQuery({
    queryKey: crmQueryKeys.reviewItem(reviewItemId),
    queryFn: () => crmClient.getReviewItem(idToken!, reviewItemId),
    enabled: idToken !== null,
  });
}

export function useProposals() {
  const { idToken } = useAuth();
  return useQuery({
    queryKey: crmQueryKeys.proposals(),
    queryFn: () => crmClient.listProposals(idToken!),
    enabled: idToken !== null,
  });
}

export function useMemories(scope: "ORG" | "PARTNER" | "USER", partnerId?: string) {
  const { idToken } = useAuth();
  return useQuery({
    queryKey: crmQueryKeys.memories(scope, partnerId),
    queryFn: () => crmClient.listMemories(idToken!, scope, partnerId),
    enabled: idToken !== null,
  });
}
