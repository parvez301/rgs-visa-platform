import { crm } from "@rgs/shared";
import type { AppContext } from "../../lib/context";
import { notFound } from "../../lib/errors";
import { readCaseOrThrow, writeCase } from "./caseStore";
import { recordCrmEvent } from "./crmEvents";

export interface SetApplicantCourierInput {
  /** null clears the courier and its tracking number. */
  courierMode: crm.CourierMode | null;
  /** Blank, null or absent stores no tracking number. */
  trackingNumber?: string | null;
}

/**
 * CRM-118: the desk sets (or clears) how one applicant's passport went back:
 * the courier and its tracking number. Courier is free to change in any
 * direction; it does not move custody, which keeps its own state machine.
 * Records COURIER_CHANGED only when something actually changed.
 */
export async function setApplicantCourier(
  context: AppContext,
  tenantId: string,
  caseId: string,
  applicantRef: string,
  input: SetApplicantCourierInput,
  actorEmail: string,
): Promise<crm.CrmCase> {
  const currentCase = await readCaseOrThrow(context, tenantId, caseId);
  const applicantIndex = currentCase.applicants.findIndex(
    (applicant) => applicant.applicantRef === applicantRef,
  );
  const currentApplicant = currentCase.applicants[applicantIndex];
  if (applicantIndex === -1 || currentApplicant === undefined) {
    throw notFound("Applicant");
  }

  const nextCourierMode = input.courierMode ?? undefined;
  const trimmedTrackingNumber = input.trackingNumber?.trim() ?? "";
  // A tracking number without a courier means nothing to the desk, so
  // clearing the courier clears the tracking number with it.
  const nextTrackingNumber =
    nextCourierMode === undefined || trimmedTrackingNumber === "" ? undefined : trimmedTrackingNumber;

  if (
    currentApplicant.courierMode === nextCourierMode &&
    currentApplicant.trackingNumber === nextTrackingNumber
  ) {
    return currentCase;
  }

  const { courierMode: _previousCourierMode, trackingNumber: _previousTrackingNumber, ...applicantWithoutCourier } =
    currentApplicant;
  const updatedApplicant: crm.CaseApplicant = {
    ...applicantWithoutCourier,
    ...(nextCourierMode !== undefined ? { courierMode: nextCourierMode } : {}),
    ...(nextTrackingNumber !== undefined ? { trackingNumber: nextTrackingNumber } : {}),
  };
  const updatedCase: crm.CrmCase = {
    ...currentCase,
    applicants: currentCase.applicants.map((applicant, index) =>
      index === applicantIndex ? updatedApplicant : applicant,
    ),
    updatedAt: context.now().toISOString(),
  };
  await writeCase(context, updatedCase);
  await recordCrmEvent(context, tenantId, caseId, "COURIER_CHANGED", actorEmail, {
    applicantRef,
    // Empty string = none: event meta holds scalars only, never undefined.
    fromCourierMode: currentApplicant.courierMode ?? "",
    toCourierMode: nextCourierMode ?? "",
    fromTrackingNumber: currentApplicant.trackingNumber ?? "",
    toTrackingNumber: nextTrackingNumber ?? "",
  });
  return updatedCase;
}
