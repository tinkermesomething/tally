import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { eq } from "drizzle-orm";
import { withTestDb } from "./helpers/db";
import { asSignedInUser } from "./helpers/user";
import { generateAppKey, newFakeState, startFakeEnableBanking, type FakeState } from "./helpers/fake-enable-banking";
import { db } from "@/lib/db";
import { bankAccounts, enableBankingCredentials, importedTransactions } from "@/lib/db/schema";

const gc = vi.hoisted(() => ({ getAccountTransactions: vi.fn(), getAccountBalances: vi.fn(), listInstitutions: vi.fn(), createAgreement: vi.fn(), createRequisition: vi.fn() }));
vi.mock("@/lib/gocardless", async (orig) => ({ ...(await orig<typeof import("@/lib/gocardless")>()), ...gc }));
const jar = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    get: (k: string) => (store.has(k) ? { value: store.get(k) } : undefined),
    set: vi.fn((...args: [name: string, value: string, options?: unknown]) => void store.set(args[0], args[1])),
    delete: vi.fn((k: string) => void store.delete(k)),
  };
});
vi.mock("@/auth", () => ({ auth: async () => ({ user: { email: "t@t", sub: "test-sub" } }) }));
vi.mock("next/cache", () => ({ revalidatePath() {} }));
vi.mock("next/headers", () => ({ cookies: async () => jar }));

import { syncBankAccount, syncAllBankAccounts, linkOrRenewBankAccount, getBankAccounts, stageImportedTransactions } from "@/lib/db/bank-sync";
import {
  setEnableBankingCredentials,
  getEnableBankingCredentials,
  hasEnableBankingCredentials,
  clearEnableBankingCredentials,
} from "@/lib/db/enable-banking-credentials";
import { listBankInstitutions, startBankConnection, reconnectBankAccount, saveEnableBankingCredentialsAction } from "@/app/settings/bank-sync-actions";
import { GET as callback } from "@/app/settings/enable-banking-callback/route";
import { resolveCurrentUser } from "@/lib/db/current-user";
import { EB_PENDING_COOKIE } from "@/lib/enable-banking";

const APP_ID = "app-sync";
const keys = generateAppKey();
let state: FakeState;
let server: Awaited<ReturnType<typeof startFakeEnableBanking>>;
const saved = { api: process.env.ENABLE_BANKING_API_URL, redirect: process.env.ENABLE_BANKING_REDIRECT_URL };

beforeAll(async () => {
  state = newFakeState();
  server = await startFakeEnableBanking(state, APP_ID, keys.publicKeyPem);
  process.env.ENABLE_BANKING_API_URL = server.url;
  process.env.ENABLE_BANKING_REDIRECT_URL = "https://tally.test/settings/enable-banking-callback";
});
afterAll(async () => {
  await server.close();
  for (const [k, v] of [["ENABLE_BANKING_API_URL", saved.api], ["ENABLE_BANKING_REDIRECT_URL", saved.redirect]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(() => {
  Object.assign(state, newFakeState());
  jar.store.clear();
  jar.set.mockClear();
  jar.delete.mockClear();
  gc.getAccountTransactions.mockReset();
  gc.getAccountBalances.mockReset();
  gc.listInstitutions.mockReset();
  gc.createAgreement.mockReset();
  gc.createRequisition.mockReset();
});

withTestDb();

const savedCreds = () => setEnableBankingCredentials(APP_ID, keys.privateKeyPem);
const ebAccount = async (externalAccountId = "u1", stableAccountId: string | undefined = "hash-1", lastSyncedAt: Date | null = null) => {
  const [a] = await db
    .insert(bankAccounts)
    .values({ provider: "enable_banking", institutionId: "AIB", requisitionId: "sess-0", externalAccountId, stableAccountId, displayName: "AIB - Current", consentExpiresAt: new Date(Date.now() + 1e9), lastSyncedAt })
    .returning();
  return a;
};
const row = (over: Record<string, unknown> = {}) => ({
  entry_reference: "ref-1",
  transaction_amount: { amount: "9.95", currency: "GBP" },
  credit_debit_indicator: "DBIT",
  status: "BOOK",
  booking_date: "2026-12-20",
  creditor: { name: "S2S Ltd" },
  ...over,
});
const staged = () => db.select().from(importedTransactions);
const goodSessionFor = (hash: string) => {
  state.session.accounts = [{ uid: "u-de", identification_hash: hash, account_id: { iban: "DE00TEST" } }];
  state.pages["u-de"] = [[]];
};

describe("Enable Banking credentials", () => {
  it("stores one set per user, trimmed, and says whether they exist without returning the key", async () => {
    expect(await hasEnableBankingCredentials()).toBe(false);
    await setEnableBankingCredentials(`  ${APP_ID}  `, `\n${keys.privateKeyPem}\n`);
    expect(await hasEnableBankingCredentials()).toBe(true);
    expect(await getEnableBankingCredentials()).toEqual({ applicationId: APP_ID, privateKeyPem: keys.privateKeyPem.trim() });
  });

  it("replaces in place: saving twice never leaves two rows", async () => {
    await savedCreds();
    await setEnableBankingCredentials("app-other", keys.privateKeyPem);
    expect(await db.select().from(enableBankingCredentials)).toHaveLength(1);
    expect((await getEnableBankingCredentials())?.applicationId).toBe("app-other");
  });

  it("refuses a bad key and keeps what was there", async () => {
    await savedCreds();
    await expect(setEnableBankingCredentials("x", "not a key")).rejects.toThrow(/not a private key/);
    await expect(setEnableBankingCredentials("", keys.privateKeyPem)).rejects.toThrow(/both/);
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    await expect(setEnableBankingCredentials("x", privateKey.export({ type: "pkcs8", format: "pem" }).toString())).rejects.toThrow(/RSA/);
    expect((await getEnableBankingCredentials())?.applicationId).toBe(APP_ID);
  });

  it("clears", async () => {
    await savedCreds();
    await clearEnableBankingCredentials();
    expect(await getEnableBankingCredentials()).toBeNull();
  });
});

describe("syncing an Enable Banking account", () => {
  it("stages booked rows, caches pending rows for the preview, and caches the balance", async () => {
    await savedCreds();
    const a = await ebAccount();
    state.pages.u1 = [[row(), row({ entry_reference: "ref-2", credit_debit_indicator: "CRDT", transaction_amount: { amount: "1500.00", currency: "GBP" }, debtor: { name: "ACME PAYROLL" }, creditor: null })], [row({ entry_reference: "ref-3", transaction_amount: { amount: "0.29", currency: "GBP" }, creditor: { name: "BUS" } })]];
    state.pages.u1[1].push(row({ entry_reference: null, status: "PDNG", booking_date: null, value_date: "2026-12-21", creditor: { name: "PENDING CAFE" } }));
    state.balances.u1 = [
      { name: "b", balance_type: "CLBD", balance_amount: { currency: "GBP", amount: "100.00" } },
      { name: "a", balance_type: "ITAV", balance_amount: { currency: "GBP", amount: "1.01" } },
    ];

    expect(await syncBankAccount(a.id)).toEqual({ staged: 3 });
    expect((await staged()).map((r) => [r.importedId, r.amountPence, r.payeeRaw]).sort()).toEqual([
      ["ref-1", -995, "S2S Ltd"],
      ["ref-2", 150000, "ACME PAYROLL"],
      ["ref-3", -29, "BUS"],
    ]);
    const after = (await getBankAccounts())[0];
    expect(after.cachedBalancePence).toBe(101);
    expect(after.lastSyncedAt).not.toBeNull();
    expect(JSON.parse(after.pendingPreviewJson!)).toEqual([{ amountPence: -995, date: "2026-12-21", payeeRaw: "PENDING CAFE" }]);
  });

  it("stages nothing twice when the same rows come back", async () => {
    await savedCreds();
    const a = await ebAccount();
    state.pages.u1 = [[row(), row({ entry_reference: null })]];
    expect((await syncBankAccount(a.id)).staged).toBe(2);
    expect((await syncBankAccount(a.id)).staged).toBe(0);
    expect(await staged()).toHaveLength(2);
  });

  it("asks only for what is new: date_from is the last sync minus the 7-day overlap, none on the first sync", async () => {
    await savedCreds();
    const last = new Date("2026-12-20T10:00:00Z");
    const first = await ebAccount("u1", "h1", null);
    const later = await ebAccount("u2", "h2", last);
    state.pages.u1 = [[]];
    state.pages.u2 = [[]];
    await syncBankAccount(first.id);
    await syncBankAccount(later.id);
    const dates = state.requests.filter((r) => r.path.endsWith("/transactions")).map((r) => r.query.get("date_from"));
    expect(dates).toEqual([null, "2026-12-13"]);
  });

  it("still syncs when the balance call fails, and leaves the balance empty", async () => {
    await savedCreds();
    const a = await ebAccount();
    state.pages.u1 = [[row()]];
    state.balancesStatus = 500;
    expect((await syncBankAccount(a.id)).staged).toBe(1);
    const after = (await getBankAccounts())[0];
    expect(after.cachedBalancePence).toBeNull();
    expect(after.lastSyncedAt).not.toBeNull();
  });

  it("says what to do when the user never set up Enable Banking", async () => {
    const a = await ebAccount();
    await expect(syncBankAccount(a.id)).rejects.toThrow(/isn't set up yet/);
  });

  it("does not advance lastSyncedAt when the bank call fails, so nothing is skipped next time", async () => {
    await savedCreds();
    const a = await ebAccount();
    state.expired = true;
    state.pages.u1 = [[row()]];
    await expect(syncBankAccount(a.id)).rejects.toMatchObject({ code: "EXPIRED_SESSION" });
    expect((await getBankAccounts())[0].lastSyncedAt).toBeNull();
    expect(await staged()).toHaveLength(0);
  });

  it("refuses a provider it does not know, instead of guessing one", async () => {
    const [a] = await db.insert(bankAccounts).values({ provider: "mystery", institutionId: "i", requisitionId: "r", externalAccountId: "e", displayName: "X", consentExpiresAt: new Date(Date.now() + 1e9) }).returning();
    await expect(syncBankAccount(a.id)).rejects.toThrow(/Unknown bank provider "mystery"/);
  });

  it("syncs GoCardless and Enable Banking accounts in one pass, and one failing account does not stop the rest", async () => {
    await savedCreds();
    const eb = await ebAccount("u1", "h1");
    const broken = await ebAccount("u-missing", "h2");
    const [g] = await db.insert(bankAccounts).values({ provider: "gocardless", institutionId: "GC_BANK", requisitionId: "r", externalAccountId: "gc-ext", displayName: "GC bank", consentExpiresAt: new Date(Date.now() + 1e9) }).returning();
    state.pages.u1 = [[row()]];
    gc.getAccountTransactions.mockResolvedValue({
      booked: [{ transactionId: "gc-1", bookingDate: "2026-12-20", transactionAmount: { amount: "-5.00", currency: "GBP" }, creditorName: "GC SHOP" }],
      pending: [{ valueDate: "2026-12-21", transactionAmount: { amount: "-1.50", currency: "GBP" }, creditorName: "GC PENDING" }],
    });
    gc.getAccountBalances.mockResolvedValue([{ balanceType: "interimAvailable", balanceAmount: { amount: "50.00", currency: "GBP" } }]);

    const results = await syncAllBankAccounts();
    const byId = new Map(results.map((r) => [r.bankAccountId, r]));
    expect(byId.get(eb.id)).toMatchObject({ ok: true, staged: 1 });
    expect(byId.get(g.id)).toMatchObject({ ok: true, staged: 1 });
    expect(byId.get(broken.id)).toMatchObject({ ok: false, error: expect.stringContaining("INVALID_ACCOUNT_ID") });
    const gcAfter = (await getBankAccounts()).find((x) => x.id === g.id)!;
    expect(gcAfter.cachedBalancePence).toBe(5000);
    expect(JSON.parse(gcAfter.pendingPreviewJson!)).toEqual([{ amountPence: -150, date: "2026-12-21", payeeRaw: "GC PENDING" }]);
    expect(gc.getAccountTransactions).toHaveBeenCalledWith("gc-ext", undefined);
  });
});

describe("renewing consent", () => {
  const link = (over: Partial<Parameters<typeof linkOrRenewBankAccount>[0]> = {}) =>
    linkOrRenewBankAccount({ provider: "enable_banking", institutionId: "AIB", requisitionId: "sess-2", externalAccountId: "u-new", stableAccountId: "hash-1", displayName: "AIB - Current", consentExpiresAt: new Date("2027-06-20T00:00:00Z"), ...over });

  it("updates the same row when the bank hands out a new account id, because the stable hash matches", async () => {
    const old = await ebAccount("u-old", "hash-1", new Date("2026-12-01T00:00:00Z"));
    await db.update(bankAccounts).set({ alias: "Main", archivedAt: new Date() }).where(eq(bankAccounts.id, old.id));

    const renewed = await link();
    expect(renewed.id).toBe(old.id);
    expect(renewed).toMatchObject({ externalAccountId: "u-new", requisitionId: "sess-2", alias: "Main", archivedAt: null });
    expect(renewed.consentExpiresAt.toISOString()).toBe("2027-06-20T00:00:00.000Z");
    expect(renewed.lastSyncedAt?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(await db.select().from(bankAccounts)).toHaveLength(1);
  });

  it("keeps history attached and never double-stages a row that comes back under the new session", async () => {
    await savedCreds();
    const old = await ebAccount("u-old", "hash-1");
    await stageImportedTransactions(old.id, [{ importedId: "ref-1", amountPence: -995, bookingDate: "2026-12-20", payeeRaw: "S2S Ltd" }]);
    await link();
    state.pages["u-new"] = [[row({ entry_reference: "ref-1" }), row({ entry_reference: "ref-9", transaction_amount: { amount: "2.00", currency: "GBP" } })]];
    expect((await syncBankAccount(old.id)).staged).toBe(1);
    expect((await staged()).map((r) => r.importedId).sort()).toEqual(["ref-1", "ref-9"]);
  });

  it("links a genuinely different account as a new row", async () => {
    await ebAccount("u-old", "hash-1");
    await link({ externalAccountId: "u-2", stableAccountId: "hash-2" });
    expect(await db.select().from(bankAccounts)).toHaveLength(2);
  });

  it("does not match across providers, even with the same stable id", async () => {
    await db.insert(bankAccounts).values({ provider: "gocardless", institutionId: "i", requisitionId: "r", externalAccountId: "g1", stableAccountId: "hash-1", displayName: "GC", consentExpiresAt: new Date(Date.now() + 1e9) });
    await link();
    expect(await db.select().from(bankAccounts)).toHaveLength(2);
  });

  it("still matches GoCardless accounts by their own account id, as before", async () => {
    await db.insert(bankAccounts).values({ provider: "gocardless", institutionId: "i", requisitionId: "r1", externalAccountId: "g1", displayName: "GC", consentExpiresAt: new Date(Date.now() - 1000) });
    const renewed = await linkOrRenewBankAccount({ provider: "gocardless", institutionId: "i", requisitionId: "r2", externalAccountId: "g1", displayName: "GC", consentExpiresAt: new Date("2027-03-01T00:00:00Z") });
    expect(renewed.requisitionId).toBe("r2");
    expect(await db.select().from(bankAccounts)).toHaveLength(1);
  });
});

describe("starting a connection", () => {
  it(
    "lists banks sorted, with the longest consent each allows in days",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      state.aspsps = [
        { name: "Bank of Ireland", country: "IE", maximum_consent_validity: 7776000, psu_types: ["personal"] },
        { name: "AIB", country: "IE", maximum_consent_validity: 15552000, psu_types: ["personal"] },
      ];
      expect(await listBankInstitutions("enable_banking", "IE")).toEqual([
        { id: "AIB", name: "AIB", transaction_total_days: 0, max_access_valid_for_days: 180 },
        { id: "Bank of Ireland", name: "Bank of Ireland", transaction_total_days: 0, max_access_valid_for_days: 90 },
      ]);
    })
  );

  it(
    "asks the bank for a consent just under its maximum, sets the cookie, and returns the bank's link",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      state.aspsps = [{ name: "AIB", country: "IE", maximum_consent_validity: 15552000, psu_types: ["personal"] }];
      const before = Date.now();
      const out = await startBankConnection("enable_banking", "IE", { id: "AIB", name: "AIB", transaction_total_days: 0, max_access_valid_for_days: 180 });
      expect(out).toEqual({ link: "https://auth.example/ais/start?sessionid=abc" });

      const auth = state.requests.find((r) => r.path === "/auth")!.body as { access: { valid_until: string }; aspsp: unknown; state: string; redirect_url: string; psu_type: string };
      expect(auth.aspsp).toEqual({ name: "AIB", country: "IE" });
      expect(auth.psu_type).toBe("personal");
      expect(auth.redirect_url).toBe("https://tally.test/settings/enable-banking-callback");
      const asked = new Date(auth.access.valid_until).getTime();
      expect(asked).toBeGreaterThan(before + 180 * 86400_000 - 6 * 60_000);
      expect(asked).toBeLessThan(before + 180 * 86400_000);

      const [name, value, options] = jar.set.mock.calls.at(-1)!;
      expect(name).toBe(EB_PENDING_COOKIE);
      const { user } = await resolveCurrentUser();
      expect(JSON.parse(value)).toMatchObject({ userId: user.id, state: auth.state, institutionId: "AIB", institutionName: "AIB", country: "IE" });
      expect(options).toMatchObject({ httpOnly: true, sameSite: "lax", maxAge: 900 });
    })
  );

  it(
    "takes the consent length from the bank's own entry, not from the browser, so a tampered value cannot overshoot the maximum",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      state.aspsps = [{ name: "Short Bank", country: "IE", maximum_consent_validity: 7776000, psu_types: ["personal"] }];
      const before = Date.now();
      await startBankConnection("enable_banking", "IE", { id: "Short Bank", name: "Short Bank", transaction_total_days: 0, max_access_valid_for_days: 9999 });
      const asked = new Date((state.requests.find((r) => r.path === "/auth")!.body as { access: { valid_until: string } }).access.valid_until).getTime();
      expect(asked).toBeLessThan(before + 90 * 86400_000);
    })
  );

  it(
    "does not trust a bank name the provider no longer lists",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      state.aspsps = [];
      await expect(startBankConnection("enable_banking", "IE", { id: "Ghost", name: "Ghost", transaction_total_days: 0, max_access_valid_for_days: 90 })).rejects.toThrow(/not available any more/);
      expect(state.requests.some((r) => r.path === "/auth")).toBe(false);
    })
  );

  it(
    "lists banks for the country asked for, and keeps that country in the pending connection and on the linked account",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      goodSessionFor("hash-de");
      state.aspsps = [{ name: "Sparkasse", country: "DE", maximum_consent_validity: 15552000, psu_types: ["personal"] }];
      expect((await listBankInstitutions("enable_banking", "DE")).map((i) => i.id)).toEqual(["Sparkasse"]);
      expect(state.requests.at(-1)?.query.get("country")).toBe("DE");

      await startBankConnection("enable_banking", "DE", { id: "Sparkasse", name: "Sparkasse", transaction_total_days: 0, max_access_valid_for_days: 180 });
      expect((state.requests.find((r) => r.path === "/auth")!.body as { aspsp: unknown }).aspsp).toEqual({ name: "Sparkasse", country: "DE" });
      const pendingCookie = jar.set.mock.calls.at(-1)![1];
      expect(JSON.parse(pendingCookie).country).toBe("DE");

      jar.store.set(EB_PENDING_COOKIE, pendingCookie);
      const state1 = JSON.parse(pendingCookie).state;
      await callback(new Request(`http://x/settings/enable-banking-callback?code=good-code&state=${state1}`));
      expect((await getBankAccounts()).map((a) => a.institutionCountry)).toEqual(["DE"]);
    })
  );

  it(
    "renews through the country the account was linked under",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      state.aspsps = [{ name: "Sparkasse", country: "DE", maximum_consent_validity: 15552000, psu_types: ["personal"] }];
      const de = await ebAccount("u-de", "hash-de");
      await db.update(bankAccounts).set({ institutionId: "Sparkasse", institutionCountry: "DE" }).where(eq(bankAccounts.id, de.id));
      await reconnectBankAccount(de.id);
      expect(state.requests.filter((r) => r.path === "/aspsps").at(-1)?.query.get("country")).toBe("DE");

      // No Enable Banking account can lack a country (it is stored from day one),
      // and the old GB default is a country Enable Banking does not cover.
      const old = await ebAccount("u-old", "hash-old");
      expect(old.institutionCountry).toBeNull();
      const before = state.requests.length;
      await expect(reconnectBankAccount(old.id)).rejects.toThrow(/not in the provider's list/);
      expect(state.requests).toHaveLength(before);
    })
  );

  it(
    "refuses a country outside the list before any provider is called",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      // GB is a bad country for Enable Banking: it has no UK banks.
      for (const bad of ["US", "gb", "GB", "", "DE&x=1", "../etc"]) {
        await expect(listBankInstitutions("enable_banking", bad)).rejects.toThrow(/Pick a country/);
        await expect(startBankConnection("enable_banking", bad, { id: "x", name: "x", transaction_total_days: 0, max_access_valid_for_days: 90 })).rejects.toThrow(/Pick a country/);
      }
      expect(state.requests).toHaveLength(0);
    })
  );

  it(
    "GoCardless gets the country too, and keeps it in its pending connection",
    asSignedInUser("test-sub", "t@t", async () => {
      process.env.GOCARDLESS_REDIRECT_URL = "http://localhost:3000/settings/bank-sync-callback";
      gc.listInstitutions.mockResolvedValue([{ id: "SPK", name: "Sparkasse", transaction_total_days: 90, max_access_valid_for_days: 90 }]);
      gc.createAgreement.mockResolvedValue({ id: "ag1", access_valid_for_days: 90 });
      gc.createRequisition.mockResolvedValue({ id: "rq1", link: "https://bank.example/consent" });
      expect((await listBankInstitutions("gocardless", "DE")).map((i) => i.id)).toEqual(["SPK"]);
      expect(gc.listInstitutions).toHaveBeenLastCalledWith("DE");
      await startBankConnection("gocardless", "DE", { id: "SPK", name: "Sparkasse", transaction_total_days: 90, max_access_valid_for_days: 90 });
      expect(JSON.parse(jar.set.mock.calls.at(-1)![1])).toMatchObject({ institutionId: "SPK", institutionCountry: "DE" });
    })
  );

  it(
    "tells the user to set up Enable Banking first, and sends nothing",
    asSignedInUser("test-sub", "t@t", async () => {
      await expect(listBankInstitutions("enable_banking", "IE")).rejects.toThrow(/application id and private key/);
      await expect(startBankConnection("enable_banking", "IE", { id: "x", name: "x", transaction_total_days: 0, max_access_valid_for_days: 90 })).rejects.toThrow(/application id and private key/);
      expect(state.requests).toHaveLength(0);
    })
  );

  it(
    "refuses an unknown provider",
    asSignedInUser("test-sub", "t@t", async () => {
      await expect(listBankInstitutions("mystery", "IE")).rejects.toThrow(/Unknown bank provider/);
      await expect(startBankConnection("mystery", "IE", { id: "x", name: "x", transaction_total_days: 0, max_access_valid_for_days: 90 })).rejects.toThrow(/Unknown bank provider/);
    })
  );

  it(
    "renews an existing Enable Banking account through the same bank, without picking it again",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      const a = await ebAccount();
      await db.update(bankAccounts).set({ institutionCountry: "IE" }).where(eq(bankAccounts.id, a.id));
      state.aspsps = [{ name: "AIB", country: "IE", maximum_consent_validity: 15552000, psu_types: ["personal"] }];
      expect(await reconnectBankAccount(a.id)).toEqual({ link: "https://auth.example/ais/start?sessionid=abc" });
      expect((state.requests.find((r) => r.path === "/auth")!.body as { aspsp: unknown }).aspsp).toEqual({ name: "AIB", country: "IE" });
    })
  );

  it(
    "says so when the bank has left the provider's list",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      const a = await ebAccount();
      state.aspsps = [];
      await expect(reconnectBankAccount(a.id)).rejects.toThrow(/Connect account/);
      expect(state.requests.some((r) => r.path === "/auth")).toBe(false);
    })
  );

  it(
    "saves credentials through the action and rejects a bad key with a readable message",
    asSignedInUser("test-sub", "t@t", async () => {
      expect(await saveEnableBankingCredentialsAction("x", "junk")).toEqual({ ok: false, error: expect.stringMatching(/not a private key/) });
      expect(await saveEnableBankingCredentialsAction(APP_ID, keys.privateKeyPem)).toEqual({ ok: true });
      expect(await hasEnableBankingCredentials()).toBe(true);
    })
  );
});

describe("the callback after the bank", () => {
  const goodSession = () => {
    state.session.accounts = [
      { uid: "u1", identification_hash: "hash-1", account_id: { iban: "GB00TEST1" }, details: "Current" },
      { uid: "u2", identification_hash: "hash-2", name: "A Person" },
    ];
  };
  async function pending(over: Record<string, unknown> = {}) {
    const { user } = await resolveCurrentUser();
    jar.store.set(EB_PENDING_COOKIE, JSON.stringify({ userId: user.id, state: "st-1", institutionId: "AIB", institutionName: "AIB", country: "IE", validUntil: "2027-05-01T00:00:00.000Z", ...over }));
  }
  const hit = (query: string) => callback(new Request(`http://0.0.0.0:3000/settings/enable-banking-callback?${query}`));
  const where = (res: Response) => new URL(res.headers.get("location")!);

  it(
    "imports right away, with no date_from, so the full history the bank offers right after consent is not missed",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      goodSession();
      state.pages.u1 = [[row({ entry_reference: "old-1", booking_date: "2026-06-01" }), row()]];
      state.pages.u2 = [[]];
      await pending();
      await hit("code=good-code&state=st-1");
      expect((await staged()).map((r) => r.importedId).sort()).toEqual(["old-1", "ref-1"]);
      const fetches = state.requests.filter((r) => r.path.endsWith("/transactions"));
      expect(fetches).toHaveLength(2);
      expect(fetches.every((f) => !f.query.has("date_from"))).toBe(true);
      expect((await getBankAccounts()).every((x) => x.lastSyncedAt !== null)).toBe(true);
    })
  );

  it(
    "still connects when that first import fails, and leaves the account to the scheduled sync",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      goodSession();
      state.expired = true;
      await pending();
      const res = await hit("code=good-code&state=st-1");
      expect(where(res).searchParams.get("connected")).toBe("2");
      expect(where(res).searchParams.has("bankSyncError")).toBe(false);
      const rows = await getBankAccounts();
      expect(rows).toHaveLength(2);
      expect(rows.every((x) => x.lastSyncedAt === null)).toBe(true);
    })
  );

  it(
    "links every account the bank shared, ends the consent where the bank says, and goes back to Settings",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      goodSession();
      await pending();
      const res = await hit("code=good-code&state=st-1");
      expect(where(res).origin).toBe("https://tally.test");
      expect(where(res).pathname + where(res).search).toBe("/settings?tab=bank-sync&connected=2");
      const rows = await db.select().from(bankAccounts);
      expect(rows.map((r) => [r.provider, r.institutionId, r.requisitionId, r.externalAccountId, r.stableAccountId, r.displayName]).sort()).toEqual([
        ["enable_banking", "AIB", "sess-1", "u1", "hash-1", "AIB - Current"],
        ["enable_banking", "AIB", "sess-1", "u2", "hash-2", "AIB - A Person"],
      ]);
      expect(rows.every((r) => r.consentExpiresAt.toISOString() === "2027-06-20T10:00:00.000Z")).toBe(true);
      expect(jar.delete).toHaveBeenCalledWith(EB_PENDING_COOKIE);
    })
  );

  it(
    "tells two accounts with the same label apart",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      state.session.accounts = [
        { uid: "u1", identification_hash: "h1", name: "A Person" },
        { uid: "u2", identification_hash: "h2", name: "A Person" },
      ];
      await pending();
      await hit("code=good-code&state=st-1");
      expect((await db.select().from(bankAccounts)).map((r) => r.displayName).sort()).toEqual(["AIB - A Person (1)", "AIB - A Person (2)"]);
    })
  );

  it(
    "a renewal comes back with new account ids and still ends up with the same rows",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      goodSession();
      await pending();
      await hit("code=good-code&state=st-1");
      state.session = { session_id: "sess-2", valid_until: "2027-12-01T00:00:00+00:00", accounts: [
        { uid: "u1-NEW", identification_hash: "hash-1", account_id: { iban: "GB00TEST1" }, details: "Current" },
        { uid: "u2-NEW", identification_hash: "hash-2", name: "A Person" },
      ] };
      await pending();
      await hit("code=good-code&state=st-1");
      const rows = await db.select().from(bankAccounts);
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => [r.externalAccountId, r.requisitionId]).sort()).toEqual([["u1-NEW", "sess-2"], ["u2-NEW", "sess-2"]]);
    })
  );

  const refused = (name: string, query: string, code: string, setup?: () => Promise<void> | void, cookie = true) =>
    it(
      name,
      asSignedInUser("test-sub", "t@t", async () => {
        await savedCreds();
        goodSession();
        if (cookie) await pending();
        await setup?.();
        const res = await hit(query);
        expect(where(res).searchParams.get("bankSyncError")).toBe(code);
        expect(where(res).searchParams.has("connected")).toBe(false);
        expect(await db.select().from(bankAccounts)).toHaveLength(0);
      })
    );

  refused("refuses a redirect whose state is not the one this browser started", "code=good-code&state=someone-elses", "missing_state");
  refused("refuses a redirect with no state", "code=good-code", "missing_state");
  refused("refuses a redirect with no code", "state=st-1", "missing_state");
  refused("reports a refusal at the bank", "error=access_denied&state=st-1", "denied");
  refused("does nothing when the pending cookie has expired", "code=good-code&state=st-1", "missing_state", undefined, false);
  refused("does nothing when the cookie is corrupt", "code=good-code&state=st-1", "missing_state", () => void jar.store.set(EB_PENDING_COOKIE, "{not json"));
  refused("never applies a connection another user started", "code=good-code&state=st-1", "missing_state", () => pending({ userId: 99999 }));
  refused("reports a bank that shared no accounts", "code=good-code&state=st-1", "no_accounts", () => void (state.session.accounts = []));

  it(
    "reports a code the API rejects with a fixed code, and puts none of the API's text in the URL",
    asSignedInUser("test-sub", "t@t", async () => {
      await savedCreds();
      goodSession();
      await pending();
      const res = await hit("code=wrong-code&state=st-1");
      expect(where(res).searchParams.get("bankSyncError")).toBe("link_failed");
      expect(res.headers.get("location")).not.toMatch(/INVALID_AUTH_CODE|Invalid code/);
      expect(await db.select().from(bankAccounts)).toHaveLength(0);
    })
  );

  it(
    "reports missing credentials without calling the bank",
    asSignedInUser("test-sub", "t@t", async () => {
      await pending();
      const res = await hit("code=good-code&state=st-1");
      expect(where(res).searchParams.get("bankSyncError")).toBe("link_failed");
      expect(state.requests).toHaveLength(0);
    })
  );
});
