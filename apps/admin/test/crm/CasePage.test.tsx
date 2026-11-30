import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { crm } from "@rgs/shared";
import { AuthContext, type AuthState } from "../../src/lib/auth";
import { UndoToastProvider } from "../../src/crm/UndoToast";
import { AgentPanelProvider } from "../../src/crm/agent/AgentPanelProvider";
import { CasePage } from "../../src/crm/case/CasePage";
import type { CrmEventView } from "../../src/crm/api/crmClient";

/**
 * Rendered through the real hooks against a stubbed, request-logging `fetch`
 * -- the `LedgerEditingIntegration.test.tsx` pattern, not the hook-mocking one
 * -- because the assertion the brief actually cares about on this screen is
 * about a REQUEST PATH: "edits one applicant's custody without touching its
 * sibling" is only true if the `applicantRef` in the URL is the one whose
 * control was used. A mocked hook cannot be wrong about that, so it cannot
 * prove it either.
 *
 * The stub routes by URL rather than by a FIFO queue of deferreds: this screen
 * fires three GETs on mount (the case, its events, the partner list) and their
 * settle order is not something any test here should have to depend on.
 */
const TEST_AUTH_STATE: AuthState = {
  isLoading: false,
  isSignedIn: true,
  email: "agent@example.com",
  idToken: "test-id-token",
  roles: ["Ops"],
  primaryRole: "Ops",
  needsNewPassword: false,
  signIn: async () => "signedIn",
  completeNewPassword: async () => {},
  signOut: () => {},
};

interface RequestLogEntry {
  method: string;
  url: string;
  body: unknown;
}

function buildCase(overrides: Partial<crm.CrmCase> = {}): crm.CrmCase {
  const { documentChecklist: documentChecklistOverride, ...restOverrides } = overrides;
  return {
    tenantId: "tenant_1",
    caseId: "case_1",
    caseRef: "RGS-1001",
    caseType: "VISA",
    partnerId: "partner_1",
    destinationCountry: "AE",
    visaType: "TOURIST",
    caseStatus: "DOCS_UNDER_REVIEW",
    billingStatus: "UNBILLED",
    receivedDate: "2026-03-01",
    submissionDate: "2026-03-05",
    appointmentDate: "2026-03-09",
    expectedCollectionDate: "2026-03-14",
    lineItems: [],
    totalInr: 0,
    applicants: [
      {
        applicantRef: "A1",
        travellerId: "trv_1",
        passportNumber: "Z1234567",
        custody: "WITH_RGS",
        outcome: "PENDING",
      },
      {
        applicantRef: "A2",
        travellerId: "trv_2",
        passportNumber: "Z7654321",
        custody: "WITH_RGS",
        outcome: "PENDING",
      },
    ],
    watchdogOverrides: {},
    mutedRules: [],
    createdAt: "2026-03-01T09:00:00.000Z",
    updatedAt: "2026-03-04T10:00:00.000Z",
    ...restOverrides,
    documentChecklist: documentChecklistOverride ?? [],
  };
}

function renderCasePage(
  options: {
    caseRecord?: crm.CrmCase & { travellers?: crm.CaseTravellerMap };
    events?: CrmEventView[];
    caseReadFails?: boolean;
    caseDetailsWriteFails?: boolean;
    authState?: AuthState;
  } = {},
) {
  const caseRecord = options.caseRecord ?? buildCase();
  const events = options.events ?? [];
  const requestLog: RequestLogEntry[] = [];

  const fetchMock = vi.fn((url: string, init: RequestInit = {}) => {
    const requestMethod = init.method ?? "GET";
    const requestUrl = String(url);
    const requestBody = init.body === undefined ? undefined : JSON.parse(String(init.body));
    requestLog.push({
      method: requestMethod,
      url: requestUrl,
      body: requestBody,
    });

    if (requestUrl.endsWith("/partners")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          partners: [
            {
              partnerId: "partner_1",
              canonicalName: "Skyline Travels",
              contactEmail: "desk@skyline.test",
            },
          ],
          unreadablePartnerIds: [],
        }),
      });
    }
    if (requestUrl.endsWith("/events")) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ events }) });
    }
    if (requestMethod === "GET" && options.caseReadFails === true) {
      return Promise.resolve({
        ok: false,
        status: 500,
        json: async () => ({ code: "INTERNAL", message: "The case could not be read from storage" }),
      });
    }
    if (requestMethod === "PUT" && requestUrl.includes("/document-checklist") && requestBody !== undefined) {
      const updatedCase: crm.CrmCase = {
        ...caseRecord,
        documentChecklist: caseRecord.documentChecklist.map((item) =>
          item.label === requestBody.label
            ? { ...item, state: requestBody.state as crm.DocumentCheckState }
            : item,
        ),
      };
      return Promise.resolve({ ok: true, status: 200, json: async () => updatedCase });
    }
    if (requestMethod === "GET" && /\/invoice(?:\?|$)/.test(requestUrl)) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          fileName: "invoice-RGS-1001.pdf",
          contentType: "application/pdf",
          pdfBase64: Buffer.from("%PDF-1.4 fake").toString("base64"),
        }),
      });
    }
    if (requestMethod === "PUT" && requestUrl.includes("/partners/") && requestUrl.endsWith("/contact")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ partnerId: "partner_1", canonicalName: "Skyline Travels", ...(requestBody as object) }),
      });
    }
    if (requestMethod === "PUT" && requestUrl.endsWith("/cases/case_1") && options.caseDetailsWriteFails === true) {
      return Promise.resolve({
        ok: false,
        status: 400,
        json: async () => ({ code: "BAD_REQUEST", message: "clientEmail: Invalid email" }),
      });
    }
    // The case GET, ensure POST, and every axis PUT: answer with the full case.
    return Promise.resolve({ ok: true, status: 200, json: async () => caseRecord });
  });
  vi.stubGlobal("fetch", fetchMock);

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const result = render(
    <AuthContext.Provider value={options.authState ?? TEST_AUTH_STATE}>
      <QueryClientProvider client={queryClient}>
        <UndoToastProvider>
          {/*
            Task 15: `CrmLayout`'s right column now renders `AgentPanel`, whose
            conversation lives in a provider mounted above the routes in
            `main.tsx` (R63). The URL-routed `fetch` stub above answers the
            panel's three GETs with `{}`, which every one of its readers treats
            as an empty list -- this file asserts nothing about the panel.
          */}
          <AgentPanelProvider>
            <MemoryRouter initialEntries={["/crm/cases/case_1"]}>
              <Routes>
                <Route path="/crm/cases/:caseId" element={<CasePage />} />
              </Routes>
            </MemoryRouter>
          </AgentPanelProvider>
        </UndoToastProvider>
      </QueryClientProvider>
    </AuthContext.Provider>,
  );

  return { ...result, requestLog };
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CasePage", () => {
  it("offers Edit details to a write role and opens the Edit case drawer", async () => {
    renderCasePage({ caseRecord: buildCase() });
    fireEvent.click(await screen.findByRole("button", { name: "Edit details" }));
    expect(screen.getByRole("dialog", { name: "Edit case" })).toBeInTheDocument();
  });

  it("does not offer Edit details to a read-only role", async () => {
    renderCasePage({
      caseRecord: buildCase(),
      authState: { ...TEST_AUTH_STATE, roles: ["Viewer"], primaryRole: "Viewer" },
    });
    await screen.findByRole("heading", { name: "RGS-1001" });
    expect(screen.queryByRole("button", { name: "Edit details" })).not.toBeInTheDocument();
  });

  it("renders dual-pane hierarchy: applicants in primary, context fields secondary", async () => {
    renderCasePage({ caseRecord: buildCase() });

    const workHeader = await screen.findByTestId("case-work-header");
    const primaryColumn = screen.getByTestId("case-primary-column");
    const contextColumn = screen.getByTestId("case-context-column");

    expect(within(workHeader).getByRole("link", { name: /Cases/ })).toHaveAttribute("href", "/crm");
    expect(within(workHeader).getByLabelText("Case status")).toBeInTheDocument();
    expect(within(workHeader).getByLabelText("Billing status")).toBeInTheDocument();

    for (const applicantRow of screen.getAllByTestId("case-applicant-row")) {
      expect(primaryColumn).toContainElement(applicantRow);
    }
    expect(primaryColumn).toContainElement(screen.getByTestId("document-checklist"));

    // Partner field lives in the context column, not above the applicants.
    expect(contextColumn).toContainElement(screen.getByTestId("case-field-partner"));
    expect(primaryColumn).not.toContainElement(screen.getByTestId("case-field-partner"));
    expect(contextColumn).toContainElement(screen.getByTestId("case-total"));
  });

  it("shows the shared case fields once, not repeated down the applicants", async () => {
    renderCasePage({ caseRecord: buildCase() });

    // The REF is the case's name; an applicant row that repeats it is the
    // spreadsheet shape spec §5 exists to replace (one row per applicant,
    // every shared field copied down it).
    expect(await screen.findByRole("heading", { name: "RGS-1001" })).toBeInTheDocument();
    expect(screen.getAllByText("RGS-1001")).toHaveLength(1);

    // Shared fields: present once each, at the top, never on an applicant row.
    expect(screen.getAllByText("Skyline Travels")).toHaveLength(1);
    expect(screen.getByLabelText("Vendor email")).toHaveValue("desk@skyline.test");
    expect(screen.getAllByText("Visa · Tourist")).toHaveLength(1);
    expect(screen.getByLabelText("Received date")).toHaveValue("2026-03-01");
    expect(screen.getByLabelText("Online submission date")).toHaveValue("2026-03-05");

    const applicantRows = screen.getAllByTestId("case-applicant-row");
    expect(applicantRows).toHaveLength(2);
    for (const applicantRow of applicantRows) {
      expect(applicantRow.textContent).not.toContain("RGS-1001");
      expect(applicantRow.textContent).not.toContain("Skyline Travels");
    }
  });

  it("lists line items with their quantity, unit price and the case total", async () => {
    // LineItem.amountInr is a UNIT price and totalInr is the sum of
    // amountInr × quantity across items (schemas.ts). Rendering amountInr as
    // a line total is wrong for any quantity above one.
    renderCasePage({
      caseRecord: buildCase({
        lineItems: [
          { code: "VISA_FEE", label: "Visa fee", amountInr: 5000, quantity: 2, kind: "GOVT_FEE" },
          { code: "COURIER", label: "Courier", amountInr: 500, quantity: 3, kind: "ADDON" },
        ],
        totalInr: 11_500,
      }),
    });

    const lineItemRows = await screen.findAllByTestId("case-line-item-row");
    expect(lineItemRows).toHaveLength(2);

    expect(lineItemRows[0]!.textContent).toContain("Visa fee");
    expect(lineItemRows[0]!.textContent).toContain("2");
    // The unit price AND the line total, both, and they differ: a screen that
    // prints only `amountInr` passes an assertion for "₹5,000" while telling a
    // desk agent this line cost ₹5,000 when it cost ₹10,000.
    expect(lineItemRows[0]!.textContent).toContain("₹5,000");
    expect(lineItemRows[0]!.textContent).toContain("₹10,000");

    expect(lineItemRows[1]!.textContent).toContain("₹500");
    expect(lineItemRows[1]!.textContent).toContain("₹1,500");

    expect(screen.getByTestId("case-total").textContent).toContain("₹11,500");
    expect(screen.getByRole("button", { name: "Download invoice" })).toBeEnabled();
  });

  it("downloads an invoice PDF when line items exist", async () => {
    const { requestLog } = renderCasePage({
      caseRecord: buildCase({
        lineItems: [{ code: "VISA_FEE", label: "Visa fee", amountInr: 5000, quantity: 1, kind: "GOVT_FEE" }],
        totalInr: 5000,
      }),
    });

    // jsdom has no URL.createObjectURL -- stub enough for the download path.
    const createObjectUrl = vi.fn(() => "blob:invoice");
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createObjectUrl });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    fireEvent.click(await screen.findByRole("button", { name: "Download invoice" }));

    await waitFor(() => {
      expect(
        requestLog.some((request) => /\/invoice\?lineItemIndexes=/.test(request.url)),
      ).toBe(true);
      expect(createObjectUrl).toHaveBeenCalled();
    });
  });

  it("keeps Download invoice disabled when the case has no line items", async () => {
    renderCasePage({ caseRecord: buildCase({ lineItems: [], totalInr: 0 }) });

    expect(await screen.findByRole("button", { name: "Download invoice" })).toBeDisabled();
  });

  it("shows the entry type and remarks captured when the case was opened", async () => {
    renderCasePage({
      caseRecord: buildCase({ entryType: "MULTIPLE", remarks: "Passport copy is faint" }),
    });

    expect(await screen.findByTestId("case-field-entryType")).toHaveTextContent("Multiple entry");
    expect(screen.getByTestId("case-field-remarks")).toHaveTextContent("Passport copy is faint");
  });

  it("shows the document checklist and writes a mark change for one document", async () => {
    const { requestLog } = renderCasePage({
      caseRecord: buildCase({
        documentChecklist: [
          { label: "Passport", state: "MISSING" },
          { label: "Photo", state: "RECEIVED" },
        ],
      }),
    });

    expect(await screen.findByTestId("document-checklist")).toBeInTheDocument();
    expect(screen.getByLabelText("Passport status")).toHaveValue("MISSING");
    expect(screen.getByLabelText("Photo status")).toHaveValue("RECEIVED");

    fireEvent.change(screen.getByLabelText("Passport status"), { target: { value: "VERIFIED" } });

    await waitFor(() => {
      const checklistWrite = requestLog.find(
        (request) => request.method === "PUT" && request.url.includes("/document-checklist"),
      );
      expect(checklistWrite).toMatchObject({
        method: "PUT",
        body: { label: "Passport", state: "VERIFIED" },
      });
    });
  });

  it("edits one applicant's custody without touching its sibling", async () => {
    const user = userEvent.setup();
    const { requestLog } = renderCasePage({ caseRecord: buildCase() });

    const siblingCustodyControl = await screen.findByLabelText("Custody for applicant A2");
    await user.selectOptions(siblingCustodyControl, "AT_EMBASSY");

    await waitFor(() => {
      expect(requestLog.filter((entry) => entry.method === "PUT")).toHaveLength(1);
    });
    const [custodyWrite] = requestLog.filter((entry) => entry.method === "PUT");
    // The applicantRef in the PATH is the whole assertion: a route built from
    // the first applicant, or from the case alone, would move A1's passport
    // while the agent was looking at A2's row.
    expect(custodyWrite!.url).toContain("/cases/case_1/applicants/A2/custody");
    expect(custodyWrite!.url).not.toContain("/applicants/A1/");
    expect(custodyWrite!.body).toEqual({ toCustody: "AT_EMBASSY" });
  });

  it("CRM-118: sets one applicant's courier through PUT .../applicants/{ref}/courier", async () => {
    const user = userEvent.setup();
    const { requestLog } = renderCasePage({ caseRecord: buildCase() });

    const courierControl = await screen.findByLabelText("Courier for applicant A2");
    expect(courierControl).toHaveValue("");
    await user.selectOptions(courierControl, "DTDC");

    await waitFor(() => {
      expect(requestLog.filter((entry) => entry.method === "PUT")).toHaveLength(1);
    });
    const [courierWrite] = requestLog.filter((entry) => entry.method === "PUT");
    expect(courierWrite!.url).toContain("/cases/case_1/applicants/A2/courier");
    expect(courierWrite!.body).toEqual({ courierMode: "DTDC", trackingNumber: null });
  });

  it("CRM-118: saves a tracking number on Enter and clears the courier with 'Not couriered'", async () => {
    const user = userEvent.setup();
    const couriered = buildCase();
    couriered.applicants[0] = { ...couriered.applicants[0]!, courierMode: "BLUEDART" };
    const { requestLog } = renderCasePage({ caseRecord: couriered });

    const trackingInput = await screen.findByLabelText("Tracking number for applicant A1");
    await user.type(trackingInput, " BD123 {Enter}");
    await waitFor(() => {
      expect(requestLog.filter((entry) => entry.method === "PUT")).toHaveLength(1);
    });
    expect(requestLog.filter((entry) => entry.method === "PUT")[0]!.body).toEqual({
      courierMode: "BLUEDART",
      trackingNumber: "BD123",
    });

    await user.selectOptions(screen.getByLabelText("Courier for applicant A1"), "");
    await waitFor(() => {
      expect(requestLog.filter((entry) => entry.method === "PUT")).toHaveLength(2);
    });
    expect(requestLog.filter((entry) => entry.method === "PUT")[1]!.body).toEqual({
      courierMode: null,
      trackingNumber: null,
    });
  });

  it("CRM-118: shows the courier as text, with no control, to a read-only role", async () => {
    const couriered = buildCase();
    couriered.applicants[0] = { ...couriered.applicants[0]!, courierMode: "DTDC", trackingNumber: "D99" };
    renderCasePage({
      caseRecord: couriered,
      authState: { ...TEST_AUTH_STATE, roles: ["Viewer"], primaryRole: "Viewer" },
    });

    expect(await screen.findByText("DTDC · D99")).toBeInTheDocument();
    expect(screen.queryByLabelText("Courier for applicant A1")).toBeNull();
  });

  it("CRM-120: adds a line item with a typed name as code CUSTOM", async () => {
    const user = userEvent.setup();
    const { requestLog } = renderCasePage({ caseRecord: buildCase() });

    const addForm = await screen.findByTestId("add-line-item-form");
    expect(within(addForm).queryByLabelText("Item name")).toBeNull();
    await user.selectOptions(within(addForm).getByLabelText("Item"), crm.CUSTOM_LINE_ITEM_CODE);
    await user.type(within(addForm).getByLabelText("Item name"), "  Travel insurance  ");
    await user.clear(within(addForm).getByLabelText("Unit ₹"));
    await user.type(within(addForm).getByLabelText("Unit ₹"), "750");
    await user.click(within(addForm).getByRole("button", { name: "Add line" }));

    await waitFor(() => {
      expect(requestLog.filter((entry) => entry.method === "POST" && entry.url.endsWith("/line-items"))).toHaveLength(1);
    });
    const [lineItemWrite] = requestLog.filter((entry) => entry.method === "POST" && entry.url.endsWith("/line-items"));
    expect(lineItemWrite!.body).toEqual({
      lineItemCode: "CUSTOM",
      customLabel: "Travel insurance",
      quantity: 1,
      unitPriceInr: 750,
    });
  });

  it("offers no way to clear the visa type, because the PUT body cannot unset one", async () => {
    // Fix round 1, F3. An `<option value="">` here sent `{ visaType: "" }`,
    // which `cases.ts:152` counts as a change and `CrmCaseSchema.parse` then
    // rejects on `z.enum(VISA_TYPES)` -- so the field cleared optimistically
    // and snapped back with no explanation (a non-409 rolls back silently by
    // design). The Ledger's own editor never offered one either
    // (`EditableCell.tsx`'s visaType branch lists only `crm.VISA_TYPES`).
    const user = userEvent.setup();
    const { requestLog } = renderCasePage({ caseRecord: buildCase({ visaType: "TOURIST" }) });

    const visaTypeControl = await screen.findByLabelText("Visa type");
    const emptyOptionValues = within(visaTypeControl)
      .getAllByRole("option")
      .map((optionElement) => (optionElement as HTMLOptionElement).value)
      .filter((optionValue) => optionValue === "");
    expect(emptyOptionValues).toHaveLength(0);

    // And the control still works for a real value, so this is not passing
    // because the whole select went missing.
    await user.selectOptions(visaTypeControl, "WORK");
    await waitFor(() => {
      expect(requestLog.filter((entry) => entry.method === "PUT")).toHaveLength(1);
    });
    expect(requestLog.filter((entry) => entry.method === "PUT")[0]!.body).toEqual({ visaType: "WORK" });
  });

  it("commits the appointment date once, when the human confirms it, not on every keystroke", async () => {
    // Fix round 1, F4. React's `onChange` on a date input is the native
    // `input` event: typing a year digit by digit walks the value through
    // 0002-03-20, 0020-03-20, 0202-03-20 before reaching 2026-03-20, and each
    // of those is a COMPLETE, schema-valid date. Committing on change wrote
    // all four to the server. `fireEvent.change` rather than `user.type`
    // because that is exactly the sequence of values a date input hands React,
    // and it is the sequence -- not the typing -- this test is about.
    // Already APPOINTMENT_SET so booking the date does not also PUT /status.
    const { requestLog } = renderCasePage({
      caseRecord: buildCase({ appointmentDate: "2026-03-09", caseStatus: "APPOINTMENT_SET" }),
    });

    const appointmentDateControl = await screen.findByLabelText("Appointment date");
    for (const partiallyTypedDate of ["0002-03-20", "0020-03-20", "0202-03-20", "2026-03-20"]) {
      fireEvent.change(appointmentDateControl, { target: { value: partiallyTypedDate } });
    }
    expect(requestLog.filter((entry) => entry.method === "PUT")).toHaveLength(0);

    fireEvent.blur(appointmentDateControl);

    await waitFor(() => {
      expect(requestLog.filter((entry) => entry.method === "PUT")).toHaveLength(1);
    });
    expect(requestLog.filter((entry) => entry.method === "PUT")[0]!.body).toEqual({
      appointmentDate: "2026-03-20",
    });
  });

  it("writes nothing when the appointment date is cleared, because the PUT body cannot unset it", async () => {
    // Fix round 1, F3's other half: `appointmentDate: ""` fails the schema's
    // `isoDate` regex, so an empty value is a no-op rather than a rejected
    // write that rolls back without saying why.
    const { requestLog } = renderCasePage({ caseRecord: buildCase({ appointmentDate: "2026-03-09" }) });

    const appointmentDateControl = await screen.findByLabelText("Appointment date");
    fireEvent.change(appointmentDateControl, { target: { value: "" } });
    fireEvent.blur(appointmentDateControl);

    await waitFor(() => {
      expect(screen.getByLabelText("Appointment date")).toHaveValue("");
    });
    expect(requestLog.filter((entry) => entry.method === "PUT")).toHaveLength(0);
  });

  it("shows a case that could not be loaded as an error, not as an empty case", async () => {
    renderCasePage({ caseReadFails: true });

    const failureNotice = await screen.findByRole("alert");
    expect(failureNotice.textContent).toContain("could not be loaded");
    // The server's own words, not a paraphrase.
    expect(failureNotice.textContent).toContain("The case could not be read from storage");

    // An empty shell is the failure mode this test exists to forbid: a screen
    // showing a heading, blank fields and an empty applicant table reads as a
    // case with nothing on it, which is a different (and false) claim.
    expect(screen.queryByTestId("case-applicant-row")).not.toBeInTheDocument();
    expect(screen.queryByTestId("case-total")).not.toBeInTheDocument();
  });

  it("renders the audit timeline the events endpoint returned", async () => {
    renderCasePage({
      caseRecord: buildCase(),
      events: [
        {
          eventId: "e1",
          eventType: "PROPOSAL_APPROVED",
          caseId: "case_1",
          actorEmail: "ops@rgs.test",
          meta: { autoApplied: true, toolName: "set_custody" },
          createdAt: "2026-03-04T10:00:00.000Z",
        },
      ],
    });

    const timelineEntry = await screen.findByTestId("timeline-entry");
    expect(within(timelineEntry).getByText(/Applied automatically/)).toBeInTheDocument();
  });

  it("collapses a long timeline to the most recent 8 events and expands to all", async () => {
    // Oldest first, exactly as the events endpoint returns them: E01 is the
    // oldest, E10 the newest.
    const events: CrmEventView[] = Array.from({ length: 10 }, (_unused, index) => {
      const applicantRef = `E${String(index + 1).padStart(2, "0")}`;
      return {
        eventId: `e${index + 1}`,
        eventType: "APPLICANT_ADDED",
        caseId: "case_1",
        actorEmail: "ops@rgs.test",
        meta: { applicantRef },
        createdAt: `2026-03-${String(index + 1).padStart(2, "0")}T10:00:00.000Z`,
      };
    });
    renderCasePage({ caseRecord: buildCase(), events });

    await screen.findAllByTestId("timeline-entry");
    const collapsedTitles = screen.getAllByTestId("timeline-entry-title").map((title) => title.textContent ?? "");
    expect(collapsedTitles).toHaveLength(8);
    // The newest is visible, the two oldest (beyond the window) are not.
    expect(collapsedTitles[collapsedTitles.length - 1]).toContain("E10");
    expect(collapsedTitles.some((title) => title.includes("Applicant E01 "))).toBe(false);
    expect(collapsedTitles.some((title) => title.includes("Applicant E02 "))).toBe(false);
    expect(collapsedTitles[0]).toContain("E03");

    fireEvent.click(screen.getByRole("button", { name: "Show all 10 events" }));
    expect(screen.getAllByTestId("timeline-entry")).toHaveLength(10);
    expect(screen.getAllByTestId("timeline-entry-title")[0]).toHaveTextContent("E01");
  });

  it("shows the group name beside the REF and each applicant's REF NO and name", async () => {
    renderCasePage({
      caseRecord: {
        ...buildCase({
          groupName: "Sharma Family",
          applicants: [
            { applicantRef: "A1", travellerId: "trv_1", refNo: "RGS-2026-0912", custody: "WITH_RGS", outcome: "PENDING" },
            { applicantRef: "A2", travellerId: "trv_2", custody: "WITH_RGS", outcome: "PENDING" },
          ],
        }),
        travellers: { trv_1: { fullName: "Rahul Sharma" } },
      },
    });

    await screen.findByRole("heading", { name: "RGS-1001" });
    expect(screen.getByText("Sharma Family")).toBeInTheDocument();

    const applicantRows = screen.getAllByTestId("case-applicant-row");
    expect(within(applicantRows[0]!).getByText("RGS-2026-0912")).toBeInTheDocument();
    expect(within(applicantRows[0]!).getByText("Rahul Sharma")).toBeInTheDocument();
    // No refNo on a multi-applicant case falls back to the internal ref; no
    // traveller in the map falls back to the shared placeholder.
    expect(within(applicantRows[1]!).getByText("A2")).toBeInTheDocument();
    expect(within(applicantRows[1]!).getByText("Unnamed applicant")).toBeInTheDocument();
  });

  it("saves the client email on blur through PUT /cases/{caseId} and clears it with null", async () => {
    const { requestLog } = renderCasePage({ caseRecord: buildCase({ clientEmail: "old@example.com" }) });
    const clientEmailInput = await screen.findByLabelText("Client email");
    expect(clientEmailInput).toHaveValue("old@example.com");

    fireEvent.change(clientEmailInput, { target: { value: " priya@example.com " } });
    fireEvent.blur(clientEmailInput);
    await waitFor(() =>
      expect(
        requestLog.find((request) => request.method === "PUT" && request.url.endsWith("/cases/case_1")),
      ).toMatchObject({ body: { clientEmail: "priya@example.com" } }),
    );

    fireEvent.change(clientEmailInput, { target: { value: "" } });
    fireEvent.blur(clientEmailInput);
    await waitFor(() =>
      expect(
        requestLog.filter((request) => request.method === "PUT" && request.url.endsWith("/cases/case_1")).at(-1),
      ).toMatchObject({ body: { clientEmail: null } }),
    );
  });

  it("CRM-119: shows one passport per applicant by default and saves a typed count on Enter", async () => {
    const { requestLog } = renderCasePage({ caseRecord: buildCase({}) });
    const passportCountInput = await screen.findByLabelText("No. of passports");
    expect(passportCountInput).toHaveValue(null);
    expect(screen.getByText("One per applicant")).toBeInTheDocument();

    fireEvent.change(passportCountInput, { target: { value: "3" } });
    fireEvent.keyDown(passportCountInput, { key: "Enter" });
    await waitFor(() =>
      expect(
        requestLog.find((request) => request.method === "PUT" && request.url.endsWith("/cases/case_1")),
      ).toMatchObject({ body: { passportCount: 3 } }),
    );
  });

  it("does not write when the client email is unchanged on blur", async () => {
    const { requestLog } = renderCasePage({ caseRecord: buildCase({ clientEmail: "old@example.com" }) });
    const clientEmailInput = await screen.findByLabelText("Client email");

    fireEvent.blur(clientEmailInput);

    expect(requestLog.filter((request) => request.method === "PUT")).toHaveLength(0);
  });

  it("commits the client email once, not twice, when Enter is followed by blur", async () => {
    const { requestLog } = renderCasePage({ caseRecord: buildCase({ clientEmail: "old@example.com" }) });
    const clientEmailInput = await screen.findByLabelText("Client email");

    fireEvent.change(clientEmailInput, { target: { value: "priya@example.com" } });
    fireEvent.keyDown(clientEmailInput, { key: "Enter" });
    fireEvent.blur(clientEmailInput);

    await waitFor(() =>
      expect(
        requestLog.find((request) => request.method === "PUT" && request.url.endsWith("/cases/case_1")),
      ).toMatchObject({ body: { clientEmail: "priya@example.com" } }),
    );
    expect(
      requestLog.filter((request) => request.method === "PUT" && request.url.endsWith("/cases/case_1")),
    ).toHaveLength(1);
  });

  it("reverts the client email draft and reports the failure when the server rejects the save (F3)", async () => {
    renderCasePage({
      caseRecord: buildCase({ clientEmail: "old@example.com" }),
      caseDetailsWriteFails: true,
    });
    const clientEmailInput = await screen.findByLabelText("Client email");

    fireEvent.change(clientEmailInput, { target: { value: "priya@example" } });
    fireEvent.blur(clientEmailInput);

    const failureAlert = await screen.findByRole("alert");
    expect(failureAlert).toHaveTextContent("Not saved");
    expect(clientEmailInput).toHaveValue("old@example.com");
  });

  it("saves the vendor email through PUT /partners/{partnerId}/contact", async () => {
    const { requestLog } = renderCasePage();
    const vendorEmailInput = await screen.findByLabelText("Vendor email");
    expect(vendorEmailInput).toHaveValue("desk@skyline.test");

    fireEvent.change(vendorEmailInput, { target: { value: "ops@skyline.test" } });
    fireEvent.keyDown(vendorEmailInput, { key: "Enter" });

    await waitFor(() =>
      expect(
        requestLog.find((request) => request.method === "PUT" && request.url.endsWith("/partners/partner_1/contact")),
      ).toMatchObject({ body: { contactEmail: "ops@skyline.test" } }),
    );
  });
});
