import { afterEach, describe, expect, it } from "vitest";
import { setApplicantCourier } from "../../src/domain/crm/applicantCourier";
import { readCaseOrThrow } from "../../src/domain/crm/caseStore";
import { createCase } from "../../src/domain/crm/cases";
import { listCaseEvents } from "../../src/domain/crm/crmEvents";
import { createPartner } from "../../src/domain/crm/partners";
import { upsertTraveller } from "../../src/domain/crm/travellers";
import { buildTestContext, closeTestContexts, type TestContext } from "../helpers";

afterEach(closeTestContexts);

const TENANT_ID = "rgs";
const ACTOR = "desk@rgs.local";

async function seedTwoApplicantCase(context: TestContext) {
  const partner = await createPartner(context, TENANT_ID, { canonicalName: "Courier Tours", partnerType: "AGENCY" }, ACTOR);
  const firstTraveller = await upsertTraveller(context, TENANT_ID, { fullName: "RAVI KUMAR" });
  const secondTraveller = await upsertTraveller(context, TENANT_ID, { fullName: "MEENA KUMAR" });
  return createCase(
    context,
    TENANT_ID,
    {
      caseRef: "CR-1",
      caseType: "VISA",
      visaType: "TOURIST",
      partnerId: partner.partnerId,
      destinationCountry: "CN",
      receivedDate: "2026-11-20",
      applicants: [
        { applicantRef: "A1", travellerId: firstTraveller.travellerId },
        { applicantRef: "A2", travellerId: secondTraveller.travellerId },
      ],
    },
    ACTOR,
  );
}

describe("setApplicantCourier (CRM-118)", () => {
  it("sets courier and tracking on one applicant only, persists it, and records one event", async () => {
    const context = await buildTestContext();
    const crmCase = await seedTwoApplicantCase(context);

    await setApplicantCourier(
      context,
      TENANT_ID,
      crmCase.caseId,
      "A2",
      { courierMode: "DTDC", trackingNumber: "  D12345  " },
      ACTOR,
    );

    const storedCase = await readCaseOrThrow(context, TENANT_ID, crmCase.caseId);
    expect(storedCase.applicants[0]).not.toHaveProperty("courierMode");
    expect(storedCase.applicants[1]).toMatchObject({ courierMode: "DTDC", trackingNumber: "D12345" });
    const courierEvents = (await listCaseEvents(context, TENANT_ID, crmCase.caseId)).filter(
      (event) => event.eventType === "COURIER_CHANGED",
    );
    expect(courierEvents).toHaveLength(1);
    expect(courierEvents[0]!.meta).toEqual({
      applicantRef: "A2",
      fromCourierMode: "",
      toCourierMode: "DTDC",
      fromTrackingNumber: "",
      toTrackingNumber: "D12345",
    });
  });

  it("clears courier and tracking together when courierMode is null", async () => {
    const context = await buildTestContext();
    const crmCase = await seedTwoApplicantCase(context);
    await setApplicantCourier(context, TENANT_ID, crmCase.caseId, "A1", { courierMode: "BLUEDART", trackingNumber: "B1" }, ACTOR);

    await setApplicantCourier(context, TENANT_ID, crmCase.caseId, "A1", { courierMode: null, trackingNumber: "B1" }, ACTOR);

    const storedCase = await readCaseOrThrow(context, TENANT_ID, crmCase.caseId);
    expect(storedCase.applicants[0]).not.toHaveProperty("courierMode");
    expect(storedCase.applicants[0]).not.toHaveProperty("trackingNumber");
  });

  it("stores no tracking number for a blank one, and records nothing when nothing changed", async () => {
    const context = await buildTestContext();
    const crmCase = await seedTwoApplicantCase(context);
    await setApplicantCourier(context, TENANT_ID, crmCase.caseId, "A1", { courierMode: "PORTER", trackingNumber: "   " }, ACTOR);
    await setApplicantCourier(context, TENANT_ID, crmCase.caseId, "A1", { courierMode: "PORTER" }, ACTOR);

    const storedCase = await readCaseOrThrow(context, TENANT_ID, crmCase.caseId);
    expect(storedCase.applicants[0]).toMatchObject({ courierMode: "PORTER" });
    expect(storedCase.applicants[0]).not.toHaveProperty("trackingNumber");
    const courierEvents = (await listCaseEvents(context, TENANT_ID, crmCase.caseId)).filter(
      (event) => event.eventType === "COURIER_CHANGED",
    );
    expect(courierEvents).toHaveLength(1);
  });

  it("404s on an unknown applicant", async () => {
    const context = await buildTestContext();
    const crmCase = await seedTwoApplicantCase(context);
    await expect(
      setApplicantCourier(context, TENANT_ID, crmCase.caseId, "A9", { courierMode: "DTDC" }, ACTOR),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
