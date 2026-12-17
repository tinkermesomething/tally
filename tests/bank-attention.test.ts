import { describe, expect, it, vi } from "vitest";
import { withTestDb } from "./helpers/db";
import { asSignedInUser } from "./helpers/user";
import { banksNeedingAttention, needsAttention, EXPIRY_WARNING_DAYS } from "@/lib/consent";
import { addBankAccount, CSV_PROVIDER, getBankAccounts } from "@/lib/db/bank-sync";
import { createCsvAccount } from "@/lib/db/csv-import";

const now = Date.UTC(2026, 11, 17, 12);
const inDays = (d: number) => new Date(now + d * 86_400_000);
const acct = (id: number, displayName: string, days: number, alias: string | null = null) => ({ id, displayName, alias, consentExpiresAt: inDays(days) });

describe("banksNeedingAttention", () => {
  it("lists expired and soon-to-expire accounts, most urgent first, and skips the rest", () => {
    const list = banksNeedingAttention(
      [acct(1, "Far", 60), acct(2, "Soon", 5), acct(3, "Gone", -3), acct(4, "Edge", EXPIRY_WARNING_DAYS), acct(5, "Just outside", EXPIRY_WARNING_DAYS + 1)],
      now
    );
    expect(list).toEqual([
      { id: 3, name: "Gone", daysLeft: -3 },
      { id: 2, name: "Soon", daysLeft: 5 },
      { id: 4, name: "Edge", daysLeft: EXPIRY_WARNING_DAYS },
    ]);
  });

  it("is empty when nothing needs renewing", () => {
    expect(banksNeedingAttention([acct(1, "A", 80)], now)).toEqual([]);
    expect(banksNeedingAttention([], now)).toEqual([]);
  });

  it("uses the user's own name, and tells two same-named accounts apart even when only one is listed", () => {
    expect(banksNeedingAttention([acct(1, "NatWest", 2, "Bills")], now)[0].name).toBe("Bills");
    const list = banksNeedingAttention([acct(1, "Revolut", 90), acct(2, "Revolut", 2)], now);
    expect(list).toEqual([{ id: 2, name: "Revolut (#2)", daysLeft: 2 }]);
  });

  it("keeps today as 'ends today', not expired", () => {
    expect(needsAttention(0)).toBe(true);
    expect(banksNeedingAttention([{ id: 1, displayName: "A", consentExpiresAt: new Date(now + 3600_000) }], now)[0].daysLeft).toBe(1);
    // Rounded up, so an hour past still reads "ends today"; Math.abs because ceil(-0.04) is -0.
    expect(Math.abs(banksNeedingAttention([{ id: 1, displayName: "A", consentExpiresAt: new Date(now - 3600_000) }], now)[0].daysLeft)).toBe(0);
  });
});

const gc = vi.hoisted(() => ({
  listInstitutions: vi.fn(),
  createAgreement: vi.fn(),
  createRequisition: vi.fn(),
}));
const jar = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { email: "t@t", sub: "test-sub" } }) }));
vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("next/headers", () => ({ cookies: async () => jar }));
vi.mock("@/lib/gocardless", async (orig) => ({ ...(await orig<typeof import("@/lib/gocardless")>()), ...gc }));

import { reconnectBankAccount } from "@/app/settings/bank-sync-actions";

withTestDb();

const bank = (institutionId = "NATWEST_NWBKGB2L") =>
  addBankAccount({ provider: "gocardless", institutionId, requisitionId: "r1", externalAccountId: "e1", displayName: "NatWest", consentExpiresAt: inDays(-1) });

describe("reconnectBankAccount", () => {
  it(
    "starts a new consent for the account's own bank and returns the bank's link",
    asSignedInUser("test-sub", "t@t", async () => {
      process.env.GOCARDLESS_REDIRECT_URL = "http://localhost:3000/settings/bank-sync-callback";
      const a = await bank();
      gc.listInstitutions.mockResolvedValue([
        { id: "OTHER", name: "Other", transaction_total_days: 90, max_access_valid_for_days: 90 },
        { id: "NATWEST_NWBKGB2L", name: "NatWest", transaction_total_days: 540, max_access_valid_for_days: 90 },
      ]);
      gc.createAgreement.mockResolvedValue({ id: "ag1", access_valid_for_days: 90 });
      gc.createRequisition.mockResolvedValue({ id: "rq1", link: "https://bank.example/consent" });

      expect(await reconnectBankAccount(a.id)).toEqual({ link: "https://bank.example/consent" });
      expect(gc.createAgreement).toHaveBeenCalledWith(expect.objectContaining({ id: "NATWEST_NWBKGB2L", max_access_valid_for_days: 90 }));
      const [, value] = jar.set.mock.calls.at(-1)!;
      expect(JSON.parse(value)).toMatchObject({ requisitionId: "rq1", institutionId: "NATWEST_NWBKGB2L", institutionName: "NatWest", accessValidForDays: 90 });
    })
  );

  it(
    "says so when the bank is no longer in the provider's list, and starts nothing",
    asSignedInUser("test-sub", "t@t", async () => {
      const a = await bank("GONE_BANK");
      gc.listInstitutions.mockResolvedValue([]);
      gc.createAgreement.mockClear();
      await expect(reconnectBankAccount(a.id)).rejects.toThrow(/Connect account/);
      expect(gc.createAgreement).not.toHaveBeenCalled();
    })
  );

  it(
    "refuses a CSV-only account and an unknown id",
    asSignedInUser("test-sub", "t@t", async () => {
      const csv = await createCsvAccount("Old card");
      expect(csv.provider).toBe(CSV_PROVIDER);
      expect(banksNeedingAttention((await getBankAccounts()).filter((x) => x.provider !== CSV_PROVIDER), now)).toEqual([]);
      await expect(reconnectBankAccount(csv.id)).rejects.toThrow(/no bank connection/);
      await expect(reconnectBankAccount(99999)).rejects.toThrow(/no bank connection/);
    })
  );
});
