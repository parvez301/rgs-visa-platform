import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { COUNTRY_PRODUCTS, type CountryConfigEntry } from "@rgs/shared";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigPage } from "../src/pages/ConfigPage";
import { adminApi } from "../src/lib/adminApi";
import { AuthContext, type AuthState } from "../src/lib/auth";

vi.mock("../src/lib/adminApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/adminApi")>();
  return {
    ...actual,
    adminApi: {
      ...actual.adminApi,
      listCountries: vi.fn(),
      putCountry: vi.fn(),
      seedCountries: vi.fn(),
    },
  };
});

const ownerAuth: AuthState = {
  isLoading: false,
  isSignedIn: true,
  email: "owner@rgs.test",
  idToken: "test-token",
  roles: ["Owner"],
  primaryRole: "Owner",
  needsNewPassword: false,
  signIn: async () => "signedIn",
  completeNewPassword: async () => {},
  signOut: () => {},
};

const ae: CountryConfigEntry = {
  ...COUNTRY_PRODUCTS.find((countryProduct) => countryProduct.countryCode === "AE")!,
  hidden: false,
  requiredDocuments: [
    { label: "Passport bio page", portalDocType: "PASSPORT_BIO" },
    { label: "Passport-size photo", portalDocType: "PHOTO" },
  ],
};

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider value={ownerAuth}>
        <MemoryRouter>
          <ConfigPage />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

async function openAeDrawer(user: ReturnType<typeof userEvent.setup>) {
  const countryCell = await screen.findByText("United Arab Emirates");
  const row = countryCell.closest("tr")!;
  await user.click(within(row).getByRole("button", { name: "Edit" }));
}

beforeEach(() => {
  vi.mocked(adminApi.listCountries).mockResolvedValue([ae]);
  vi.mocked(adminApi.putCountry).mockImplementation(async (_token, product) => product);
});

describe("ConfigPage requiredDocuments editor", () => {
  it("lets an admin add a document label and optional portal DocType", async () => {
    const user = userEvent.setup();
    renderPage();
    await openAeDrawer(user);

    await user.type(screen.getByLabelText("Document label"), "Office form");
    await user.click(screen.getByRole("button", { name: "Add document" }));
    expect(screen.getByText("Office form")).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Portal upload for Office form"), "ITR");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(adminApi.putCountry).toHaveBeenCalledTimes(1));
    const saved = vi.mocked(adminApi.putCountry).mock.calls[0]![1];
    expect(saved.requiredDocuments).toEqual([
      ...ae.requiredDocuments,
      { label: "Office form", portalDocType: "ITR" },
    ]);
    expect("docsRequired" in saved).toBe(false);
  });

  it("adds a label with no portal DocType by default", async () => {
    const user = userEvent.setup();
    renderPage();
    await openAeDrawer(user);

    await user.type(screen.getByLabelText("Document label"), "Office form");
    await user.click(screen.getByRole("button", { name: "Add document" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(adminApi.putCountry).toHaveBeenCalled());
    const saved = vi.mocked(adminApi.putCountry).mock.calls[0]![1];
    expect(saved.requiredDocuments.at(-1)).toEqual({ label: "Office form" });
  });

  it("removes and reorders documents", async () => {
    const user = userEvent.setup();
    renderPage();
    await openAeDrawer(user);

    await user.click(screen.getByRole("button", { name: "Move Passport-size photo up" }));
    await user.click(screen.getByRole("button", { name: "Remove Passport bio page" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(adminApi.putCountry).toHaveBeenCalled());
    const saved = vi.mocked(adminApi.putCountry).mock.calls[0]![1];
    expect(saved.requiredDocuments).toEqual([
      { label: "Passport-size photo", portalDocType: "PHOTO" },
    ]);
  });

  it("blocks adding a duplicate label", async () => {
    const user = userEvent.setup();
    renderPage();
    await openAeDrawer(user);

    await user.type(screen.getByLabelText("Document label"), "passport bio page");
    await user.click(screen.getByRole("button", { name: "Add document" }));
    expect(screen.getByText(/already in the list/i)).toBeInTheDocument();
  });

  it("blocks a portal DocType used by two rows", async () => {
    const user = userEvent.setup();
    renderPage();
    await openAeDrawer(user);

    await user.type(screen.getByLabelText("Document label"), "Second photo");
    await user.click(screen.getByRole("button", { name: "Add document" }));
    await user.selectOptions(screen.getByLabelText("Portal upload for Second photo"), "PHOTO");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(adminApi.putCountry).not.toHaveBeenCalled();
    expect(screen.getByText(/portal document type.*once/i)).toBeInTheDocument();
  });

  it("blocks activating a Fulfilled country with an empty checklist", async () => {
    const user = userEvent.setup();
    renderPage();
    await openAeDrawer(user);

    await user.click(screen.getByRole("button", { name: "Remove Passport bio page" }));
    await user.click(screen.getByRole("button", { name: "Remove Passport-size photo" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(adminApi.putCountry).not.toHaveBeenCalled();
    expect(screen.getByText(/without a documents checklist/i)).toBeInTheDocument();
  });
});

describe("ConfigPage country master (CRM-only countries)", () => {
  const zimbabwe: CountryConfigEntry = {
    countryCode: "ZW",
    productCode: "ZW_COUNTRY",
    countryName: "Zimbabwe",
    requiredDocuments: [],
    active: false,
    hidden: false,
  };

  async function openZimbabweDrawer(user: ReturnType<typeof userEvent.setup>) {
    const countryCell = await screen.findByText("Zimbabwe");
    await user.click(within(countryCell.closest("tr")!).getByRole("button", { name: "Edit" }));
  }

  it("shows a CRM-only country with blank website fields and no requirements", async () => {
    vi.mocked(adminApi.listCountries).mockResolvedValue([ae, zimbabwe]);
    renderPage();
    const row = (await screen.findByText("Zimbabwe")).closest("tr")!;
    expect(within(row).getByText("None yet")).toBeInTheDocument();
    expect(screen.getByText(/2 countries · 1 on website/)).toBeInTheDocument();
  });

  it("saves requirements and the hidden flag without fees or days", async () => {
    vi.mocked(adminApi.listCountries).mockResolvedValue([zimbabwe]);
    const user = userEvent.setup();
    renderPage();
    await openZimbabweDrawer(user);

    await user.type(screen.getByLabelText("Document label"), "Passport");
    await user.click(screen.getByRole("button", { name: "Add document" }));
    await user.click(screen.getByRole("checkbox", { name: /Hidden in CRM/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(adminApi.putCountry).toHaveBeenCalledTimes(1));
    const saved = vi.mocked(adminApi.putCountry).mock.calls[0]![1];
    expect(saved).toEqual({ ...zimbabwe, hidden: true, requiredDocuments: [{ label: "Passport" }] });
  });

  it("names the missing website fields instead of saving an incomplete website country", async () => {
    vi.mocked(adminApi.listCountries).mockResolvedValue([zimbabwe]);
    const user = userEvent.setup();
    renderPage();
    await openZimbabweDrawer(user);

    await user.click(screen.getByRole("checkbox", { name: /On website/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(/To show this country on the website, fill in: Visa type/)).toBeInTheDocument();
    expect(adminApi.putCountry).not.toHaveBeenCalled();
  });

  it("filters to countries without requirements", async () => {
    vi.mocked(adminApi.listCountries).mockResolvedValue([ae, zimbabwe]);
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Zimbabwe");
    await user.click(screen.getByRole("button", { name: "No requirements" }));
    expect(screen.getByText("Zimbabwe")).toBeInTheDocument();
    expect(screen.queryByText("United Arab Emirates")).not.toBeInTheDocument();
  });
});
