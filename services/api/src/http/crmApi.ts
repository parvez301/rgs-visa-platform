import { crm } from "@rgs/shared";
import { z } from "zod";
import type { AppContext } from "../lib/context";
import { badRequest, notFound } from "../lib/errors";
import { isRealIsoDate } from "../lib/isoDate";
import {
  changeApplicantCustody,
  changeApplicantOutcome,
  changeBillingStatus,
  changeCaseStatus,
  createCase,
  getCase,
  listCasesByPartner,
  countCasesByField,
  listCasesByStatus,
  updateCaseDetails,
  type UpdateCaseDetailsInput,
} from "../domain/crm/cases";
import {
  ensureCaseDocumentChecklist,
  setCaseDocumentCheckState,
} from "../domain/crm/caseDocumentChecklist";
import { addApplicant, removeApplicant, updateApplicantDetails } from "../domain/crm/applicantEdits";
import { buildCaseExportRows } from "../domain/crm/caseExport";
import { generateCaseInvoice } from "../domain/crm/caseInvoice";
import { addLineItem } from "../domain/crm/lineItems";
import { setApplicantCourier } from "../domain/crm/applicantCourier";
import { runAppointmentReminders } from "../domain/crm/appointmentReminders";
import { listCaseEvents } from "../domain/crm/crmEvents";
import { DEFAULT_TENANT_ID } from "../domain/crm/keys";
import { DEFAULT_LEDGER_PAGE_LIMIT, MAX_LEDGER_PAGE_LIMIT } from "../domain/crm/ledger";
import { listLedgerRowsFromPostgres } from "../domain/crm/ledgerPostgres";
import {
  listOpenReviewGroups,
  resolveReviewGroup,
  type ResolveReviewGroupInput,
} from "../domain/crm/reviewGroups";
import { createPartner, listPartners, updatePartnerContact } from "../domain/crm/partners";
import { listDestinationCountries } from "../domain/crm/destinationCountries";
import {
  getReviewItemOrThrow,
  listReviewItems,
  resolveReviewItem,
  summariseOpenReviewItems,
  type ReviewItemResolution,
} from "../domain/crm/reviewQueue";
import {
  findTravellerByName,
  findTravellerByPassport,
  upsertTraveller,
} from "../domain/crm/travellers";
import {
  getStatusEmailTemplate,
  listStatusEmailTemplates,
  resetStatusEmailTemplate,
  upsertStatusEmailTemplate,
  UNSAVED_TEMPLATE_UPDATED_AT,
} from "../domain/crm/statusEmailTemplates";
import { resolveCaseTravellers } from "../domain/crm/caseTravellers";
import { Router, parseBody, parseQueryParam } from "./router";
import { requireScreen, requireWrite } from "./adminAccess";

const CreatePartnerBody = z.object({
  canonicalName: z.string().min(1),
  partnerType: z.enum(crm.PARTNER_TYPES).optional(),
  aliases: z.array(z.string()).optional(),
  notes: z.string().optional(),
  contactPhone: z.string().optional(),
  contactEmail: z.string().email().optional(),
  contactWhatsapp: z.string().optional(),
});

const UpdatePartnerContactBody = z.object({
  contactEmail: z.string().trim().email().nullable().optional(),
  contactPhone: z.string().trim().min(1).nullable().optional(),
  contactWhatsapp: z.string().trim().min(1).nullable().optional(),
});

/**
 * YYYY-MM-DD naming a real calendar day. The bare pattern lets 2026-02-30
 * through, which Postgres' ::date cast refuses -- a 500 for a caller mistake.
 */
const realIsoDateBody = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .refine(isRealIsoDate, "expected a real calendar date");

const CreateCaseBody = z.object({
  caseRef: z.string().min(1),
  caseType: z.enum(crm.CASE_TYPES),
  partnerId: z.string().min(1),
  destinationCountry: z.string().length(2),
  visaType: z.enum(crm.VISA_TYPES).optional(),
  entryType: z.enum(crm.ENTRY_TYPES).optional(),
  processing: z.enum(crm.PROCESSING_SPEEDS).optional(),
  receivedDate: realIsoDateBody,
  submissionDate: realIsoDateBody.optional(),
  expectedCollectionDate: realIsoDateBody.optional(),
  remarks: z.string().trim().min(1).max(2000).optional(),
  groupName: z.string().trim().min(1).max(120).optional(),
  clientEmail: z.string().trim().email().optional(),
  applicants: z
    .array(
      z.object({
        applicantRef: z.string().min(1),
        travellerId: z.string().min(1),
        passportNumber: z.string().optional(),
        refNo: z.string().trim().min(1).max(40).optional(),
      }),
    )
    .min(1),
});

const UpsertTravellerBody = z.object({
  fullName: z.string().min(1),
  passportNumber: z.string().optional(),
  dateOfBirth: realIsoDateBody.optional(),
  phone: z.string().optional(),
});

const isoDateBody = realIsoDateBody;

/**
 * Every plain field `updateCaseDetails` may touch, written out by name.
 * NOT a passthrough of the request body: `caseStatus`, per-applicant `custody`,
 * per-applicant `outcome` and `billingStatus` each have a state machine and
 * their own route, and a general "update any field" body is one forgotten key
 * away from walking around all four. Typed as the domain's own interface below
 * so a drift between the two fails to compile. `null` clears an optional field.
 */
const UpdateCaseDetailsBody = z.object({
  caseRef: z.string().trim().min(1).max(40).optional(),
  caseType: z.enum(crm.CASE_TYPES).optional(),
  partnerId: z.string().min(1).optional(),
  destinationCountry: z.string().length(2).optional(),
  receivedDate: isoDateBody.optional(),
  visaType: z.enum(crm.VISA_TYPES).nullable().optional(),
  entryType: z.enum(crm.ENTRY_TYPES).nullable().optional(),
  processing: z.enum(crm.PROCESSING_SPEEDS).nullable().optional(),
  submissionDate: isoDateBody.nullable().optional(),
  appointmentDate: isoDateBody.nullable().optional(),
  expectedCollectionDate: isoDateBody.nullable().optional(),
  remarks: z.string().trim().min(1).max(2000).nullable().optional(),
  groupName: z.string().trim().min(1).max(120).nullable().optional(),
  clientEmail: z.string().trim().email().nullable().optional(),
  passportCount: z.number().int().min(0).max(99).nullable().optional(),
});

const UpdateApplicantBody = z.object({
  fullName: z.string().trim().min(1).max(120).optional(),
  passportNumber: z.string().trim().min(1).max(20).nullable().optional(),
  refNo: z.string().trim().min(1).max(40).nullable().optional(),
});

const AddApplicantBody = z.object({
  travellerId: z.string().min(1),
  passportNumber: z.string().trim().min(1).max(20).optional(),
  refNo: z.string().trim().min(1).max(40).optional(),
});

const ExportRowsBody = z.object({
  caseIds: z.array(z.string().min(1)).min(1).max(crm.MAX_EXPORT_CASE_IDS),
});
const CaseStatusBody = z.object({ toStatus: z.enum(crm.CASE_STATUSES) });
const BillingStatusBody = z.object({ toBillingStatus: z.enum(crm.BILLING_STATUSES) });
const CustodyBody = z.object({ toCustody: z.enum(crm.CUSTODY_STATUSES) });
const OutcomeBody = z.object({ toOutcome: z.enum(crm.APPLICANT_OUTCOMES) });
const DocumentCheckBody = z.object({
  label: z.string().trim().min(1),
  state: z.enum(crm.DOCUMENT_CHECK_STATES),
});

/**
 * Resolving means closing an open item, so OPEN is not among the destinations
 * even though crm.REVIEW_STATUSES carries it — a "resolution" back to OPEN is
 * a no-op the reviewer did not intend.
 */
const ResolveReviewItemBody = z.object({
  reviewStatus: z.enum(["APPLIED", "DISMISSED"]),
  resolvedValue: z.string().min(1).optional(),
});

/** One raw-value group of the review queue, and what to do with all of it. */
const ResolveReviewGroupBody = z.object({
  reason: z.enum(crm.REVIEW_REASONS),
  fieldName: z.string().min(1),
  rawValue: z.string(),
  reviewStatus: z.enum(["APPLIED", "DISMISSED"]),
  resolvedValue: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

/**
 * API Gateway v2 collapses a repeated query parameter into one comma-joined
 * string, and RequestContext.queryParams is Record<string, string> -- so
 * "repeatable status" is `?status=NEW,SUBMITTED`, split here. An unrecognised
 * value is a 400 naming it, never a quiet fall back to "all": a typo that
 * silently widens the filter shows an operator rows they filtered out.
 */
function parseLedgerStatuses(rawStatuses: string | undefined): crm.CaseStatus[] {
  if (rawStatuses === undefined || rawStatuses.trim() === "") return [...crm.CASE_STATUSES];
  const requestedStatuses = rawStatuses.split(",").map((statusName) => statusName.trim());
  const parsedStatuses: crm.CaseStatus[] = [];
  for (const requestedStatus of requestedStatuses) {
    const matchedStatus = crm.CASE_STATUSES.find((caseStatus) => caseStatus === requestedStatus);
    if (matchedStatus === undefined) {
      // `?status=,` or `?status=NEW,` yields an empty-string token here. Named
      // explicitly rather than interpolated blank, or the 400 reads as
      // "Unknown case status " with nothing after it -- correct but useless.
      const describedToken = requestedStatus === "" ? "(blank)" : requestedStatus;
      throw badRequest(`Unknown case status ${describedToken}`);
    }
    if (!parsedStatuses.includes(matchedStatus)) parsedStatuses.push(matchedStatus);
  }
  return parsedStatuses;
}

/** A blank query value is "not supplied", not a filter on the empty string. */
function nonBlankQueryParam(rawValue: string | undefined): string | undefined {
  const trimmedValue = rawValue?.trim();
  return trimmedValue === undefined || trimmedValue === "" ? undefined : trimmedValue;
}

/** `?lineItemIndexes=0,2` → `[0, 2]`. Absent/blank → undefined (invoice all lines). */
function parseLineItemIndexesQuery(rawValue: string | undefined): number[] | undefined {
  const trimmedValue = nonBlankQueryParam(rawValue);
  if (trimmedValue === undefined) return undefined;
  const indexes: number[] = [];
  for (const token of trimmedValue.split(",")) {
    const trimmedToken = token.trim();
    if (trimmedToken === "") {
      throw badRequest("lineItemIndexes contains a blank entry");
    }
    const parsedIndex = Number(trimmedToken);
    if (!Number.isInteger(parsedIndex)) {
      throw badRequest(`lineItemIndexes entry ${trimmedToken} is not an integer`);
    }
    indexes.push(parsedIndex);
  }
  return indexes;
}

/**
 * Combined ledger filters. An unrecognised enum value is a 400 naming it.
 * Dates are validated by the domain function (real calendar day, 400 otherwise).
 */
function parsePostgresLedgerFilters(queryParams: Record<string, string>): {
  destinationCountry?: string;
  caseType?: crm.CaseType;
  billingStatuses?: crm.BillingStatus[];
  appointmentDateOn?: string;
  expectedCollectionDateOn?: string;
  search?: string;
} {
  const destinationCountry = nonBlankQueryParam(queryParams["destinationCountry"]);
  if (destinationCountry !== undefined && !/^[A-Za-z]{2}$/.test(destinationCountry)) {
    throw badRequest(`destinationCountry must be a 2-letter country code, got ${destinationCountry}`);
  }
  const rawCaseType = nonBlankQueryParam(queryParams["caseType"]);
  const caseType = rawCaseType === undefined ? undefined : crm.CASE_TYPES.find((value) => value === rawCaseType);
  if (rawCaseType !== undefined && caseType === undefined) {
    throw badRequest(`Unknown case type ${rawCaseType}`);
  }
  const rawBillingStatuses = nonBlankQueryParam(queryParams["billingStatus"]);
  const billingStatuses: crm.BillingStatus[] = [];
  for (const requestedBillingStatus of rawBillingStatuses?.split(",") ?? []) {
    const trimmedBillingStatus = requestedBillingStatus.trim();
    const matchedBillingStatus = crm.BILLING_STATUSES.find(
      (billingStatus) => billingStatus === trimmedBillingStatus,
    );
    if (matchedBillingStatus === undefined) {
      throw badRequest(
        `Unknown billing status ${trimmedBillingStatus === "" ? "(blank)" : trimmedBillingStatus}`,
      );
    }
    if (!billingStatuses.includes(matchedBillingStatus)) billingStatuses.push(matchedBillingStatus);
  }
  const appointmentDateOn = nonBlankQueryParam(queryParams["appointmentDateOn"]);
  const expectedCollectionDateOn = nonBlankQueryParam(queryParams["expectedCollectionDateOn"]);
  const search = nonBlankQueryParam(queryParams["search"]);
  return {
    ...(destinationCountry !== undefined ? { destinationCountry: destinationCountry.toUpperCase() } : {}),
    ...(caseType !== undefined ? { caseType } : {}),
    ...(billingStatuses.length > 0 ? { billingStatuses } : {}),
    ...(appointmentDateOn !== undefined ? { appointmentDateOn } : {}),
    ...(expectedCollectionDateOn !== undefined ? { expectedCollectionDateOn } : {}),
    ...(search !== undefined ? { search } : {}),
  };
}

const CaseStatusPathParamSchema = z.enum(crm.CASE_STATUSES);

function parseCaseStatusPathParam(rawCaseStatus: string): crm.CaseStatus {
  const parsed = CaseStatusPathParamSchema.safeParse(rawCaseStatus);
  if (!parsed.success) {
    throw badRequest(`Unknown case status ${rawCaseStatus}`);
  }
  return parsed.data;
}

async function readStatusEmailTemplateOrDefault(
  context: AppContext,
  tenantId: string,
  caseStatus: crm.CaseStatus,
): Promise<crm.StatusEmailTemplate> {
  const stored = await getStatusEmailTemplate(context, tenantId, caseStatus);
  if (stored !== undefined) return stored;
  return {
    tenantId,
    caseStatus,
    ...crm.defaultStatusEmailTemplate(caseStatus),
    updatedAt: UNSAVED_TEMPLATE_UPDATED_AT,
    updatedBy: "",
  };
}

const LedgerLimitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(MAX_LEDGER_PAGE_LIMIT)
  .default(DEFAULT_LEDGER_PAGE_LIMIT);

/**
 * Mounted onto the admin router, so these inherit the admin Cognito authorizer
 * and the existing /api/v1/admin/{proxy+} API Gateway route — no CDK change.
 * PUT, never PATCH: PATCH is not among the routed admin methods.
 */
export function registerCrmRoutes(router: Router, context: AppContext): Router {
  const tenantId = DEFAULT_TENANT_ID;

  return router
    .add("GET", "/api/v1/admin/crm/partners", async (requestContext) => {
      requireScreen(requestContext, "crm");
      // { partners, unreadablePartnerIds } — a row that would not parse is
      // named in the response rather than silently missing from it, and never
      // takes the whole tenant's partner list down with it.
      return listPartners(context, tenantId);
    })
    .add("POST", "/api/v1/admin/crm/partners", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const body = parseBody(CreatePartnerBody, requestContext.body);
      return createPartner(context, tenantId, body, requestContext.callerEmail);
    })
    .add("PUT", "/api/v1/admin/crm/partners/{partnerId}/contact", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const body = parseBody(UpdatePartnerContactBody, requestContext.body);
      return updatePartnerContact(context, tenantId, requestContext.pathParams["partnerId"]!, body);
    })
    // CRM-121: how many cases sit in each status, tenant-wide, for the Cases
    // dashboard's status dropdown. One grouped query; no case is read.
    .add("GET", "/api/v1/admin/crm/case-status-counts", async (requestContext) => {
      requireScreen(requestContext, "crm");
      const statusCounts = await countCasesByField(context, tenantId, "caseStatus");
      return { counts: statusCounts.counts, total: statusCounts.total };
    })
    .add("GET", "/api/v1/admin/crm/destination-countries", async (requestContext) => {
      requireScreen(requestContext, "crm");
      return { countries: await listDestinationCountries(context) };
    })
    .add("POST", "/api/v1/admin/crm/travellers", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const body = parseBody(UpsertTravellerBody, requestContext.body);
      return upsertTraveller(context, tenantId, body);
    })
    .add(
      "GET",
      "/api/v1/admin/crm/travellers/by-passport/{passportNumber}",
      async (requestContext) => {
        requireScreen(requestContext, "crm");
        const traveller = await findTravellerByPassport(
          context,
          tenantId,
          requestContext.pathParams["passportNumber"]!,
        );
        if (!traveller) throw notFound("Traveller");
        return traveller;
      },
    )
    .add(
      "GET",
      "/api/v1/admin/crm/travellers/by-name/{fullName}",
      async (requestContext) => {
        requireScreen(requestContext, "crm");
        const traveller = await findTravellerByName(
          context,
          tenantId,
          requestContext.pathParams["fullName"]!,
        );
        if (!traveller) throw notFound("Traveller");
        return traveller;
      },
    )
    .add("GET", "/api/v1/admin/crm/cases", async (requestContext) => {
      requireScreen(requestContext, "crm");
      const requestedStatus = requestContext.queryParams["status"] ?? "NEW";
      if (!crm.CASE_STATUSES.includes(requestedStatus as crm.CaseStatus)) {
        throw badRequest(`Unknown case status ${requestedStatus}`);
      }
      // { cases, unreadableCaseIds } — a row the store could not reassemble is
      // named in the response rather than silently missing from it.
      return listCasesByStatus(context, tenantId, requestedStatus as crm.CaseStatus);
    })
    .add("GET", "/api/v1/admin/crm/cases/by-partner/{partnerId}", async (requestContext) => {
      requireScreen(requestContext, "crm");
      return listCasesByPartner(context, tenantId, requestContext.pathParams["partnerId"]!);
    })
    .add("POST", "/api/v1/admin/crm/cases", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const body = parseBody(CreateCaseBody, requestContext.body);
      return createCase(context, tenantId, body, requestContext.callerEmail);
    })
    // BEFORE "/api/v1/admin/crm/cases/{caseId}", and it must stay that way:
    // Router.match returns the first route whose segment count and literals
    // match, both paths are six segments, and registered after it this route
    // would be answered by getCase with caseId="ledger" -- a 404 that looks
    // like a missing case. A test in crmApi.test.ts asserts the order.
    .add("GET", "/api/v1/admin/crm/cases/ledger", async (requestContext) => {
      requireScreen(requestContext, "crm");
      const partnerId = requestContext.queryParams["partnerId"];
      const statuses = parseLedgerStatuses(requestContext.queryParams["status"]);
      const limit = parseQueryParam(
        LedgerLimitSchema,
        "limit",
        requestContext.queryParams["limit"],
      );
      const cursor = requestContext.queryParams["cursor"];

      const postgresFilters = parsePostgresLedgerFilters(requestContext.queryParams);
      const postgresPage = await listLedgerRowsFromPostgres(context.sql, tenantId, {
        statuses,
        ...(partnerId !== undefined && partnerId !== "" ? { partnerId } : {}),
        ...postgresFilters,
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      return {
        ...postgresPage,
        // Every filter here is a WHERE clause, so status and partner apply
        // together and appliedQuery names each one that ran.
        appliedQuery: {
          statuses,
          ...(partnerId !== undefined && partnerId !== "" ? { partnerId } : {}),
          ...postgresFilters,
          limit,
        },
      };
    })
    // A POST only because the id list does not fit a query string. Reads
    // only, so gated on the screen, not on write. Registered BEFORE
    // POST "/cases/{caseId}"-shaped routes for the same first-match reason
    // as the ledger route above.
    .add("POST", "/api/v1/admin/crm/cases/export-rows", async (requestContext) => {
      requireScreen(requestContext, "crm");
      const body = parseBody(ExportRowsBody, requestContext.body);
      return buildCaseExportRows(context, tenantId, [...new Set(body.caseIds)]);
    })
    .add("GET", "/api/v1/admin/crm/cases/{caseId}", async (requestContext) => {
      requireScreen(requestContext, "crm");
      const crmCase = await getCase(context, tenantId, requestContext.pathParams["caseId"]!);
      // Names ride on the single-case read only (spec 2026-09-25 §4.4). The
      // mutation routes still answer a bare CrmCase; the admin refetches this
      // route after every settled write, so the names come back on their own.
      const travellers = await resolveCaseTravellers(context, tenantId, crmCase.applicants);
      return { ...crmCase, travellers };
    })
    .add("PUT", "/api/v1/admin/crm/cases/{caseId}", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const input: UpdateCaseDetailsInput = parseBody(UpdateCaseDetailsBody, requestContext.body);
      return updateCaseDetails(
        context,
        tenantId,
        requestContext.pathParams["caseId"]!,
        input,
        requestContext.callerEmail,
      );
    })
    .add("GET", "/api/v1/admin/crm/cases/{caseId}/events", async (requestContext) => {
      requireScreen(requestContext, "crm");
      return {
        events: await listCaseEvents(context, tenantId, requestContext.pathParams["caseId"]!),
      };
    })
    .add("PUT", "/api/v1/admin/crm/cases/{caseId}/status", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const body = parseBody(CaseStatusBody, requestContext.body);
      return changeCaseStatus(
        context,
        tenantId,
        requestContext.pathParams["caseId"]!,
        body.toStatus,
        requestContext.callerEmail,
      );
    })
    .add("PUT", "/api/v1/admin/crm/cases/{caseId}/billing", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const body = parseBody(BillingStatusBody, requestContext.body);
      return changeBillingStatus(
        context,
        tenantId,
        requestContext.pathParams["caseId"]!,
        body.toBillingStatus,
        requestContext.callerEmail,
      );
    })
    .add("POST", "/api/v1/admin/crm/cases/{caseId}/document-checklist/ensure", async (requestContext) => {
      requireWrite(requestContext, "crm");
      return ensureCaseDocumentChecklist(
        context,
        tenantId,
        requestContext.pathParams["caseId"]!,
        requestContext.callerEmail,
      );
    })
    .add("PUT", "/api/v1/admin/crm/cases/{caseId}/document-checklist", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const body = parseBody(DocumentCheckBody, requestContext.body);
      return setCaseDocumentCheckState(
        context,
        tenantId,
        requestContext.pathParams["caseId"]!,
        body.label,
        body.state,
        requestContext.callerEmail,
      );
    })
    .add("POST", "/api/v1/admin/crm/cases/{caseId}/line-items", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const body = parseBody(crm.AddLineItemBodySchema, requestContext.body);
      return addLineItem(
        context,
        tenantId,
        requestContext.pathParams["caseId"]!,
        body,
        requestContext.callerEmail,
      );
    })
    // A GET, but `generateCaseInvoice` stamps an INVOICE_GENERATED event into
    // case history, so it is gated as a write.
    .add("GET", "/api/v1/admin/crm/cases/{caseId}/invoice", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const lineItemIndexes = parseLineItemIndexesQuery(
        requestContext.queryParams["lineItemIndexes"],
      );
      return generateCaseInvoice(
        context,
        tenantId,
        requestContext.pathParams["caseId"]!,
        requestContext.callerEmail,
        lineItemIndexes === undefined ? {} : { lineItemIndexes },
      );
    })
    .add("POST", "/api/v1/admin/crm/appointment-reminders/run", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const todayIso = context.now().toISOString().slice(0, 10);
      return runAppointmentReminders(
        context,
        tenantId,
        todayIso,
        requestContext.callerEmail,
      );
    })
    .add("GET", "/api/v1/admin/crm/status-email-templates", async (requestContext) => {
      requireScreen(requestContext, "crm");
      return { templates: await listStatusEmailTemplates(context, tenantId) };
    })
    .add("GET", "/api/v1/admin/crm/status-email-templates/{caseStatus}", async (requestContext) => {
      requireScreen(requestContext, "crm");
      const caseStatus = parseCaseStatusPathParam(requestContext.pathParams["caseStatus"]!);
      return readStatusEmailTemplateOrDefault(context, tenantId, caseStatus);
    })
    .add("PUT", "/api/v1/admin/crm/status-email-templates/{caseStatus}", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const caseStatus = parseCaseStatusPathParam(requestContext.pathParams["caseStatus"]!);
      const body = parseBody(crm.UpsertStatusEmailTemplateBodySchema, requestContext.body);
      return upsertStatusEmailTemplate(
        context,
        tenantId,
        caseStatus,
        body,
        requestContext.callerEmail,
      );
    })
    .add(
      "POST",
      "/api/v1/admin/crm/status-email-templates/{caseStatus}/reset",
      async (requestContext) => {
        requireWrite(requestContext, "crm");
        const caseStatus = parseCaseStatusPathParam(requestContext.pathParams["caseStatus"]!);
        return resetStatusEmailTemplate(
          context,
          tenantId,
          caseStatus,
          requestContext.callerEmail,
        );
      },
    )
    .add(
      "PUT",
      "/api/v1/admin/crm/cases/{caseId}/applicants/{applicantRef}/custody",
      async (requestContext) => {
        requireWrite(requestContext, "crm");
        const body = parseBody(CustodyBody, requestContext.body);
        return changeApplicantCustody(
          context,
          tenantId,
          requestContext.pathParams["caseId"]!,
          requestContext.pathParams["applicantRef"]!,
          body.toCustody,
          requestContext.callerEmail,
        );
      },
    )
    .add(
      "PUT",
      "/api/v1/admin/crm/cases/{caseId}/applicants/{applicantRef}/courier",
      async (requestContext) => {
        requireWrite(requestContext, "crm");
        const body = parseBody(crm.SetApplicantCourierBodySchema, requestContext.body);
        return setApplicantCourier(
          context,
          tenantId,
          requestContext.pathParams["caseId"]!,
          requestContext.pathParams["applicantRef"]!,
          body,
          requestContext.callerEmail,
        );
      },
    )
    .add(
      "PUT",
      "/api/v1/admin/crm/cases/{caseId}/applicants/{applicantRef}/outcome",
      async (requestContext) => {
        requireWrite(requestContext, "crm");
        const body = parseBody(OutcomeBody, requestContext.body);
        return changeApplicantOutcome(
          context,
          tenantId,
          requestContext.pathParams["caseId"]!,
          requestContext.pathParams["applicantRef"]!,
          body.toOutcome,
          requestContext.callerEmail,
        );
      },
    )
    .add("PUT", "/api/v1/admin/crm/cases/{caseId}/applicants/{applicantRef}", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const body = parseBody(UpdateApplicantBody, requestContext.body);
      return updateApplicantDetails(
        context,
        tenantId,
        requestContext.pathParams["caseId"]!,
        requestContext.pathParams["applicantRef"]!,
        body,
        requestContext.callerEmail,
      );
    })
    .add("POST", "/api/v1/admin/crm/cases/{caseId}/applicants", async (requestContext) => {
      requireWrite(requestContext, "crm");
      const body = parseBody(AddApplicantBody, requestContext.body);
      return addApplicant(context, tenantId, requestContext.pathParams["caseId"]!, body, requestContext.callerEmail);
    })
    .add("DELETE", "/api/v1/admin/crm/cases/{caseId}/applicants/{applicantRef}", async (requestContext) => {
      requireWrite(requestContext, "crm");
      return removeApplicant(
        context,
        tenantId,
        requestContext.pathParams["caseId"]!,
        requestContext.pathParams["applicantRef"]!,
        requestContext.callerEmail,
      );
    })
    .add("GET", "/api/v1/admin/crm/review", async (requestContext) => {
      requireScreen(requestContext, "crmReview");
      const requestedStatus = requestContext.queryParams["status"] ?? "OPEN";
      // `find` over the shared tuple narrows to crm.ReviewStatus without a
      // cast. An unrecognised value is a 400, never a quiet fall back to OPEN:
      // a typo that returns the wrong queue looks like an empty queue.
      const parsedStatus = crm.REVIEW_STATUSES.find((status) => status === requestedStatus);
      if (parsedStatus === undefined) {
        throw badRequest(`Unknown review status ${requestedStatus}`);
      }
      // { reviewItems, unreadableReviewItemIds, hasMore } — a row that would
      // not parse is named in the response rather than silently missing from
      // it, exactly as the case and partner listings shape theirs. An item
      // that vanishes from this queue is indistinguishable from one never
      // imported. `hasMore` says the same thing about the page as a whole: a
      // real import fills this queue with thousands of items and the page is
      // capped, so a caller that cannot see the cap cannot know it is looking
      // at 5% of the work.
      return listReviewItems(context, tenantId, parsedStatus);
    })
    // BEFORE "/api/v1/admin/crm/review/{reviewItemId}" -- same six-segment
    // collision as the ledger route above, same consequence: registered after
    // it, this answers `getReviewItemOrThrow("summary")` and 404s.
    .add("GET", "/api/v1/admin/crm/review/summary", async (requestContext) => {
      requireScreen(requestContext, "crmReview");
      return summariseOpenReviewItems(context, tenantId);
    })
    // Same six-segment collision as /review/summary; must also stay before
    // "/api/v1/admin/crm/review/{reviewItemId}".
    .add("GET", "/api/v1/admin/crm/review/groups", async (requestContext) => {
      requireScreen(requestContext, "crmReview");
      return listOpenReviewGroups(context, tenantId);
    })
    .add("POST", "/api/v1/admin/crm/review/groups/resolve", async (requestContext) => {
      requireWrite(requestContext, "crmReview");
      const input: ResolveReviewGroupInput = parseBody(ResolveReviewGroupBody, requestContext.body);
      return resolveReviewGroup(context, tenantId, input, requestContext.callerEmail);
    })
    .add("GET", "/api/v1/admin/crm/review/{reviewItemId}", async (requestContext) => {
      requireScreen(requestContext, "crmReview");
      return getReviewItemOrThrow(
        context,
        tenantId,
        requestContext.pathParams["reviewItemId"]!,
      );
    })
    .add("PUT", "/api/v1/admin/crm/review/{reviewItemId}/resolve", async (requestContext) => {
      requireWrite(requestContext, "crmReview");
      // Typed as the domain's own interface, so a drift between this body
      // schema and what resolveReviewItem accepts fails to compile here.
      const resolution: ReviewItemResolution = parseBody(
        ResolveReviewItemBody,
        requestContext.body,
      );
      return resolveReviewItem(
        context,
        tenantId,
        requestContext.pathParams["reviewItemId"]!,
        resolution,
        requestContext.callerEmail,
      );
    });
}
