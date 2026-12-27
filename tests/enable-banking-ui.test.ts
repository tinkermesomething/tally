import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("@/app/settings/bank-sync-actions", () => ({
  saveEnableBankingCredentialsAction: vi.fn(),
  clearEnableBankingCredentialsAction: vi.fn(),
  listBankInstitutions: vi.fn(),
  startBankConnection: vi.fn(),
}));

import { EnableBankingCredentialsForm } from "@/components/settings/enable-banking-credentials-form";
import { ConnectBankAccountDialog } from "@/components/settings/connect-bank-account-dialog";

describe("EnableBankingCredentialsForm", () => {
  it("before setup: asks for the id and the key, shows the exact redirect URL to register, and cannot save an empty form", () => {
    const html = renderToStaticMarkup(createElement(EnableBankingCredentialsForm, { configured: false, redirectUrl: "https://tally.test/settings/enable-banking-callback" }));
    expect(html).toContain("Application id");
    expect(html).toContain("eb-private-key");
    expect(html).toContain("https://tally.test/settings/enable-banking-callback");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>\s*Save/);
  });

  it("describes the redirect in words when the server has none configured, instead of printing nothing", () => {
    const html = renderToStaticMarkup(createElement(EnableBankingCredentialsForm, { configured: false, redirectUrl: null }));
    expect(html).toContain("/settings/enable-banking-callback");
  });

  it("after setup: never shows a key field, so a saved private key can't be read back out of the page", () => {
    const html = renderToStaticMarkup(createElement(EnableBankingCredentialsForm, { configured: true, redirectUrl: null }));
    expect(html).toContain("Your Enable Banking application is set up.");
    expect(html).not.toContain("textarea");
    expect(html).not.toContain("eb-private-key");
    expect(html).not.toContain("BEGIN");
  });
});

describe("ConnectBankAccountDialog", () => {
  it("with no provider set up, the button is disabled and says why", () => {
    const html = renderToStaticMarkup(createElement(ConnectBankAccountDialog, { providers: [] }));
    expect(html).toMatch(/<button[^>]*disabled/);
    expect(html).toContain("Set up a bank provider below first");
  });

  it("with a provider set up, the button is live", () => {
    const html = renderToStaticMarkup(createElement(ConnectBankAccountDialog, { providers: [{ id: "enable_banking", label: "Enable Banking" }] }));
    expect(html).toContain("Connect account");
    expect(html).not.toContain("Set up a bank provider below first");
  });
});
