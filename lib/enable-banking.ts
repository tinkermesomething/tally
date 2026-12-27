// Thin client for the Enable Banking API (https://enablebanking.com/docs/api/reference/).
// Every field and rule below comes from their published reference and FAQ.
//
// Unlike GoCardless, one app is tied to ONE person: the free personal mode only
// reaches accounts that app's owner linked, so credentials are per user and
// every function here takes them as an argument. Nothing in this file touches
// the database.

import { createPrivateKey, createSign, createHash } from "node:crypto";
import { gcAmountToPence } from "./gocardless";

const DEFAULT_BASE_URL = "https://api.enablebanking.com";
/** Overridable so tests (and Enable Banking's own sandbox, if they ever give a
 * different host) can point the client elsewhere. Read per call, not at load. */
const baseUrl = () => process.env.ENABLE_BANKING_API_URL || DEFAULT_BASE_URL;

export type EbCredentials = { applicationId: string; privateKeyPem: string };

/** An API error. `code` is Enable Banking's own text code (EXPIRED_SESSION,
 * ASPSP_RATE_LIMIT_EXCEEDED, ...) so callers can tell a lapsed consent from
 * a bank that is merely busy. */
export class EbError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null
  ) {
    super(message);
    this.name = "EbError";
  }
}

// ---- Authentication ----

/** Throws a readable error if `pem` is not an RSA private key. Run when the
 * user saves credentials, so a bad paste fails there and not at the first sync. */
export function assertUsablePrivateKey(pem: string): void {
  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error("That is not a private key. Paste the whole file, including the BEGIN and END lines.");
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("Enable Banking needs an RSA private key.");
  }
}

const base64url = (input: Buffer | string) => Buffer.from(input).toString("base64url");

/** The signed token every request carries. RS256 is the only algorithm Enable
 * Banking accepts, `kid` is the application id, and a token may live at most
 * 24 hours. */
export function signJwt(creds: EbCredentials, nowSeconds = Math.floor(Date.now() / 1000), ttlSeconds = 3600): string {
  const header = base64url(JSON.stringify({ typ: "JWT", alg: "RS256", kid: creds.applicationId }));
  const body = base64url(
    JSON.stringify({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat: nowSeconds, exp: nowSeconds + ttlSeconds })
  );
  const signature = createSign("RSA-SHA256").update(`${header}.${body}`).sign(createPrivateKey(creds.privateKeyPem));
  return `${header}.${body}.${base64url(signature)}`;
}

// Signing is cheap but not free, and a sync makes several calls. Keyed by the
// application id AND a hash of the key, so replacing the key never reuses a
// token signed by the old one.
const jwtCache = new Map<string, { token: string; expiresAt: number }>();

function bearerFor(creds: EbCredentials): string {
  const cacheKey = `${creds.applicationId}:${createHash("sha256").update(creds.privateKeyPem).digest("hex")}`;
  const cached = jwtCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  const token = signJwt(creds);
  // 50 minutes of a 60-minute token: never send one that expires mid-request.
  jwtCache.set(cacheKey, { token, expiresAt: Date.now() + 50 * 60 * 1000 });
  return token;
}

// ---- HTTP ----

/** The connection sits idle for hours between syncs, goes stale, and the next
 * request dies with a bare "fetch failed". One retry opens a fresh one.
 * Same fix, same reason, as lib/gocardless.ts. */
async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (err instanceof TypeError && err.message === "fetch failed") return await fetch(url, init);
    throw err;
  }
}

async function ebFetch(creds: EbCredentials, path: string, init?: RequestInit) {
  const res = await fetchWithRetry(`${baseUrl()}${path}`, {
    ...init,
    headers: {
      ...init?.headers,
      Authorization: `Bearer ${bearerFor(creds)}`,
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!res.ok) {
    let code: string | null = null;
    let message = "";
    try {
      const body = await res.json();
      code = typeof body?.error === "string" ? body.error : null;
      message = typeof body?.message === "string" ? body.message : "";
    } catch {
      // A non-JSON error body (a proxy page, say) still deserves the status.
    }
    throw new EbError(`Enable Banking API error on ${path.split("?")[0]}: ${res.status}${code ? ` ${code}` : ""}${message ? ` - ${message}` : ""}`, res.status, code);
  }
  return res.json();
}

// ---- Consent hand-off ----

/** Correlation state for a consent in flight. It travels in an httpOnly cookie,
 * as for GoCardless, and the bank's redirect carries `state` back as a check
 * that this browser started the connection. */
export const EB_PENDING_COOKIE = "eb_pending_connection";

export type EbPendingConnection = {
  /** Whoever started this. The callback refuses to apply it under another user. */
  userId: number;
  /** Random per attempt. The redirect must return the same value. */
  state: string;
  institutionId: string;
  institutionName: string;
  /** The country the bank was listed under. */
  country: string;
  /** What we asked for. Used if the session response omits its own end date. */
  validUntil: string;
};

/** Where the bank sends the user back to. The user registers this exact URL in
 * their Enable Banking application. */
export function enableBankingRedirectUrl(): string {
  const explicit = process.env.ENABLE_BANKING_REDIRECT_URL;
  if (explicit) return explicit;
  const goCardless = process.env.GOCARDLESS_REDIRECT_URL;
  if (goCardless) return new URL("/settings/enable-banking-callback", new URL(goCardless).origin).toString();
  throw new Error("ENABLE_BANKING_REDIRECT_URL is not configured.");
}

/** Asks for slightly less than the bank's maximum: a request for exactly the
 * maximum can overshoot it by the time it arrives, and that is a hard error. */
export function consentValidUntil(maximumConsentValiditySeconds: number, now = Date.now()): Date {
  const seconds = maximumConsentValiditySeconds > 0 ? maximumConsentValiditySeconds : 90 * 24 * 60 * 60;
  return new Date(now + (seconds - 5 * 60) * 1000);
}

// ---- Banks ----

export type EbAspsp = {
  name: string;
  country: string;
  /** How long a consent may last at this bank. Never ask for more. */
  maximumConsentValiditySeconds: number;
};

export async function listAspsps(creds: EbCredentials, country: string): Promise<EbAspsp[]> {
  const data = await ebFetch(creds, `/aspsps?country=${encodeURIComponent(country)}`);
  const list: unknown[] = Array.isArray(data?.aspsps) ? data.aspsps : [];
  return list.flatMap((raw) => {
    const a = raw as { name?: unknown; country?: unknown; maximum_consent_validity?: unknown; psu_types?: unknown };
    if (typeof a.name !== "string" || typeof a.country !== "string") return [];
    // This app is for personal budgets, and the free mode forbids business use.
    if (Array.isArray(a.psu_types) && !a.psu_types.includes("personal")) return [];
    return [
      {
        name: a.name,
        country: a.country,
        maximumConsentValiditySeconds: typeof a.maximum_consent_validity === "number" ? a.maximum_consent_validity : 0,
      },
    ];
  });
}

// ---- Consent ----

export async function startAuthorization(
  creds: EbCredentials,
  input: { aspspName: string; country: string; validUntil: Date; state: string; redirectUrl: string }
): Promise<{ url: string; authorizationId: string }> {
  const data = await ebFetch(creds, "/auth", {
    method: "POST",
    body: JSON.stringify({
      access: { valid_until: input.validUntil.toISOString() },
      aspsp: { name: input.aspspName, country: input.country },
      state: input.state,
      redirect_url: input.redirectUrl,
      psu_type: "personal",
    }),
  });
  if (typeof data?.url !== "string") throw new Error("Enable Banking did not return a bank link.");
  return { url: data.url, authorizationId: String(data.authorization_id ?? "") };
}

export type EbSessionAccount = {
  /** Valid for this session only. Fetches use this one. */
  uid: string;
  /** Stable across sessions. Matches a renewed account to the one already linked. */
  identificationHash: string;
  iban: string | null;
  name: string | null;
  details: string | null;
};

export type EbSession = {
  sessionId: string;
  validUntil: Date | null;
  accounts: EbSessionAccount[];
};

/** Trades the one-time `code` from the redirect for a session. Their docs say
 * some of this response is shown only once, so the caller must save it now. */
export async function createSession(creds: EbCredentials, code: string): Promise<EbSession> {
  const data = await ebFetch(creds, "/sessions", { method: "POST", body: JSON.stringify({ code }) });
  const accounts: unknown[] = Array.isArray(data?.accounts) ? data.accounts : [];
  const validUntil = data?.access?.valid_until ? new Date(data.access.valid_until) : null;
  return {
    sessionId: String(data?.session_id ?? ""),
    validUntil: validUntil && !Number.isNaN(validUntil.getTime()) ? validUntil : null,
    accounts: accounts.flatMap((raw) => {
      const a = raw as {
        uid?: unknown;
        identification_hash?: unknown;
        account_id?: { iban?: unknown };
        name?: unknown;
        details?: unknown;
      };
      // No uid means the bank says balances and transactions can't be read
      // (a closed or blocked account). There is nothing to link.
      if (typeof a.uid !== "string" || typeof a.identification_hash !== "string") return [];
      return [
        {
          uid: a.uid,
          identificationHash: a.identification_hash,
          iban: typeof a.account_id?.iban === "string" ? a.account_id.iban : null,
          name: typeof a.name === "string" && a.name.trim() ? a.name.trim() : null,
          details: typeof a.details === "string" && a.details.trim() ? a.details.trim() : null,
        },
      ];
    }),
  };
}

// ---- Transactions ----

export type EbTransaction = {
  entry_reference?: string | null;
  transaction_amount: { amount: string; currency: string };
  creditor?: { name?: string | null } | null;
  debtor?: { name?: string | null } | null;
  credit_debit_indicator: "CRDT" | "DBIT";
  status: string;
  booking_date?: string | null;
  value_date?: string | null;
  transaction_date?: string | null;
  remittance_information?: string[] | null;
};

// A bank that keeps returning a continuation key would loop forever. Real
// accounts finish in a few pages.
const MAX_PAGES = 50;

/** Everything from `dateFrom` on, across all pages. Sends no PSU headers on
 * purpose: that marks the call as a background fetch, which is what a
 * scheduled sync is. */
export async function getAccountTransactions(creds: EbCredentials, uid: string, dateFrom?: string): Promise<EbTransaction[]> {
  const out: EbTransaction[] = [];
  let continuationKey: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams();
    if (dateFrom) params.set("date_from", dateFrom);
    if (continuationKey) params.set("continuation_key", continuationKey);
    const query = params.toString();
    const data = await ebFetch(creds, `/accounts/${encodeURIComponent(uid)}/transactions${query ? `?${query}` : ""}`);
    if (Array.isArray(data?.transactions)) out.push(...data.transactions);
    const next = typeof data?.continuation_key === "string" && data.continuation_key ? data.continuation_key : undefined;
    if (!next || next === continuationKey) return out;
    continuationKey = next;
  }
  throw new Error(`Enable Banking returned more than ${MAX_PAGES} pages of transactions. Stopping.`);
}

export type EbBalance = { balance_amount: { amount: string; currency: string }; balance_type: string };

export async function getAccountBalances(creds: EbCredentials, uid: string): Promise<EbBalance[]> {
  const data = await ebFetch(creds, `/accounts/${encodeURIComponent(uid)}/balances`);
  return Array.isArray(data?.balances) ? data.balances : [];
}

// ---- Turning their shapes into Tally's ----

/** Enable Banking amounts are positive; the direction is a separate field.
 * Tally stages money out as negative. */
export function ebSignedPence(t: Pick<EbTransaction, "transaction_amount" | "credit_debit_indicator">): number {
  const pence = Math.abs(gcAmountToPence(t.transaction_amount.amount));
  return t.credit_debit_indicator === "DBIT" ? -pence : pence;
}

/** The other side of the payment: who got the money, or who sent it. */
export function ebPayee(t: EbTransaction): string {
  const party = t.credit_debit_indicator === "DBIT" ? t.creditor : t.debtor;
  const remittance = (t.remittance_information ?? []).join(" ").trim();
  return party?.name?.trim() || remittance || "Unknown payee";
}

export const ebDate = (t: EbTransaction): string | null => t.booking_date || t.value_date || t.transaction_date || null;

/** One balance to show as "the" balance. Prefers what you could spend now
 * (interim available), then the bank's own expected balance, then the
 * closing ones. Same intent as pickBalance for GoCardless. */
const BALANCE_PREFERENCE = ["ITAV", "XPCD", "CLAV", "CLBD"];

export function pickEbBalance(balances: EbBalance[]): EbBalance | null {
  if (balances.length === 0) return null;
  for (const type of BALANCE_PREFERENCE) {
    const found = balances.find((b) => b.balance_type === type);
    if (found) return found;
  }
  return balances[0];
}

/** Splits a fetch into settled rows (staged for review) and pending rows
 * (preview only). Booked rows get a stable id for the dedup index.
 *
 * `entry_reference` is that id. Their FAQ says some banks omit it and some
 * repeat it, so a missing or repeated one is replaced by an id built from the
 * row itself, numbered when identical rows occur twice. A pending row never
 * needs an id: it is never staged. */
export function splitEbTransactions(transactions: EbTransaction[]): {
  booked: { importedId: string; amountPence: number; bookingDate: string; payeeRaw: string }[];
  pending: { amountPence: number; date: string | null; payeeRaw: string }[];
} {
  const booked: ReturnType<typeof splitEbTransactions>["booked"] = [];
  const pending: ReturnType<typeof splitEbTransactions>["pending"] = [];
  const seen = new Map<string, number>();

  for (const t of transactions) {
    if (t.status === "PDNG") {
      pending.push({ amountPence: ebSignedPence(t), date: ebDate(t), payeeRaw: ebPayee(t) });
      continue;
    }
    if (t.status !== "BOOK") {
      // Cancelled, rejected or scheduled money has not moved. Not an error.
      continue;
    }
    const date = ebDate(t);
    if (!date) {
      console.warn("[bank-sync] skipped a booked Enable Banking transaction with no date:", t.entry_reference ?? "(no reference)");
      continue;
    }
    const amountPence = ebSignedPence(t);
    const payeeRaw = ebPayee(t);
    const ref = t.entry_reference?.trim();
    const base =
      ref ||
      `eb-syn:${createHash("sha256")
        .update([date, amountPence, payeeRaw, (t.remittance_information ?? []).join("|")].join("\u0000"))
        .digest("hex")
        .slice(0, 24)}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    booked.push({ importedId: n === 1 ? base : `${base}~${n}`, amountPence, bookingDate: date, payeeRaw });
  }
  return { booked, pending };
}
