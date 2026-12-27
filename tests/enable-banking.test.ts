import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import {
  EbError,
  assertUsablePrivateKey,
  consentValidUntil,
  createSession,
  enableBankingRedirectUrl,
  getAccountBalances,
  getAccountTransactions,
  listAspsps,
  pickEbBalance,
  signJwt,
  splitEbTransactions,
  startAuthorization,
  type EbCredentials,
  type EbTransaction,
} from "@/lib/enable-banking";
import { generateAppKey, newFakeState, startFakeEnableBanking, type FakeState } from "./helpers/fake-enable-banking";

const APP_ID = "app-1234";
const keys = generateAppKey();
const creds: EbCredentials = { applicationId: APP_ID, privateKeyPem: keys.privateKeyPem };

describe("signJwt", () => {
  it("signs RS256 with the application id as kid, the fixed issuer and audience, and a verifiable signature", () => {
    const [h, b, sig] = signJwt(creds, 1_000_000, 3600).split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ typ: "JWT", alg: "RS256", kid: APP_ID });
    expect(JSON.parse(Buffer.from(b, "base64url").toString())).toEqual({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat: 1_000_000, exp: 1_003_600 });
    const ok = createVerify("RSA-SHA256").update(`${h}.${b}`).verify(createPublicKey(keys.publicKeyPem), Buffer.from(sig, "base64url"));
    expect(ok).toBe(true);
  });

  it("uses base64url, never padding or + and /", () => {
    expect(signJwt(creds)).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });
});

describe("assertUsablePrivateKey", () => {
  it("accepts an RSA key in PKCS8 and in PKCS1 form", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    expect(() => assertUsablePrivateKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString())).not.toThrow();
    expect(() => assertUsablePrivateKey(privateKey.export({ type: "pkcs1", format: "pem" }).toString())).not.toThrow();
  });

  it("rejects text that is not a key, an empty paste, and a certificate", () => {
    expect(() => assertUsablePrivateKey("hello")).toThrow(/not a private key/);
    expect(() => assertUsablePrivateKey("")).toThrow(/not a private key/);
    expect(() => assertUsablePrivateKey(keys.publicKeyPem)).toThrow(/not a private key/);
  });

  it("rejects a key that is not RSA", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    expect(() => assertUsablePrivateKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString())).toThrow(/RSA/);
  });
});

describe("consentValidUntil", () => {
  it("asks for 5 minutes less than the bank's maximum", () => {
    expect(consentValidUntil(180 * 86400, 0).getTime()).toBe((180 * 86400 - 300) * 1000);
  });
  it("falls back to 90 days when the bank gives no maximum", () => {
    expect(consentValidUntil(0, 0).getTime()).toBe((90 * 86400 - 300) * 1000);
  });
});

describe("enableBankingRedirectUrl", () => {
  const saved = { eb: process.env.ENABLE_BANKING_REDIRECT_URL, gc: process.env.GOCARDLESS_REDIRECT_URL };
  afterAll(() => {
    if (saved.eb === undefined) delete process.env.ENABLE_BANKING_REDIRECT_URL;
    else process.env.ENABLE_BANKING_REDIRECT_URL = saved.eb;
    if (saved.gc === undefined) delete process.env.GOCARDLESS_REDIRECT_URL;
    else process.env.GOCARDLESS_REDIRECT_URL = saved.gc;
  });

  it("prefers its own setting", () => {
    process.env.ENABLE_BANKING_REDIRECT_URL = "https://a.example/settings/enable-banking-callback";
    process.env.GOCARDLESS_REDIRECT_URL = "https://b.example/settings/bank-sync-callback";
    expect(enableBankingRedirectUrl()).toBe("https://a.example/settings/enable-banking-callback");
  });
  it("otherwise reuses the origin of the GoCardless one, so existing installs need no new setting", () => {
    delete process.env.ENABLE_BANKING_REDIRECT_URL;
    process.env.GOCARDLESS_REDIRECT_URL = "https://b.example/settings/bank-sync-callback";
    expect(enableBankingRedirectUrl()).toBe("https://b.example/settings/enable-banking-callback");
  });
  it("fails loud when neither is set", () => {
    delete process.env.ENABLE_BANKING_REDIRECT_URL;
    delete process.env.GOCARDLESS_REDIRECT_URL;
    expect(() => enableBankingRedirectUrl()).toThrow(/ENABLE_BANKING_REDIRECT_URL/);
  });
});

describe("against a fake Enable Banking", () => {
  let state: FakeState;
  let server: Awaited<ReturnType<typeof startFakeEnableBanking>>;
  const prevUrl = process.env.ENABLE_BANKING_API_URL;

  beforeAll(async () => {
    state = newFakeState();
    server = await startFakeEnableBanking(state, APP_ID, keys.publicKeyPem);
    process.env.ENABLE_BANKING_API_URL = server.url;
  });
  afterAll(async () => {
    await server.close();
    if (prevUrl === undefined) delete process.env.ENABLE_BANKING_API_URL;
    else process.env.ENABLE_BANKING_API_URL = prevUrl;
  });
  beforeEach(() => {
    Object.assign(state, newFakeState());
  });

  it("is rejected with a different key, so the fake really checks signatures", async () => {
    const other = generateAppKey();
    await expect(listAspsps({ applicationId: APP_ID, privateKeyPem: other.privateKeyPem }, "GB")).rejects.toMatchObject({ status: 401 });
  });

  it("lists banks and drops ones that do not serve personal accounts", async () => {
    state.aspsps = [
      { name: "NatWest", country: "GB", maximum_consent_validity: 15552000, psu_types: ["personal", "business"] },
      { name: "Business Only Bank", country: "GB", maximum_consent_validity: 100, psu_types: ["business"] },
      { name: "Monzo", country: "GB", maximum_consent_validity: 7776000, psu_types: ["personal"] },
      { country: "GB" },
    ];
    expect(await listAspsps(creds, "GB")).toEqual([
      { name: "NatWest", country: "GB", maximumConsentValiditySeconds: 15552000 },
      { name: "Monzo", country: "GB", maximumConsentValiditySeconds: 7776000 },
    ]);
    expect(state.requests.at(-1)?.query.get("country")).toBe("GB");
  });

  it("starts an authorisation for a personal user, with the state and redirect it was given", async () => {
    const validUntil = new Date("2027-05-01T00:00:00Z");
    const out = await startAuthorization(creds, { aspspName: "NatWest", country: "GB", validUntil, state: "s-1", redirectUrl: "https://t.example/cb" });
    expect(out).toEqual({ url: "https://auth.example/ais/start?sessionid=abc", authorizationId: "auth-1" });
    expect(state.requests.at(-1)?.body).toEqual({
      access: { valid_until: "2027-05-01T00:00:00.000Z" },
      aspsp: { name: "NatWest", country: "GB" },
      state: "s-1",
      redirect_url: "https://t.example/cb",
      psu_type: "personal",
    });
  });

  it("turns a code into a session, keeping the stable hash and skipping an account with no uid", async () => {
    state.session.accounts = [
      { uid: "u1", identification_hash: "hash-1", account_id: { iban: "GB00TEST1" }, name: "A Person", details: "Current" },
      { uid: "u2", identification_hash: "hash-2" },
      { identification_hash: "hash-closed" } as never,
    ];
    const s = await createSession(creds, "good-code");
    expect(s.sessionId).toBe("sess-1");
    expect(s.validUntil?.toISOString()).toBe("2027-06-20T10:00:00.000Z");
    expect(s.accounts).toEqual([
      { uid: "u1", identificationHash: "hash-1", iban: "GB00TEST1", name: "A Person", details: "Current" },
      { uid: "u2", identificationHash: "hash-2", iban: null, name: null, details: null },
    ]);
  });

  it("reports a bad code as an EbError that carries the API's own code", async () => {
    const err = await createSession(creds, "wrong").catch((e) => e);
    expect(err).toBeInstanceOf(EbError);
    expect(err).toMatchObject({ status: 422, code: "INVALID_AUTH_CODE" });
  });

  it("reads every page of transactions and sends date_from on each", async () => {
    state.pages.u1 = [[{ n: 1 }], [{ n: 2 }], [{ n: 3 }]];
    const rows = await getAccountTransactions(creds, "u1", "2026-12-01");
    expect(rows).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    const calls = state.requests.filter((r) => r.path === "/accounts/u1/transactions");
    expect(calls.map((c) => c.query.get("continuation_key"))).toEqual([null, "1", "2"]);
    expect(calls.every((c) => c.query.get("date_from") === "2026-12-01")).toBe(true);
  });

  it("sends no date_from for a first, full sync", async () => {
    state.pages.u1 = [[]];
    await getAccountTransactions(creds, "u1");
    expect(state.requests.at(-1)?.query.has("date_from")).toBe(false);
  });

  it("sends no PSU headers, which is what marks a fetch as a background one", async () => {
    state.pages.u1 = [[]];
    state.balances.u1 = [];
    await getAccountTransactions(creds, "u1");
    await getAccountBalances(creds, "u1");
    expect(state.requests).toHaveLength(2);
    for (const r of state.requests) expect(Object.keys(r.headers).filter((h) => h.startsWith("psu-"))).toEqual([]);
  });

  it("stops, loudly, on a bank that never stops returning a continuation key", async () => {
    state.pages.u1 = [[{ n: 1 }]];
    state.stuckKey = "same";
    // Same key twice in a row ends the walk with what it has instead of looping.
    expect(await getAccountTransactions(creds, "u1")).toEqual([{ n: 1 }, { n: 1 }]);
  });

  it("reports a lapsed consent as EXPIRED_SESSION, so the UI can ask for a renewal", async () => {
    state.pages.u1 = [[]];
    state.expired = true;
    await expect(getAccountTransactions(creds, "u1")).rejects.toMatchObject({ status: 401, code: "EXPIRED_SESSION" });
  });

  it("reads balances", async () => {
    state.balances.u1 = [{ name: "Booked", balance_amount: { currency: "GBP", amount: "12.34" }, balance_type: "CLBD" }];
    expect(await getAccountBalances(creds, "u1")).toHaveLength(1);
    state.balances.u1 = [];
    expect(await getAccountBalances(creds, "u1")).toEqual([]);
  });
});

const tx = (over: Partial<EbTransaction>): EbTransaction => ({
  entry_reference: "ref-1",
  transaction_amount: { amount: "9.95", currency: "GBP" },
  credit_debit_indicator: "DBIT",
  status: "BOOK",
  booking_date: "2026-12-20",
  creditor: { name: "S2S Ltd" },
  ...over,
});

describe("splitEbTransactions", () => {
  it("makes money out negative and money in positive, in pence", () => {
    const { booked } = splitEbTransactions([
      tx({}),
      tx({ entry_reference: "ref-2", credit_debit_indicator: "CRDT", transaction_amount: { amount: "1500.00", currency: "GBP" }, debtor: { name: "ACME PAYROLL" }, creditor: null }),
    ]);
    expect(booked.map((b) => [b.amountPence, b.payeeRaw])).toEqual([
      [-995, "S2S Ltd"],
      [150000, "ACME PAYROLL"],
    ]);
  });

  it("names a payment by the OTHER side: the creditor when money leaves, the debtor when it arrives", () => {
    const both = { creditor: { name: "SHOP" }, debtor: { name: "ME" } };
    expect(splitEbTransactions([tx({ ...both, credit_debit_indicator: "DBIT" })]).booked[0].payeeRaw).toBe("SHOP");
    expect(splitEbTransactions([tx({ ...both, credit_debit_indicator: "CRDT" })]).booked[0].payeeRaw).toBe("ME");
  });

  it("falls back to the reference text, then to Unknown payee", () => {
    expect(splitEbTransactions([tx({ creditor: null, remittance_information: ["CARD 1234", "COFFEE"] })]).booked[0].payeeRaw).toBe("CARD 1234 COFFEE");
    expect(splitEbTransactions([tx({ creditor: { name: "  " }, remittance_information: [] })]).booked[0].payeeRaw).toBe("Unknown payee");
  });

  it("puts booked rows in the staging list and pending ones in the preview only", () => {
    const out = splitEbTransactions([tx({}), tx({ entry_reference: null, status: "PDNG", booking_date: null, value_date: "2026-12-21", creditor: { name: "PENDING CAFE" } })]);
    expect(out.booked).toHaveLength(1);
    expect(out.pending).toEqual([{ amountPence: -995, date: "2026-12-21", payeeRaw: "PENDING CAFE" }]);
  });

  it("ignores cancelled, rejected and scheduled rows: that money never moved", () => {
    const out = splitEbTransactions(["CNCL", "RJCT", "SCHD", "OTHR"].map((status, i) => tx({ status, entry_reference: `r${i}` })));
    expect(out).toEqual({ booked: [], pending: [] });
  });

  it("dates a booked row by booking date, then value date, then transaction date, and skips one with none", () => {
    expect(splitEbTransactions([tx({ booking_date: null, value_date: "2026-12-19" })]).booked[0].bookingDate).toBe("2026-12-19");
    expect(splitEbTransactions([tx({ booking_date: null, value_date: null, transaction_date: "2026-12-18" })]).booked[0].bookingDate).toBe("2026-12-18");
    expect(splitEbTransactions([tx({ booking_date: null, value_date: null, transaction_date: null })]).booked).toEqual([]);
  });

  it("uses entry_reference as the dedup id", () => {
    expect(splitEbTransactions([tx({ entry_reference: "5561990681" })]).booked[0].importedId).toBe("5561990681");
  });

  it("builds the same id for the same row on every fetch when the bank gives no reference", () => {
    const a = splitEbTransactions([tx({ entry_reference: null })]).booked[0].importedId;
    const b = splitEbTransactions([tx({ entry_reference: undefined })]).booked[0].importedId;
    expect(a).toMatch(/^eb-syn:[0-9a-f]{24}$/);
    expect(a).toBe(b);
  });

  it("gives different ids to different rows that have no reference", () => {
    const [x, y] = splitEbTransactions([tx({ entry_reference: null }), tx({ entry_reference: null, booking_date: "2026-12-21" })]).booked;
    expect(x.importedId).not.toBe(y.importedId);
  });

  it("numbers a repeated reference so the second row is not silently dropped as a duplicate", () => {
    const ids = splitEbTransactions([tx({ entry_reference: "dup" }), tx({ entry_reference: "dup", transaction_amount: { amount: "1.00", currency: "GBP" } }), tx({ entry_reference: "dup" })]).booked.map((b) => b.importedId);
    expect(ids).toEqual(["dup", "dup~2", "dup~3"]);
    expect(new Set(ids).size).toBe(3);
  });

  it("keeps two identical rows with no reference apart (two coffees, same day)", () => {
    const ids = splitEbTransactions([tx({ entry_reference: null }), tx({ entry_reference: null })]).booked.map((b) => b.importedId);
    expect(new Set(ids).size).toBe(2);
  });

  it("reads amounts exactly, with no float rounding", () => {
    const { booked } = splitEbTransactions([tx({ transaction_amount: { amount: "0.29", currency: "GBP" } }), tx({ entry_reference: "x", transaction_amount: { amount: "1234567.89", currency: "GBP" } })]);
    expect(booked.map((b) => b.amountPence)).toEqual([-29, -123456789]);
  });
});

describe("pickEbBalance", () => {
  const bal = (balance_type: string, amount: string) => ({ balance_type, balance_amount: { amount, currency: "GBP" } });
  it("prefers interim available, then expected, then closing available, then closing booked", () => {
    expect(pickEbBalance([bal("CLBD", "1"), bal("CLAV", "2"), bal("XPCD", "3"), bal("ITAV", "4")])?.balance_amount.amount).toBe("4");
    expect(pickEbBalance([bal("CLBD", "1"), bal("CLAV", "2"), bal("XPCD", "3")])?.balance_amount.amount).toBe("3");
    expect(pickEbBalance([bal("CLBD", "1"), bal("CLAV", "2")])?.balance_amount.amount).toBe("2");
    expect(pickEbBalance([bal("CLBD", "1")])?.balance_amount.amount).toBe("1");
  });
  it("takes the first when none is a known type, and null when empty", () => {
    expect(pickEbBalance([bal("OTHR", "9")])?.balance_amount.amount).toBe("9");
    expect(pickEbBalance([])).toBeNull();
  });
});
