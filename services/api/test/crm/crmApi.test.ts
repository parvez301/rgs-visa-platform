import { crm } from "@rgs/shared";
import { afterEach, describe, expect, it } from "vitest";
import type { SqlClient } from "../../src/lib/sql";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { buildTestContext, closeTestContexts, type TestContext } from "../helpers";
import { Router } from "../../src/http/router";
import { registerCrmRoutes } from "../../src/http/crmApi";
import { writeCase } from "../../src/domain/crm/caseStore";
import { recordReviewItem } from "../../src/domain/crm/reviewQueue";
import type { AppContext } from "../../src/lib/context";

afterEach(closeTestContexts);

function buildRouter(context: AppContext): Router {
  return registerCrmRoutes(new Router(), context);
}

function buildEvent(
  method: string,
  path: string,
  body?: unknown,
  queryStringParameters?: Record<string, string>,
): APIGatewayProxyEventV2 {
  return {
    rawPath: path,
    requestContext: {
      http: { method },
      authorizer: {
        jwt: {
          claims: {
            sub: "admin_1",
            email: "ops@rgs.test",
            "cognito:groups": "[\"Owner\"]",
          },
        },
      },
    },
    ...(queryStringParameters ? { queryStringParameters } : {}),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  } as unknown as APIGatewayProxyEventV2;
}

async function call(
  router: Router,
  method: string,
  path: string,
  body?: unknown,
  query?: Record<string, string>,
): Promise<{ statusCode: number; payload: any }> {
  const response = (await router.dispatch(buildEvent(method, path, body, query))) as {
    statusCode: number;
    body: string;
  };
  return { statusCode: response.statusCode, payload: JSON.parse(response.body) };
}

// Mirrors buildEvent, but omits the authorizer claims entirely — the same
// way router.test.ts's "rejects unauthenticated admin calls" constructs an
// unauthenticated request (no `authorizer` key at all, so the router's
// jwtClaims default to {} and callerId becomes "").
function buildUnauthenticatedEvent(
  method: string,
  path: string,
  body?: unknown,
): APIGatewayProxyEventV2 {
  return {
    rawPath: path,
    requestContext: { http: { method } },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  } as unknown as APIGatewayProxyEventV2;
}

async function callUnauthenticated(
  router: Router,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ statusCode: number; payload: any }> {
  const response = (await router.dispatch(buildUnauthenticatedEvent(method, path, body))) as {
    statusCode: number;
    body: string;
  };
  return { statusCode: response.statusCode, payload: JSON.parse(response.body) };
}

/**
 * Cases point at travellers on file, so a case fixture creates its traveller
 * through the traveller route first and uses the id that comes back.
 */
async function seedTraveller(router: Router, fullName: string): Promise<string> {
  const created = await call(router, "POST", "/api/v1/admin/crm/travellers", { fullName });
  return created.payload.travellerId;
}

/**
 * An admin token that carries `sub` but no `email` claim — router.ts defaults
 * callerEmail to "" for it, which is a real shape (apps/admin/src/lib/auth.tsx
 * falls back for the same reason).
 */
function buildEventWithoutEmailClaim(
  method: string,
  path: string,
  body?: unknown,
): APIGatewayProxyEventV2 {
  return {
    rawPath: path,
    requestContext: {
      http: { method },
      authorizer: {
        jwt: { claims: { sub: "admin_1", "cognito:groups": "[\"Owner\"]" } },
      },
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  } as unknown as APIGatewayProxyEventV2;
}

async function callWithoutEmailClaim(
  router: Router,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ statusCode: number; payload: any }> {
  const response = (await router.dispatch(buildEventWithoutEmailClaim(method, path, body))) as {
    statusCode: number;
    body: string;
  };
  return { statusCode: response.statusCode, payload: JSON.parse(response.body) };
}

async function seedLedgerCase(
  context: TestContext,
  caseId: string,
  caseStatus: crm.CaseStatus,
  partnerId = "partner_1",
): Promise<void> {
  await writeCase(
    context,
    crm.CrmCaseSchema.parse({
      tenantId: "rgs",
      caseId,
      caseRef: `RGS-${caseId}`,
      caseType: "VISA",
      visaType: "TOURIST",
      partnerId,
      destinationCountry: "AE",
      caseStatus,
      billingStatus: "UNBILLED",
      receivedDate: "2026-03-04",
      totalInr: 12000,
      applicants: [
        { applicantRef: "A1", travellerId: "trav_1", custody: "WITH_RGS", outcome: "PENDING" },
      ],
      createdAt: "2026-03-04T10:00:00.000Z",
      updatedAt: "2026-03-04T10:00:00.000Z",
    }),
  );
}

describe("crm admin routes", () => {
  it("creates a partner then a case, and reads the case back", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);

    const partnerResponse = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    expect(partnerResponse.statusCode).toBe(200);
    const partnerId = partnerResponse.payload.partnerId;

    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const caseResponse = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });
    expect(caseResponse.statusCode).toBe(200);
    expect(caseResponse.payload.caseStatus).toBe("NEW");

    const caseId = caseResponse.payload.caseId;
    const readResponse = await call(router, "GET", `/api/v1/admin/crm/cases/${caseId}`);
    expect(readResponse.statusCode).toBe(200);
    expect(readResponse.payload.caseRef).toBe("31377");
  });

  it("lists cases by status from the query parameter", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });

    const listed = await call(router, "GET", "/api/v1/admin/crm/cases", undefined, {
      status: "NEW",
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.payload.cases).toHaveLength(1);
    expect(listed.payload.unreadableCaseIds).toEqual([]);
  });

  it("moves the case status through PUT", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });

    const moved = await call(
      router,
      "PUT",
      `/api/v1/admin/crm/cases/${created.payload.caseId}/status`,
      { toStatus: "DOCS_UNDER_REVIEW" },
    );
    expect(moved.statusCode).toBe(200);
    expect(moved.payload.caseStatus).toBe("DOCS_UNDER_REVIEW");
  });

  it("returns 409 for a no-op status change", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });
    const caseId = created.payload.caseId;
    const noop = await call(router, "PUT", `/api/v1/admin/crm/cases/${caseId}/status`, {
      toStatus: "NEW",
    });
    expect(noop.statusCode).toBe(409);
  });

  it("allows reopening a withdrawn case (CRM-114)", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31378",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31378", travellerId }],
    });
    const caseId = created.payload.caseId;
    await call(router, "PUT", `/api/v1/admin/crm/cases/${caseId}/status`, {
      toStatus: "WITHDRAWN",
    });
    const reopened = await call(router, "PUT", `/api/v1/admin/crm/cases/${caseId}/status`, {
      toStatus: "DOCS_UNDER_REVIEW",
    });
    expect(reopened.statusCode).toBe(200);
    expect(reopened.payload.caseStatus).toBe("DOCS_UNDER_REVIEW");
  });

  // The embassy hands a passport back after ops has already marked the case
  // decided. All of these calls are legal — the NEW -> DECIDED skip-ahead is
  // intended, real e-visas are approved with no recorded submission — and
  // DECIDED used to absorb the case from there: every off-ramp requires a LIVE
  // status and the derivation short-circuited on DECIDED, so a case holding a
  // SENT_BACK applicant could only be got rid of by CLOSING a file the embassy
  // had actually returned.
  it("reopens a decided case when a passport comes back, then works and closes it normally", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });
    expect(created.payload.caseStatus).toBe("NEW");
    const caseId = created.payload.caseId;
    const applicantPath = `/api/v1/admin/crm/cases/${caseId}/applicants/31377`;

    const markedDecided = await call(router, "PUT", `/api/v1/admin/crm/cases/${caseId}/status`, {
      toStatus: "DECIDED",
    });
    expect(markedDecided.statusCode).toBe(200);
    expect(markedDecided.payload.caseStatus).toBe("DECIDED");

    // The embassy returns the passport for a correction.
    const sentBack = await call(router, "PUT", `${applicantPath}/outcome`, {
      toOutcome: "SENT_BACK",
    });
    expect(sentBack.statusCode).toBe(200);
    expect(sentBack.payload.applicants[0].outcome).toBe("SENT_BACK");
    // The case is live work again, not a decided file.
    expect(sentBack.payload.caseStatus).toBe("SUBMITTED");

    // ...which means it is back in a queue ops can see, and back within reach
    // of the off-ramps, instead of being stranded.
    const submittedQueue = await call(router, "GET", "/api/v1/admin/crm/cases", undefined, {
      status: "SUBMITTED",
    });
    expect(submittedQueue.payload.cases.map((listedCase: any) => listedCase.caseId)).toEqual([
      caseId,
    ]);

    // Ops corrects the file and resubmits it; the applicant goes back to PENDING.
    const resubmitted = await call(router, "PUT", `${applicantPath}/outcome`, {
      toOutcome: "PENDING",
    });
    expect(resubmitted.statusCode).toBe(200);
    expect(resubmitted.payload.caseStatus).toBe("SUBMITTED");

    // This time the embassy approves it, and the case decides again.
    const approved = await call(router, "PUT", `${applicantPath}/outcome`, {
      toOutcome: "APPROVED",
    });
    expect(approved.payload.caseStatus).toBe("VISA_GRANTED");

    // Passport back with its owner and the bill settled: the case closes itself.
    await call(router, "PUT", `${applicantPath}/custody`, { toCustody: "WITH_RGS" });
    await call(router, "PUT", `${applicantPath}/custody`, { toCustody: "RETURNED" });
    await call(router, "PUT", `/api/v1/admin/crm/cases/${caseId}/billing`, {
      toBillingStatus: "BILL_SENT",
    });
    const paid = await call(router, "PUT", `/api/v1/admin/crm/cases/${caseId}/billing`, {
      toBillingStatus: "PAID",
    });
    expect(paid.payload.caseStatus).toBe("CLOSED");
  });

  it("returns 400 for a body that fails validation", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const bad = await call(router, "PUT", "/api/v1/admin/crm/cases/case_1/status", {
      toStatus: "NOT_A_STATUS",
    });
    expect(bad.statusCode).toBe(400);
  });

  it("returns 404 for a case that does not exist", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const missing = await call(router, "GET", "/api/v1/admin/crm/cases/nope");
    expect(missing.statusCode).toBe(404);
  });

  it("exposes the audit trail for a case", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });
    const events = await call(
      router,
      "GET",
      `/api/v1/admin/crm/cases/${created.payload.caseId}/events`,
    );
    expect(events.statusCode).toBe(200);
    expect(events.payload.events[0].eventType).toBe("CASE_CREATED");
  });

  it("creates a traveller and finds the same one again by passport", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const created = await call(router, "POST", "/api/v1/admin/crm/travellers", {
      fullName: "Umesh Kumar Yadav",
      passportNumber: "Z6931368",
    });
    expect(created.statusCode).toBe(200);

    const found = await call(
      router,
      "GET",
      "/api/v1/admin/crm/travellers/by-passport/Z6931368",
    );
    expect(found.statusCode).toBe(200);
    expect(found.payload.travellerId).toBe(created.payload.travellerId);
  });

  // A traveller is created for every case, so this route is on the critical
  // path for case creation. `min(1)` accepts "   ", CrmTravellerSchema then
  // trims it to "" and rejects it, and an unwrapped ZodError is not an
  // ApiError — the router maps it to a 500. The status code is the assertion:
  // `.rejects.toThrow()` passes for any error, including the 500 shape.
  it("returns 400, not 500, for a traveller name that is only whitespace", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const blankName = await call(router, "POST", "/api/v1/admin/crm/travellers", {
      fullName: "   ",
    });
    expect(blankName.statusCode).toBe(400);
    expect(blankName.payload.code).toBe("BAD_REQUEST");
  });

  it("returns 404 looking up a passport with no traveller", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const missing = await call(
      router,
      "GET",
      "/api/v1/admin/crm/travellers/by-passport/NOPE12345",
    );
    expect(missing.statusCode).toBe(404);
  });

  it("moves applicant custody through PUT", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });
    const moved = await call(
      router,
      "PUT",
      `/api/v1/admin/crm/cases/${created.payload.caseId}/applicants/31377/custody`,
      { toCustody: "WITH_RGS" },
    );
    expect(moved.statusCode).toBe(200);
    expect(moved.payload.applicants[0].custody).toBe("WITH_RGS");
  });

  it("CRM-118: sets and clears an applicant's courier through PUT, and 400s an unknown courier", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31378",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31378", travellerId }],
    });
    const courierPath = `/api/v1/admin/crm/cases/${created.payload.caseId}/applicants/31378/courier`;

    const couriered = await call(router, "PUT", courierPath, { courierMode: "SPEEDPOST", trackingNumber: "EE123IN" });
    expect(couriered.statusCode).toBe(200);
    expect(couriered.payload.applicants[0]).toMatchObject({ courierMode: "SPEEDPOST", trackingNumber: "EE123IN" });

    const cleared = await call(router, "PUT", courierPath, { courierMode: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.payload.applicants[0].courierMode).toBeUndefined();

    const unknown = await call(router, "PUT", courierPath, { courierMode: "FEDEX" });
    expect(unknown.statusCode).toBe(400);
  });

  it("CRM-121: counts cases per status through GET /case-status-counts", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    for (const caseRef of ["41001", "41002"]) {
      await call(router, "POST", "/api/v1/admin/crm/cases", {
        caseRef,
        caseType: "VISA",
        partnerId: partner.payload.partnerId,
        destinationCountry: "BH",
        visaType: "EVISA_TOURIST",
        receivedDate: "2026-01-02",
        applicants: [{ applicantRef: caseRef, travellerId }],
      });
    }

    const counted = await call(router, "GET", "/api/v1/admin/crm/case-status-counts");
    expect(counted.statusCode).toBe(200);
    expect(counted.payload).toEqual({ counts: { NEW: 2 }, total: 2 });
  });

  it("CRM-120: adds a custom-named line item through POST /line-items", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31379",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31379", travellerId }],
    });
    const lineItemsPath = `/api/v1/admin/crm/cases/${created.payload.caseId}/line-items`;

    const added = await call(router, "POST", lineItemsPath, {
      lineItemCode: "CUSTOM",
      customLabel: "Travel insurance",
      quantity: 1,
      unitPriceInr: 900,
    });
    expect(added.statusCode).toBe(200);
    expect(added.payload.lineItems[0]).toMatchObject({ code: "CUSTOM", label: "Travel insurance", amountInr: 900 });

    const unnamed = await call(router, "POST", lineItemsPath, { lineItemCode: "CUSTOM", quantity: 1, unitPriceInr: 1 });
    expect(unnamed.statusCode).toBe(400);
  });

  it("returns 404 moving custody for an applicant that does not exist", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });
    const missing = await call(
      router,
      "PUT",
      `/api/v1/admin/crm/cases/${created.payload.caseId}/applicants/NOT_A_REF/custody`,
      { toCustody: "WITH_RGS" },
    );
    expect(missing.statusCode).toBe(404);
  });

  // --- Authorised addition (1): findTravellerByName + its route. ---
  // 74% of source rows carry no passport number, so name matching is the
  // only dedup path available through the API for that majority — this is
  // the route Plan 3's migration importer needs.
  it("creates a traveller with no passport and finds it again by name", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const created = await call(router, "POST", "/api/v1/admin/crm/travellers", {
      fullName: "No Passport Person",
    });
    expect(created.statusCode).toBe(200);

    const found = await call(
      router,
      "GET",
      `/api/v1/admin/crm/travellers/by-name/${encodeURIComponent("No Passport Person")}`,
    );
    expect(found.statusCode).toBe(200);
    expect(found.payload.travellerId).toBe(created.payload.travellerId);
  });

  it("returns 404 looking up a name with no traveller", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const missing = await call(
      router,
      "GET",
      `/api/v1/admin/crm/travellers/by-name/${encodeURIComponent("Nobody At All")}`,
    );
    expect(missing.statusCode).toBe(404);
  });

  // --- Authorised addition (2): a route for changeApplicantOutcome. ---
  // Task 7 gave the CRM a way to record a visa's outcome; the brief predates
  // it and has no route, so this exercises the route added for it.
  it("changes an applicant's outcome through PUT and derives the case status", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });

    const moved = await call(
      router,
      "PUT",
      `/api/v1/admin/crm/cases/${created.payload.caseId}/applicants/31377/outcome`,
      { toOutcome: "APPROVED" },
    );
    expect(moved.statusCode).toBe(200);
    expect(moved.payload.applicants[0].outcome).toBe("APPROVED");
    // Single applicant, now approved — the derived-status rule (spec §5) fires
    // automatically (an individual reads as VISA_GRANTED, a group as DECIDED),
    // same as custody/billing driving CLOSED.
    expect(moved.payload.caseStatus).toBe("VISA_GRANTED");
  });

  it("returns 404 changing the outcome of an applicant that does not exist", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });
    const missing = await call(
      router,
      "PUT",
      `/api/v1/admin/crm/cases/${created.payload.caseId}/applicants/NOT_A_REF/outcome`,
      { toOutcome: "APPROVED" },
    );
    expect(missing.statusCode).toBe(404);
  });

  it("lists the cases belonging to one partner, and only that partner's", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const ozzy = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const luxe = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Luxe Escape",
    });
    for (const caseRef of ["31377", "31378"]) {
      const travellerId = await seedTraveller(router, `Ozzy Traveller ${caseRef}`);
      await call(router, "POST", "/api/v1/admin/crm/cases", {
        caseRef,
        caseType: "VISA",
        partnerId: ozzy.payload.partnerId,
        destinationCountry: "BH",
        visaType: "EVISA_TOURIST",
        receivedDate: "2026-01-02",
        applicants: [{ applicantRef: caseRef, travellerId }],
      });
    }
    const luxeTravellerId = await seedTraveller(router, "Luxe Traveller");
    await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31999",
      caseType: "VISA",
      partnerId: luxe.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31999", travellerId: luxeTravellerId }],
    });

    const listed = await call(
      router,
      "GET",
      `/api/v1/admin/crm/cases/by-partner/${ozzy.payload.partnerId}`,
    );
    expect(listed.statusCode).toBe(200);
    expect(
      listed.payload.cases.map((listedCase: { caseRef: string }) => listedCase.caseRef).sort(),
    ).toEqual(["31377", "31378"]);
  });

  it("rejects an unauthenticated caller on the by-partner route", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const rejected = await callUnauthenticated(
      router,
      "GET",
      "/api/v1/admin/crm/cases/by-partner/prt_1",
    );
    expect(rejected.statusCode).toBe(403);
  });

  it("returns 404 creating a case for a traveller that does not exist", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const missingTraveller = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId: "trv_totally_made_up" }],
    });
    expect(missingTraveller.statusCode).toBe(404);
  });

  it("creates a case for an admin token that carries no email claim", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await callWithoutEmailClaim(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });
    expect(created.statusCode).toBe(200);
    expect(created.payload.caseRef).toBe("31377");
  });

  // --- One half-written case partition must not take the whole queue down. ---
  it("still lists the healthy cases when one case partition lost its applicants", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const healthy = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    });
    const secondTravellerId = await seedTraveller(router, "Aman Kapoor");
    const corrupted = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31378",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31378", travellerId: secondTravellerId }],
    });
    await writeCase(context, { ...corrupted.payload, applicants: [] });

    const listed = await call(router, "GET", "/api/v1/admin/crm/cases", undefined, {
      status: "NEW",
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.payload.cases.map((listedCase: { caseId: string }) => listedCase.caseId)).toEqual([
      healthy.payload.caseId,
    ]);
    // The skipped row is named in the payload. Without this the case simply is
    // not there, and nothing tells the operator that anything went wrong.
    expect(listed.payload.unreadableCaseIds).toEqual([corrupted.payload.caseId]);

    // The broken case itself is still reported, and as a typed error rather than a 500.
    const broken = await call(
      router,
      "GET",
      `/api/v1/admin/crm/cases/${corrupted.payload.caseId}`,
    );
    expect(broken.statusCode).toBe(409);
    expect(broken.payload.code).toBe("CORRUPT_RECORD");
  });

  // The partner list carries the same blast radius the case queue was fixed
  // for: one bad row used to 500 the list for the whole tenant.
  it("still serves the partner list, naming the row it skipped, when one stored partner will not parse", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const healthy = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Luxe Escape",
    });
    // Indexed into the partner list, but the body has lost its partnerType.
    await context.sql.query(
      `insert into crm_partners (
         tenant_id, partner_id, canonical_name, canonical_key, aliases, created_at, updated_at
       ) values ('rgs', 'prt_half_written', 'Ozzy Travels', $1, '[]'::jsonb,
                 '2026-07-23T10:00:00.000Z', '2026-07-23T10:00:00.000Z')`,
      [crm.normalizePartnerName("Ozzy Travels").canonicalKey ?? ""],
    );

    const listed = await call(router, "GET", "/api/v1/admin/crm/partners");
    expect(listed.statusCode).toBe(200);
    expect(
      listed.payload.partners.map((partner: { partnerId: string }) => partner.partnerId),
    ).toEqual([healthy.payload.partnerId]);
    expect(listed.payload.unreadablePartnerIds).toEqual(["prt_half_written"]);
  });

  // A stored traveller row that will not parse must reach the caller as a
  // typed 409 over HTTP, not a 500. Asserted on the real router response,
  // because the status code is the part that was wrong.
  it("answers 409 rather than 500 when a stored traveller record will not parse", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    // Indexed under its passport, but the body has lost its normalizedName —
    // the shape a half-written row or an older importer leaves behind.
    await context.sql.query(
      `insert into crm_travellers (
         tenant_id, traveller_id, full_name, normalized_name, passport_number, created_at
       ) values ('rgs', 'trv_half_written', '   ', 'UMESH KUMAR YADAV', 'Z6931368',
                 '2026-07-23T10:00:00.000Z')`,
    );

    const looked = await call(
      router,
      "GET",
      "/api/v1/admin/crm/travellers/by-passport/Z6931368",
    );
    expect(looked.statusCode).toBe(409);
    expect(looked.payload.code).toBe("CORRUPT_RECORD");
  });

  // requireAdmin(requestContext) is the first statement in every CRM route,
  // verified statically elsewhere — these two prove the reject path actually
  // fires on a CRM route itself: one read route, one mutating route.
  it("rejects an unauthenticated caller on a CRM read route", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const rejected = await callUnauthenticated(router, "GET", "/api/v1/admin/crm/partners");
    expect(rejected.statusCode).toBe(403);
  });

  it("rejects an unauthenticated caller on a CRM write route", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const rejected = await callUnauthenticated(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    expect(rejected.statusCode).toBe(403);
  });

  // N3: the guard on GET review/{reviewItemId} could be deleted with the whole
  // suite green. Its two siblings were covered and this one -- the route that
  // returns one specific record -- was not. Live exposure is nil today because
  // the admin proxy sits behind its own Cognito authorizer, but requireAdmin
  // is the in-code layer and the same stack already fronts another proxy with
  // a *users* authorizer; a consolidation would remove the only thing guarding
  // this route with nothing going red.
  it("rejects an unauthenticated caller on the single review-item route", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const recorded = await recordReviewItem(context, "rgs", baseReviewInput);
    const rejected = await callUnauthenticated(
      router,
      "GET",
      `/api/v1/admin/crm/review/${recorded.reviewItemId}`,
    );
    expect(rejected.statusCode).toBe(403);
  });

  // ------------------------------------------------------------------
  // Migration review queue (spec §9): the rows the importer could not
  // apply deterministically, parked for a human.
  // ------------------------------------------------------------------

  const baseReviewInput = {
    reason: "UNMAPPED_STATUS",
    sourceSheet: "Mini CRM",
    sourceRow: 42,
    caseRef: "31376",
    fieldName: "Status",
    rawValue: "DEU/DEL/190126/",
  } as const;

  function reviewItemIdsOf(payload: { reviewItems: { reviewItemId: string }[] }): string[] {
    return payload.reviewItems.map((reviewItem) => reviewItem.reviewItemId);
  }

  it("lists open review items and resolves one", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const recorded = await recordReviewItem(context, "rgs", baseReviewInput);

    const listed = await call(router, "GET", "/api/v1/admin/crm/review");
    expect(listed.statusCode).toBe(200);
    expect(reviewItemIdsOf(listed.payload)).toEqual([recorded.reviewItemId]);
    expect(listed.payload.unreadableReviewItemIds).toEqual([]);
    // The truncation flag has to survive the route, not just the domain call:
    // the admin screen reads this response and nothing else.
    expect(listed.payload.hasMore).toBe(false);

    const resolved = await call(
      router,
      "PUT",
      `/api/v1/admin/crm/review/${recorded.reviewItemId}/resolve`,
      { reviewStatus: "APPLIED", resolvedValue: "DOCS_UNDER_REVIEW" },
    );
    expect(resolved.statusCode).toBe(200);
    expect(resolved.payload.reviewStatus).toBe("APPLIED");
    // The chosen value and the reviewer who chose it both have to survive the
    // round trip — this is the audit record of a human decision.
    expect(resolved.payload.resolvedValue).toBe("DOCS_UNDER_REVIEW");
    expect(resolved.payload.resolvedBy).toBe("ops@rgs.test");

    const afterResolve = await call(router, "GET", "/api/v1/admin/crm/review");
    expect(afterResolve.payload.reviewItems).toHaveLength(0);
  });

  // The ?status= value has to reach the domain call. A handler that always
  // asked for OPEN would still pass the test above, so this asks for the
  // partition a resolved item actually moved to.
  it("lists a resolved item under the status named in the query parameter", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const recorded = await recordReviewItem(context, "rgs", baseReviewInput);
    const dismissal = await call(
      router,
      "PUT",
      `/api/v1/admin/crm/review/${recorded.reviewItemId}/resolve`,
      { reviewStatus: "DISMISSED" },
    );
    expect(dismissal.statusCode).toBe(200);

    const dismissed = await call(router, "GET", "/api/v1/admin/crm/review", undefined, {
      status: "DISMISSED",
    });
    expect(dismissed.statusCode).toBe(200);
    expect(reviewItemIdsOf(dismissed.payload)).toEqual([recorded.reviewItemId]);

    const stillOpen = await call(router, "GET", "/api/v1/admin/crm/review", undefined, {
      status: "OPEN",
    });
    expect(stillOpen.payload.reviewItems).toHaveLength(0);
  });

  it("rejects an unknown review status with a 400 rather than silently listing OPEN", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const response = await call(router, "GET", "/api/v1/admin/crm/review", undefined, {
      status: "NONSENSE",
    });
    expect(response.statusCode).toBe(400);
    expect(response.payload.code).toBe("BAD_REQUEST");
  });

  it("reads a single review item back by id", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const recorded = await recordReviewItem(context, "rgs", baseReviewInput);

    const read = await call(router, "GET", `/api/v1/admin/crm/review/${recorded.reviewItemId}`);
    expect(read.statusCode).toBe(200);
    expect(read.payload.reviewItemId).toBe(recorded.reviewItemId);
    // Provenance is the point of the queue: the row has to name the cell.
    expect(read.payload.rawValue).toBe("DEU/DEL/190126/");
    expect(read.payload.sourceSheet).toBe("Mini CRM");
    expect(read.payload.sourceRow).toBe(42);
  });

  it("answers /review/groups with grouped open items, not a 404 for review item \"groups\"", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    await recordReviewItem(context, "rgs", {
      reason: "UNMAPPED_COUNTRY",
      sourceSheet: "Mini CRM",
      sourceRow: 1,
      caseRef: "38001",
      fieldName: "Country",
      rawValue: "Dubai",
    });
    const response = await call(router, "GET", "/api/v1/admin/crm/review/groups");
    expect(response.statusCode).toBe(200);
    expect(response.payload.groups).toEqual([
      { reason: "UNMAPPED_COUNTRY", fieldName: "Country", rawValue: "Dubai", itemCount: 1, sampleCaseRefs: ["38001"] },
    ]);
  });

  it("POST /review/groups/resolve dismisses a group and reports the chunk", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    await recordReviewItem(context, "rgs", {
      reason: "SUSPECT_PHONE",
      sourceSheet: "Mini CRM",
      sourceRow: 1,
      caseRef: "38001",
      fieldName: "Phone",
      rawValue: "12",
    });
    const response = await call(router, "POST", "/api/v1/admin/crm/review/groups/resolve", {
      reason: "SUSPECT_PHONE",
      fieldName: "Phone",
      rawValue: "12",
      reviewStatus: "DISMISSED",
    });
    expect(response.statusCode).toBe(200);
    expect(response.payload).toEqual({ matchedCount: 1, resolvedCount: 1, appliedCount: 0, remainingCount: 0, failures: [] });
  });

  it("POST /review/groups/resolve rejects an unknown reason as a 400", async () => {
    const router = buildRouter(await buildTestContext());
    const response = await call(router, "POST", "/api/v1/admin/crm/review/groups/resolve", {
      reason: "NOT_A_REASON",
      fieldName: "Phone",
      rawValue: "12",
      reviewStatus: "DISMISSED",
    });
    expect(response.statusCode).toBe(400);
  });

  it("returns 404 for an unknown review item", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const response = await call(router, "GET", "/api/v1/admin/crm/review/nope");
    expect(response.statusCode).toBe(404);
    expect(response.payload.code).toBe("NOT_FOUND");
  });

  // parseBody, never a bare .parse(): router.ts maps only ApiError subclasses,
  // so an unwrapped ZodError on request input escapes as a 500 where the
  // caller deserves a 400.
  it("rejects an unknown reviewStatus in the resolve body with 400, not 500", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const recorded = await recordReviewItem(context, "rgs", baseReviewInput);

    const response = await call(
      router,
      "PUT",
      `/api/v1/admin/crm/review/${recorded.reviewItemId}/resolve`,
      { reviewStatus: "MAYBE" },
    );
    expect(response.statusCode).toBe(400);
    expect(response.payload.code).toBe("BAD_REQUEST");
  });

  it("rejects a resolve call with no body at all with 400, not 500", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const recorded = await recordReviewItem(context, "rgs", baseReviewInput);

    const response = await call(
      router,
      "PUT",
      `/api/v1/admin/crm/review/${recorded.reviewItemId}/resolve`,
    );
    expect(response.statusCode).toBe(400);
    expect(response.payload.code).toBe("BAD_REQUEST");
  });

  // Two reviewers working the queue at once is the expected case, so the
  // second decision is a 409 rather than a silent overwrite of the first.
  it("answers 409 when an already resolved item is resolved again", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const recorded = await recordReviewItem(context, "rgs", baseReviewInput);
    const resolvePath = `/api/v1/admin/crm/review/${recorded.reviewItemId}/resolve`;

    const first = await call(router, "PUT", resolvePath, { reviewStatus: "APPLIED" });
    expect(first.statusCode).toBe(200);

    const second = await call(router, "PUT", resolvePath, { reviewStatus: "DISMISSED" });
    expect(second.statusCode).toBe(409);
    expect(second.payload.code).toBe("CONFLICT");
  });

  // A row that will not parse must be named in the response, not dropped from
  // it. Dropping unreadableReviewItemIds passes every other test in this file,
  // and an item silently missing from the queue looks exactly like an item
  // that was never imported — the failure this shape exists to prevent.
  it("names an unreadable review row in the listing instead of dropping it", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const healthy = await recordReviewItem(context, "rgs", baseReviewInput);
    // Indexed in the OPEN partition, but the body has lost its caseRef — the
    // shape a half-written row or an older importer leaves behind.
    await context.sql.query(
      `insert into crm_review_items (
         tenant_id, review_item_id, reason, review_status, source_sheet, source_row,
         case_ref, field_name, raw_value, created_at
       ) values ('rgs', 'rev_half_written', 'NOT_A_REASON', 'OPEN', 'Mini CRM', 42,
                 '31376', 'Status', 'DEU/DEL/190126/', '2026-07-23T10:00:00.000Z')`,
    );

    const listed = await call(router, "GET", "/api/v1/admin/crm/review");
    expect(listed.statusCode).toBe(200);
    expect(reviewItemIdsOf(listed.payload)).toEqual([healthy.reviewItemId]);
    expect(listed.payload.unreadableReviewItemIds).toEqual(["rev_half_written"]);
  });

  // 409 and not 404 on the single read: the item is on file, it is unreadable.
  it("answers 409 rather than 500 when a stored review item will not parse", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    await context.sql.query(
      `insert into crm_review_items (
         tenant_id, review_item_id, reason, review_status, source_sheet, source_row,
         case_ref, field_name, raw_value, created_at
       ) values ('rgs', 'rev_half_written', 'NOT_A_REASON', 'OPEN', 'Mini CRM', 42,
                 '31376', 'Status', 'DEU/DEL/190126/', '2026-07-23T10:00:00.000Z')`,
    );

    const read = await call(router, "GET", "/api/v1/admin/crm/review/rev_half_written");
    expect(read.statusCode).toBe(409);
    expect(read.payload.code).toBe("CORRUPT_RECORD");
  });

  it("rejects an unauthenticated caller on the review listing route", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const rejected = await callUnauthenticated(router, "GET", "/api/v1/admin/crm/review");
    expect(rejected.statusCode).toBe(403);
    expect(rejected.payload.code).toBe("FORBIDDEN");
  });

  // requireAdmin has to be the *first* statement, not merely present: the
  // rejected call must leave the item untouched, still OPEN for a real
  // reviewer. A guard that ran after resolveReviewItem would 403 the response
  // and still have written the decision.
  it("rejects an unauthenticated caller on the review resolve route without writing", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const recorded = await recordReviewItem(context, "rgs", baseReviewInput);

    const rejected = await callUnauthenticated(
      router,
      "PUT",
      `/api/v1/admin/crm/review/${recorded.reviewItemId}/resolve`,
      { reviewStatus: "APPLIED" },
    );
    expect(rejected.statusCode).toBe(403);

    const stillOpen = await call(router, "GET", "/api/v1/admin/crm/review");
    expect(reviewItemIdsOf(stillOpen.payload)).toEqual([recorded.reviewItemId]);
  });

  // The CDK admin route declares GET/POST/PUT/DELETE and no PATCH, so a PATCH
  // resolve route would pass its unit tests and then 404 in deployment. Assert
  // the absence, so adding one goes red here rather than in production.
  it("exposes no PATCH route for resolving a review item", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const recorded = await recordReviewItem(context, "rgs", baseReviewInput);

    const patched = await call(
      router,
      "PATCH",
      `/api/v1/admin/crm/review/${recorded.reviewItemId}/resolve`,
      { reviewStatus: "APPLIED" },
    );
    expect(patched.statusCode).toBe(404);
  });

  it("attaches resolved traveller names to GET /cases/{caseId}", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const { payload: partner } = await call(router, "POST", "/api/v1/admin/crm/partners", { canonicalName: "Skyline Travels" });
    const { payload: traveller } = await call(router, "POST", "/api/v1/admin/crm/travellers", { fullName: "Asha Rao", passportNumber: "Z1" });
    const { payload: created } = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "RGS-T-1",
      caseType: "VISA",
      visaType: "TOURIST",
      partnerId: partner.partnerId,
      destinationCountry: "AE",
      receivedDate: "2026-09-16",
      applicants: [{ applicantRef: "A1", travellerId: traveller.travellerId, passportNumber: "Z1" }],
    });

    const response = await call(router, "GET", `/api/v1/admin/crm/cases/${created.caseId}`);

    expect(response.statusCode).toBe(200);
    expect(response.payload.caseRef).toBe("RGS-T-1");
    expect(response.payload.travellers).toEqual({
      [traveller.travellerId]: { fullName: "Asha Rao", passportNumber: "Z1" },
    });
  });
});

describe("PUT /api/v1/admin/crm/cases/{caseId}", () => {
  it("updates an appointment date", async () => {
    const context = await buildTestContext();
    await seedLedgerCase(context, "case_1", "NEW");

    const { statusCode, payload } = await call(
      buildRouter(context),
      "PUT",
      "/api/v1/admin/crm/cases/case_1",
      { appointmentDate: "2026-04-01" },
    );

    expect(statusCode).toBe(200);
    expect(payload.appointmentDate).toBe("2026-04-01");
  });

  it("refuses to move caseStatus through this route", async () => {
    const context = await buildTestContext();
    await seedLedgerCase(context, "case_1", "NEW");

    const { payload } = await call(buildRouter(context), "PUT", "/api/v1/admin/crm/cases/case_1", {
      appointmentDate: "2026-04-01",
      caseStatus: "CLOSED",
      billingStatus: "PAID",
    });

    // Both halves: the legal field moved AND the smuggled ones did not. Zod's
    // strip mode drops them before the handler sees them, and the domain
    // function picks its six fields by name -- this asserts the outcome, not
    // the mechanism, so it survives either one being changed.
    expect(payload.appointmentDate).toBe("2026-04-01");
    expect(payload.caseStatus).toBe("NEW");
    expect(payload.billingStatus).toBe("UNBILLED");
  });

  it("400s a date that is not a date", async () => {
    const context = await buildTestContext();
    await seedLedgerCase(context, "case_1", "NEW");

    const { statusCode, payload } = await call(
      buildRouter(context),
      "PUT",
      "/api/v1/admin/crm/cases/case_1",
      { appointmentDate: "01/04/2026" },
    );

    expect(statusCode).toBe(400);
    // The message, not just the status, because the inline Ledger editor shows
    // it in the cell the caller got wrong -- a 400 that does not name the field
    // is useless there.
    //
    // It deliberately does NOT try to prove the route's own isoDateBody regex
    // is load-bearing, because it cannot be: shared's isoDate
    // (packages/shared/src/crm/schemas.ts:16) carries the identical
    // "expected YYYY-MM-DD" message and describeFirstZodIssue formats it
    // exactly as parseBody does, so both layers answer byte-identically.
    // Measured, not assumed -- dropping the route regex leaves this assertion
    // green. The route copy is kept because it rejects before the case read,
    // not because anything can observe it.
    expect(payload.message).toBe("appointmentDate: expected YYYY-MM-DD");
  });

  it("404s an unknown case", async () => {
    const { statusCode } = await call(
      buildRouter(await buildTestContext()),
      "PUT",
      "/api/v1/admin/crm/cases/case_nope",
      { appointmentDate: "2026-04-01" },
    );

    expect(statusCode).toBe(404);
  });

  it("refuses an unauthenticated caller", async () => {
    const { statusCode } = await callUnauthenticated(
      buildRouter(await buildTestContext()),
      "PUT",
      "/api/v1/admin/crm/cases/case_1",
      { appointmentDate: "2026-04-01" },
    );

    expect(statusCode).toBe(403);
  });
});

describe("GET /api/v1/admin/crm/cases/ledger", () => {
  it("is matched before the {caseId} route, not swallowed by it", async () => {
    // Router.match returns the FIRST route whose segment count and literals
    // match, and both paths are six segments. Registration order is the whole
    // defence, so it is asserted directly rather than inferred from a 200.
    const router = buildRouter(await buildTestContext());
    const registeredPaths = router.registeredRoutes
      .filter((route) => route.method === "GET")
      .map((route) => route.path);

    expect(registeredPaths.indexOf("/api/v1/admin/crm/cases/ledger")).toBeGreaterThanOrEqual(0);
    expect(registeredPaths.indexOf("/api/v1/admin/crm/cases/ledger")).toBeLessThan(
      registeredPaths.indexOf("/api/v1/admin/crm/cases/{caseId}"),
    );
  });

  it("answers rows, not a case", async () => {
    const context = await buildTestContext();
    await seedLedgerCase(context, "case_1", "NEW");
    const router = buildRouter(context);

    const { statusCode, payload } = await call(router, "GET", "/api/v1/admin/crm/cases/ledger");

    expect(statusCode).toBe(200);
    expect(payload.rows).toHaveLength(1);
    expect(payload.rows[0].caseRef).toBe("RGS-case_1");
    expect(payload.appliedQuery.statuses).toEqual([...crm.CASE_STATUSES]);
  });

  it("parses a comma-joined repeated status parameter", async () => {
    const context = await buildTestContext();
    await seedLedgerCase(context, "case_1", "NEW");
    await seedLedgerCase(context, "case_2", "CLOSED");
    const router = buildRouter(context);

    const { payload } = await call(router, "GET", "/api/v1/admin/crm/cases/ledger", undefined, {
      status: "NEW,SUBMITTED",
    });

    expect(payload.rows.map((row: { caseId: string }) => row.caseId)).toEqual(["case_1"]);
    expect(payload.appliedQuery.statuses).toEqual(["NEW", "SUBMITTED"]);
  });

  it("400s an unknown status rather than quietly returning everything", async () => {
    const router = buildRouter(await buildTestContext());

    const { statusCode, payload } = await call(
      router,
      "GET",
      "/api/v1/admin/crm/cases/ledger",
      undefined,
      { status: "NEW,SUBMITTTED" },
    );

    expect(statusCode).toBe(400);
    expect(payload.message).toContain("SUBMITTTED");
  });

  it("names a blank status token rather than leaving the message empty", async () => {
    const router = buildRouter(await buildTestContext());

    const { statusCode, payload } = await call(
      router,
      "GET",
      "/api/v1/admin/crm/cases/ledger",
      undefined,
      { status: "NEW," },
    );

    expect(statusCode).toBe(400);
    expect(payload.message).toContain("(blank)");
  });

  it("400s a limit outside the allowed range", async () => {
    const router = buildRouter(await buildTestContext());

    expect(
      (await call(router, "GET", "/api/v1/admin/crm/cases/ledger", undefined, { limit: "0" }))
        .statusCode,
    ).toBe(400);
    expect(
      (await call(router, "GET", "/api/v1/admin/crm/cases/ledger", undefined, { limit: "5000" }))
        .statusCode,
    ).toBe(400);
    expect(
      (await call(router, "GET", "/api/v1/admin/crm/cases/ledger", undefined, { limit: "many" }))
        .statusCode,
    ).toBe(400);
  });

  it("applies status and partner together, and says so in appliedQuery", async () => {
    const context = await buildTestContext();
    await seedLedgerCase(context, "case_new", "NEW", "partner_a");
    await seedLedgerCase(context, "case_closed", "CLOSED", "partner_a");
    const router = buildRouter(context);

    const { payload } = await call(router, "GET", "/api/v1/admin/crm/cases/ledger", undefined, {
      partnerId: "partner_a",
      status: "NEW",
    });

    // Every filter is a WHERE clause, so partner mode still honours status.
    expect(payload.rows.map((row: { caseId: string }) => row.caseId)).toEqual(["case_new"]);
    expect(payload.appliedQuery.partnerId).toBe("partner_a");
    expect(payload.appliedQuery.statuses).toEqual(["NEW"]);
  });

  it("refuses an unauthenticated caller", async () => {
    const { statusCode } = await callUnauthenticated(
      buildRouter(await buildTestContext()),
      "GET",
      "/api/v1/admin/crm/cases/ledger",
    );

    expect(statusCode).toBe(403);
  });
});

async function seedPostgresLedgerCase(
  sql: SqlClient,
  caseId: string,
  overrides: { caseStatus?: string; partnerId?: string; destinationCountry?: string; searchText?: string } = {},
): Promise<void> {
  await sql.query(
    `insert into crm_cases (
       tenant_id, case_id, case_ref, partner_id, destination_country, case_type,
       visa_type, group_name, case_status, billing_status, received_date,
       appointment_date, expected_collection_date, total_inr, updated_at,
       applicant_summary, search_text
     ) values ('rgs',$1,$2,$3,$4,'VISA',null,null,$5,'UNBILLED','2026-03-04',
       null,null,1500,'2026-03-04T10:00:00.000Z',$6,$7)`,
    [
      caseId,
      `PG-${caseId}`,
      overrides.partnerId ?? "p1",
      overrides.destinationCountry ?? "AE",
      overrides.caseStatus ?? "NEW",
      JSON.stringify({ count: 1, custody: { WITH_RGS: 1 }, outcome: { PENDING: 1 } }),
      overrides.searchText ?? null,
    ],
  );
}

describe("GET /api/v1/admin/crm/cases/ledger filters over Postgres", () => {
  const LEDGER_PATH = "/api/v1/admin/crm/cases/ledger";
  it("serves combined status, partner, country and search filters from Postgres", async () => {
    // A row can only come back through SQL.
    const context = await buildTestContext();
    const sql = context.sql;
    await seedPostgresLedgerCase(sql, "match", { searchText: "asha rao" });
    await seedPostgresLedgerCase(sql, "wrong_status", { caseStatus: "CLOSED", searchText: "asha rao" });
    await seedPostgresLedgerCase(sql, "wrong_partner", { partnerId: "p2", searchText: "asha rao" });
    await seedPostgresLedgerCase(sql, "wrong_country", { destinationCountry: "GB", searchText: "asha rao" });
    await seedPostgresLedgerCase(sql, "wrong_search", { searchText: "bilal" });
    const router = buildRouter(context);

    const { statusCode, payload } = await call(router, "GET", LEDGER_PATH, undefined, {
      status: "NEW",
      partnerId: "p1",
      destinationCountry: "ae",
      search: "asha",
    });

    expect(statusCode).toBe(200);
    expect(payload.rows.map((row: { caseId: string }) => row.caseId)).toEqual(["match"]);
    expect(payload.appliedQuery).toEqual({
      statuses: ["NEW"],
      partnerId: "p1",
      destinationCountry: "AE",
      search: "asha",
      limit: 500,
    });
  });

  it("applies caseType, billingStatus and date filters, and reports them", async () => {
    const context = await buildTestContext();
    const sql = context.sql;
    await seedPostgresLedgerCase(sql, "case_1");
    await sql.query(
      `update crm_cases set appointment_date = '2026-04-01', billing_status = 'PAID'
       where case_id = 'case_1'`,
    );
    await seedPostgresLedgerCase(sql, "case_2");
    const router = buildRouter(context);

    const { payload } = await call(router, "GET", LEDGER_PATH, undefined, {
      caseType: "VISA",
      billingStatus: "PAID,UNBILLED",
      appointmentDateOn: "2026-04-01",
    });

    expect(payload.rows.map((row: { caseId: string }) => row.caseId)).toEqual(["case_1"]);
    expect(payload.appliedQuery.caseType).toBe("VISA");
    expect(payload.appliedQuery.billingStatuses).toEqual(["PAID", "UNBILLED"]);
    expect(payload.appliedQuery.appointmentDateOn).toBe("2026-04-01");
  });

  it("400s an unknown caseType, billingStatus, or impossible date on the Postgres path", async () => {
    const context = await buildTestContext();
    const sql = context.sql;
    const router = buildRouter(context);

    const badQueries: Record<string, string>[] = [
      { caseType: "NOPE" },
      { billingStatus: "PAID,NOPE" },
      { destinationCountry: "UAE" },
      { appointmentDateOn: "2026-13-45" },
    ];
    for (const badQuery of badQueries) {
      expect((await call(router, "GET", LEDGER_PATH, undefined, badQuery)).statusCode).toBe(400);
    }
  });
});

describe("GET /api/v1/admin/crm/review/summary", () => {
  it("is matched before the {reviewItemId} route", async () => {
    const router = buildRouter(await buildTestContext());
    const registeredPaths = router.registeredRoutes
      .filter((route) => route.method === "GET")
      .map((route) => route.path);

    expect(registeredPaths.indexOf("/api/v1/admin/crm/review/summary")).toBeLessThan(
      registeredPaths.indexOf("/api/v1/admin/crm/review/{reviewItemId}"),
    );
  });

  it("answers the caseRefs with open items", async () => {
    const context = await buildTestContext();
    await recordReviewItem(context, "rgs", {
      reason: "UNMAPPED_STATUS",
      sourceSheet: "2026",
      sourceRow: 12,
      caseRef: "RGS-1001",
      fieldName: "Status",
      rawValue: "pend.",
    });

    const { statusCode, payload } = await call(
      buildRouter(context),
      "GET",
      "/api/v1/admin/crm/review/summary",
    );

    expect(statusCode).toBe(200);
    expect(payload.entries).toHaveLength(1);
    expect(payload.entries[0].caseRef).toBe("RGS-1001");
  });

  it("refuses an unauthenticated caller", async () => {
    const { statusCode } = await callUnauthenticated(
      buildRouter(await buildTestContext()),
      "GET",
      "/api/v1/admin/crm/review/summary",
    );
    expect(statusCode).toBe(403);
  });
});

describe("crm cases family group fields over HTTP", () => {
  it("trims groupName, clientEmail and applicant refNo on create", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Skyline Travels",
    });
    const travellerId = await seedTraveller(router, "Rahul Sharma");

    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "RGS-2026-0912",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "FR",
      visaType: "TOURIST",
      receivedDate: "2026-09-20",
      groupName: "  Sharma Family ",
      clientEmail: " priya@example.com ",
      applicants: [{ applicantRef: "A1", travellerId, refNo: " RGS-2026-0912 " }],
    });

    expect(created.statusCode).toBe(200);
    expect(created.payload.groupName).toBe("Sharma Family");
    expect(created.payload.clientEmail).toBe("priya@example.com");
    expect(created.payload.applicants[0].refNo).toBe("RGS-2026-0912");
  });

  it("clears groupName and clientEmail over PUT when sent as null", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Skyline Travels",
    });
    const travellerId = await seedTraveller(router, "Priya Sharma");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "RGS-2026-0913",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "FR",
      visaType: "TOURIST",
      receivedDate: "2026-09-20",
      groupName: "Sharma Family",
      clientEmail: "priya@example.com",
      applicants: [{ applicantRef: "A1", travellerId }],
    });
    const caseId = created.payload.caseId;

    const cleared = await call(router, "PUT", `/api/v1/admin/crm/cases/${caseId}`, {
      groupName: null,
      clientEmail: null,
    });

    expect(cleared.statusCode).toBe(200);
    expect(cleared.payload).not.toHaveProperty("groupName");
    expect(cleared.payload).not.toHaveProperty("clientEmail");
  });

  it("returns 400 for a malformed clientEmail on PUT", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Skyline Travels",
    });
    const travellerId = await seedTraveller(router, "Priya Sharma");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "RGS-2026-0914",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "FR",
      visaType: "TOURIST",
      receivedDate: "2026-09-20",
      applicants: [{ applicantRef: "A1", travellerId }],
    });
    const caseId = created.payload.caseId;

    const rejected = await call(router, "PUT", `/api/v1/admin/crm/cases/${caseId}`, {
      clientEmail: "not an address",
    });

    expect(rejected.statusCode).toBe(400);
  });

  it("returns 400 for an applicant refNo over 40 characters on create", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Skyline Travels",
    });
    const travellerId = await seedTraveller(router, "Rahul Sharma");

    const rejected = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "RGS-2026-0915",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "FR",
      visaType: "TOURIST",
      receivedDate: "2026-09-20",
      applicants: [{ applicantRef: "A1", travellerId, refNo: "R".repeat(41) }],
    });

    expect(rejected.statusCode).toBe(400);
  });

  it("updates a partner's contact email through PUT /partners/{partnerId}/contact", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const { payload: partner } = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Skyline Travels",
    });

    const response = await call(router, "PUT", `/api/v1/admin/crm/partners/${partner.partnerId}/contact`, {
      contactEmail: "desk@skyline.test",
    });

    expect(response.statusCode).toBe(200);
    expect(response.payload.contactEmail).toBe("desk@skyline.test");

    const listing = await call(router, "GET", "/api/v1/admin/crm/partners");
    expect(listing.payload.partners[0].contactEmail).toBe("desk@skyline.test");
  });

  it("rejects a malformed contact email on the partner contact route with 400", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const { payload: partner } = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Skyline Travels",
    });

    const response = await call(router, "PUT", `/api/v1/admin/crm/partners/${partner.partnerId}/contact`, {
      contactEmail: "desk at skyline",
    });

    expect(response.statusCode).toBe(400);
  });

  it("POST /cases answers 409 with a readable message for a duplicate REF", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const createBody = {
      caseRef: "31377",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      applicants: [{ applicantRef: "31377", travellerId }],
    };

    const firstResponse = await call(router, "POST", "/api/v1/admin/crm/cases", createBody);
    expect(firstResponse.statusCode).toBe(200);
    const secondResponse = await call(router, "POST", "/api/v1/admin/crm/cases", createBody);
    expect(secondResponse.statusCode).toBe(409);
    expect(secondResponse.payload.message).toBe(`REF "${createBody.caseRef}" is already used by another case.`);
  });

  it("PUT /cases/{caseId} accepts caseRef and null-clears remarks, and still ignores caseStatus", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", {
      canonicalName: "Ozzy Travels",
    });
    const travellerId = await seedTraveller(router, "Umesh Kumar Yadav");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "31380",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "BH",
      visaType: "EVISA_TOURIST",
      receivedDate: "2026-01-02",
      remarks: "call first",
      applicants: [{ applicantRef: "31380", travellerId }],
    });
    const seededCaseId = created.payload.caseId;

    const response = await call(router, "PUT", `/api/v1/admin/crm/cases/${seededCaseId}`, {
      caseRef: "EDITED-REF",
      remarks: null,
      caseStatus: "CLOSED",
    });
    expect(response.statusCode).toBe(200);
    expect(response.payload.caseRef).toBe("EDITED-REF");
    expect(response.payload).not.toHaveProperty("remarks");
    expect(response.payload.caseStatus).toBe("NEW");
  });
});

describe("applicant routes", () => {
  it("PUT edits, POST adds, and DELETE removes an applicant", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const partner = await call(router, "POST", "/api/v1/admin/crm/partners", { canonicalName: "Family Tours" });
    const firstTravellerId = await seedTraveller(router, "Anil Sharma");
    const secondTravellerId = await seedTraveller(router, "Sita Sharma");
    const extraTravellerId = await seedTraveller(router, "Riya Sharma");
    const created = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "FAM-9",
      caseType: "VISA",
      partnerId: partner.payload.partnerId,
      destinationCountry: "JP",
      visaType: "TOURIST",
      receivedDate: "2026-09-01",
      applicants: [
        { applicantRef: "A1", travellerId: firstTravellerId },
        { applicantRef: "A2", travellerId: secondTravellerId },
      ],
    });
    expect(created.statusCode).toBe(200);
    const seededCaseId = created.payload.caseId;

    const putResponse = await call(router, "PUT", `/api/v1/admin/crm/cases/${seededCaseId}/applicants/A1`, {
      refNo: "R-A1",
    });
    expect(putResponse.statusCode).toBe(200);
    expect(putResponse.payload.applicants[0].refNo).toBe("R-A1");

    const postResponse = await call(router, "POST", `/api/v1/admin/crm/cases/${seededCaseId}/applicants`, {
      travellerId: extraTravellerId,
    });
    expect(postResponse.statusCode).toBe(200);
    const addedRef = postResponse.payload.applicants.at(-1).applicantRef;

    const deleteResponse = await call(
      router,
      "DELETE",
      `/api/v1/admin/crm/cases/${seededCaseId}/applicants/${addedRef}`,
    );
    expect(deleteResponse.statusCode).toBe(200);
    expect(deleteResponse.payload.applicants).toHaveLength(2);
  });

  it("POST /cases/export-rows refuses an empty or oversized batch and is not shadowed by /cases/{caseId}", async () => {
    const router = buildRouter(await buildTestContext());
    expect((await call(router, "POST", "/api/v1/admin/crm/cases/export-rows", { caseIds: [] })).statusCode).toBe(400);
    const tooMany = Array.from({ length: 501 }, (_, index) => `case_${index}`);
    expect((await call(router, "POST", "/api/v1/admin/crm/cases/export-rows", { caseIds: tooMany })).statusCode).toBe(400);
    const okResponse = await call(router, "POST", "/api/v1/admin/crm/cases/export-rows", { caseIds: ["case_nope"] });
    expect(okResponse.statusCode).toBe(200);
    expect(okResponse.payload).toEqual({ rows: [], missingCaseIds: ["case_nope"] });
  });
});

function buildEventWithRole(
  role: string,
  method: string,
  path: string,
  body?: unknown,
): APIGatewayProxyEventV2 {
  return {
    rawPath: path,
    requestContext: {
      http: { method },
      authorizer: {
        jwt: {
          claims: {
            sub: "admin_1",
            email: "viewer@rgs.test",
            "cognito:groups": JSON.stringify([role]),
          },
        },
      },
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  } as unknown as APIGatewayProxyEventV2;
}

async function callWithRole(
  router: Router,
  role: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ statusCode: number; payload: any }> {
  const response = (await router.dispatch(buildEventWithRole(role, method, path, body))) as {
    statusCode: number;
    body: string;
  };
  return { statusCode: response.statusCode, payload: JSON.parse(response.body) };
}

describe("status email template routes", () => {
  const templatesBase = "/api/v1/admin/crm/status-email-templates";

  it("lists every status with stored-or-default rows", async () => {
    const context = await buildTestContext({ seedStatusEmailTemplates: false });
    const router = buildRouter(context);
    const { statusCode, payload } = await call(router, "GET", templatesBase);
    expect(statusCode).toBe(200);
    expect(payload.templates).toHaveLength(crm.CASE_STATUSES.length);
    const newTemplate = payload.templates.find((row: { caseStatus: string }) => row.caseStatus === "NEW");
    expect(newTemplate).toMatchObject(crm.defaultStatusEmailTemplate("NEW"));
    expect(newTemplate.updatedBy).toBe("");
  });

  it("GET by status returns default without a stored row", async () => {
    const context = await buildTestContext({ seedStatusEmailTemplates: false });
    const router = buildRouter(context);
    const { statusCode, payload } = await call(router, "GET", `${templatesBase}/NEW`);
    expect(statusCode).toBe(200);
    expect(payload).toMatchObject({
      caseStatus: "NEW",
      ...crm.defaultStatusEmailTemplate("NEW"),
      updatedBy: "",
    });
  });

  it("PUT upserts then reset restores the seeded default", async () => {
    const context = await buildTestContext({ seedStatusEmailTemplates: false });
    const router = buildRouter(context);
    const putResponse = await call(router, "PUT", `${templatesBase}/NEW`, {
      subject: "Custom subject",
      body: "Custom body",
      enabled: false,
    });
    expect(putResponse.statusCode).toBe(200);
    expect(putResponse.payload.subject).toBe("Custom subject");
    expect(putResponse.payload.updatedBy).toBe("ops@rgs.test");

    const resetResponse = await call(router, "POST", `${templatesBase}/NEW/reset`);
    expect(resetResponse.statusCode).toBe(200);
    expect(resetResponse.payload).toMatchObject(crm.defaultStatusEmailTemplate("NEW"));
    expect(resetResponse.payload.enabled).toBe(true);
  });

  it("rejects an unknown case status in the path", async () => {
    const router = buildRouter(await buildTestContext());
    const { statusCode, payload } = await call(router, "GET", `${templatesBase}/NOT_A_STATUS`);
    expect(statusCode).toBe(400);
    expect(payload.message).toMatch(/case status/i);
  });

  it("rejects an invalid upsert body with 400, not 500", async () => {
    const router = buildRouter(await buildTestContext({ seedStatusEmailTemplates: false }));
    const { statusCode } = await call(router, "PUT", `${templatesBase}/NEW`, {
      subject: "s",
      body: "   ",
      enabled: true,
    });
    expect(statusCode).toBe(400);
  });

  it("403s Viewer on PUT", async () => {
    const router = buildRouter(await buildTestContext({ seedStatusEmailTemplates: false }));
    const { statusCode } = await callWithRole(router, "Viewer", "PUT", `${templatesBase}/NEW`, {
      subject: "s",
      body: "b",
      enabled: true,
    });
    expect(statusCode).toBe(403);
  });
});

describe("CRM destination countries", () => {
  it("lists destinations with full country names for CRM readers", async () => {
    const router = buildRouter(await buildTestContext());
    const response = await call(router, "GET", "/api/v1/admin/crm/destination-countries");
    expect(response.statusCode).toBe(200);
    expect(response.payload.countries.length).toBeGreaterThan(0);
    const firstCountry = response.payload.countries[0];
    expect(firstCountry.countryCode).toMatch(/^[A-Z]{2}$/);
    expect(firstCountry.countryName.length).toBeGreaterThan(2);
    expect(firstCountry.countryName).not.toBe(firstCountry.countryCode);
    // The New case document preview rides along here: Ops and Finance have CRM
    // read but no Config screen, so they cannot fetch the catalog route.
    expect(Array.isArray(firstCountry.requiredDocuments)).toBe(true);
  });

  it("does not register country-checklists admin routes", async () => {
    const router = buildRouter(await buildTestContext());
    for (const [method, path] of [
      ["GET", "/api/v1/admin/crm/country-checklists"],
      ["GET", "/api/v1/admin/crm/country-checklists/AE"],
      ["PUT", "/api/v1/admin/crm/country-checklists/AE"],
    ] as const) {
      const response = await call(
        router,
        method,
        path,
        method === "PUT" ? { requiredDocuments: ["Passport bio page"] } : undefined,
      );
      expect(response.statusCode).toBe(404);
    }
  });

  it("400s an impossible calendar date on the write routes instead of storing or 500ing", async () => {
    const context = await buildTestContext();
    const router = buildRouter(context);
    const { payload: partner } = await call(router, "POST", "/api/v1/admin/crm/partners", { canonicalName: "Date Tours" });
    const { payload: traveller } = await call(router, "POST", "/api/v1/admin/crm/travellers", { fullName: "Dee Date" });
    const { payload: created } = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "RGS-DATE-1",
      caseType: "VISA",
      visaType: "TOURIST",
      partnerId: partner.partnerId,
      destinationCountry: "AE",
      receivedDate: "2026-09-16",
      applicants: [{ applicantRef: "A1", travellerId: traveller.travellerId }],
    });

    const createResponse = await call(router, "POST", "/api/v1/admin/crm/cases", {
      caseRef: "RGS-DATE-2",
      caseType: "VISA",
      visaType: "TOURIST",
      partnerId: partner.partnerId,
      destinationCountry: "AE",
      receivedDate: "2026-02-30",
      applicants: [{ applicantRef: "A1", travellerId: traveller.travellerId }],
    });
    const updateResponse = await call(router, "PUT", `/api/v1/admin/crm/cases/${created.caseId}`, {
      appointmentDate: "2026-04-31",
    });
    const travellerResponse = await call(router, "POST", "/api/v1/admin/crm/travellers", {
      fullName: "Bad Birthday",
      dateOfBirth: "2026-02-30",
    });

    expect(createResponse.statusCode).toBe(400);
    expect(updateResponse.statusCode).toBe(400);
    expect(travellerResponse.statusCode).toBe(400);
  });
});

