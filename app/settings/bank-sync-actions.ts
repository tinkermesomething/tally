"use server";

import { requireSession } from "@/lib/session";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import {
  CSV_PROVIDER,
  getBankAccounts,
  archiveBankAccount,
  deactivateCategoryRule,
  syncBankAccount,
  setBankAccountAlias,
} from "@/lib/db/bank-sync";
import { toResult, type ActionResult } from "@/lib/action-result";
import {
  listInstitutions,
  createAgreement,
  createRequisition,
  PENDING_CONNECTION_COOKIE,
  type PendingConnection,
} from "@/lib/gocardless";
import {
  listAspsps,
  startAuthorization,
  consentValidUntil,
  enableBankingRedirectUrl,
  EB_PENDING_COOKIE,
  type EbPendingConnection,
} from "@/lib/enable-banking";
import { ENABLE_BANKING_PROVIDER, GOCARDLESS_PROVIDER } from "@/lib/bank-provider-names";
import { DEFAULT_BANK_COUNTRY, bankCountriesFor, isBankCountryFor } from "@/lib/bank-countries";
import { setGocardlessCredentials, clearGocardlessCredentials } from "@/lib/db/gocardless-credentials";
import {
  getEnableBankingCredentials,
  setEnableBankingCredentials,
  clearEnableBankingCredentials,
} from "@/lib/db/enable-banking-credentials";

/** One bank, whichever provider lists it. For Enable Banking `id` is the bank's
 * name (that is how their API names a bank) and the transaction days are not
 * used. */
type Institution = { id: string; name: string; transaction_total_days: number; max_access_valid_for_days: number };

async function requireEnableBankingCredentials() {
  const creds = await getEnableBankingCredentials();
  if (!creds) throw new Error("Add your Enable Banking application id and private key first.");
  return creds;
}

/** Both providers list banks per country. A country the client sends is checked
 * here against what THAT provider covers, so nothing else reaches its URL. */
function checkedCountry(provider: string, country: unknown): string {
  if (bankCountriesFor(provider).length === 0) throw new Error(`Unknown bank provider "${provider}".`);
  if (!isBankCountryFor(provider, country)) throw new Error("Pick a country from the list.");
  return country;
}

async function institutionsFor(provider: string, country: string): Promise<Institution[]> {
  if (provider === GOCARDLESS_PROVIDER) {
    return (await listInstitutions(country)).map((i) => ({
      id: i.id,
      name: i.name,
      transaction_total_days: i.transaction_total_days,
      max_access_valid_for_days: i.max_access_valid_for_days,
    }));
  }
  if (provider === ENABLE_BANKING_PROVIDER) {
    return (await listAspsps(await requireEnableBankingCredentials(), country)).map((a) => ({
      id: a.name,
      name: a.name,
      transaction_total_days: 0,
      max_access_valid_for_days: Math.floor(a.maximumConsentValiditySeconds / 86400),
    }));
  }
  throw new Error(`Unknown bank provider "${provider}".`);
}

export async function syncBankAccountNow(id: number): Promise<{ staged: number }> {
  return requireSession(async () => {
    const result = await syncBankAccount(id);
    revalidatePath("/settings");
    revalidatePath("/review");
    return result;
  });
}

/** Gives an account your own name (empty clears it back to the bank's label). */
export async function renameBankAccount(id: number, alias: string): Promise<ActionResult> {
  return requireSession(() =>
    toResult(async () => {
      await setBankAccountAlias(id, alias);
      revalidatePath("/settings");
      revalidatePath("/review");
    })
  );
}

export async function archiveLinkedBankAccount(id: number) {
  return requireSession(async () => {
    await archiveBankAccount(id);
    revalidatePath("/settings");
  });
}

export async function listBankInstitutions(provider: string, country: string) {
  return requireSession(async () => (await institutionsFor(provider, checkedCountry(provider, country))).sort((a, b) => a.name.localeCompare(b.name)));
}

export async function startBankConnection(provider: string, country: string, institution: Institution): Promise<{ link: string }> {
  return requireSession((user) => beginConsent(user, provider, checkedCountry(provider, country), institution));
}

/** Renews the access of a linked account, without picking the bank again. The
 * bank's consent page, then the callback, update this same account (see
 * linkOrRenewBankAccount), so nothing is duplicated. */
export async function reconnectBankAccount(id: number): Promise<{ link: string }> {
  return requireSession(async (user) => {
    const account = (await getBankAccounts()).find((a) => a.id === id);
    if (!account || account.provider === CSV_PROVIDER) throw new Error("That account has no bank connection to renew.");
    // Linked before countries were stored: they were all listed under GB.
    const country = account.institutionCountry ?? DEFAULT_BANK_COUNTRY;
    const notListed = "Your bank is not in the provider's list any more. Use Connect account instead.";
    if (!isBankCountryFor(account.provider, country)) throw new Error(notListed);
    const institution = (await institutionsFor(account.provider, country)).find((i) => i.id === account.institutionId);
    if (!institution) throw new Error(notListed);
    return beginConsent(user, account.provider, country, institution);
  });
}

function beginConsent(user: { id: number }, provider: string, country: string, institution: Institution): Promise<{ link: string }> {
  if (provider === ENABLE_BANKING_PROVIDER) return beginEnableBankingConsent(user, country, institution);
  if (provider === GOCARDLESS_PROVIDER) return beginGoCardlessConsent(user, country, institution);
  throw new Error(`Unknown bank provider "${provider}".`);
}

/** Starts the Enable Banking consent flow: asks for a link to the bank's own
 * consent page, valid for the longest period that bank allows, and stashes the
 * correlation state in an httpOnly cookie (Lax, for the same reason as the
 * GoCardless one below). */
async function beginEnableBankingConsent(user: { id: number }, country: string, institution: Institution): Promise<{ link: string }> {
  const creds = await requireEnableBankingCredentials();
  // The consent length comes from the bank's own entry, looked up here, never
  // from what the browser sent: a value above the bank's maximum is a hard
  // error, and the day count the list shows is rounded down.
  const aspsp = (await listAspsps(creds, country)).find((a) => a.name === institution.id);
  if (!aspsp) throw new Error("That bank is not available any more. Pick it again from the list.");
  const validUntil = consentValidUntil(aspsp.maximumConsentValiditySeconds);
  const state = crypto.randomUUID();
  const { url } = await startAuthorization(creds, {
    aspspName: aspsp.name,
    country,
    validUntil,
    state,
    redirectUrl: enableBankingRedirectUrl(),
  });
  const pending: EbPendingConnection = {
    userId: user.id,
    state,
    institutionId: institution.id,
    institutionName: institution.name,
    country,
    validUntil: validUntil.toISOString(),
  };
  (await cookies()).set(EB_PENDING_COOKIE, JSON.stringify(pending), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 15 * 60,
    path: "/",
  });
  return { link: url };
}

/** Saves the signed-in user's own Enable Banking application. Anyone may do
 * this for themselves: their app only ever reaches their own accounts. The
 * private key is write-only, like the GoCardless secret. */
export async function saveEnableBankingCredentialsAction(applicationId: string, privateKeyPem: string): Promise<ActionResult> {
  return requireSession(() =>
    toResult(async () => {
      await setEnableBankingCredentials(applicationId, privateKeyPem);
      revalidatePath("/settings");
    })
  );
}

export async function clearEnableBankingCredentialsAction(): Promise<ActionResult> {
  return requireSession(() =>
    toResult(async () => {
      await clearEnableBankingCredentials();
      revalidatePath("/settings");
    })
  );
}

/** Starts the GoCardless consent flow: creates an agreement scoped to this
 * institution's own real limits (never a hardcoded constant - a value
 * above an institution's own transaction_total_days is a hard 400,
 * confirmed by testing live), then a requisition, stashes correlation
 * state in an httpOnly cookie (see PENDING_CONNECTION_COOKIE's own comment
 * for why - not query params), and hands back the link to send the user
 * to their bank. */
async function beginGoCardlessConsent(user: { id: number }, country: string, institution: Institution): Promise<{ link: string }> {
  const redirectUrl = process.env.GOCARDLESS_REDIRECT_URL;
  if (!redirectUrl) throw new Error("GOCARDLESS_REDIRECT_URL is not configured.");

  const agreement = await createAgreement(institution);
  const reference = crypto.randomUUID();
  const requisition = await createRequisition({
    institutionId: institution.id,
    agreementId: agreement.id,
    redirectUrl,
    reference,
  });

  const pending: PendingConnection = {
    // Bound to whoever started this - the callback refuses to apply it
    // under a DIFFERENT signed-in user (two people sharing one browser,
    // one leaving a session open, could otherwise land account A's bank
    // link under account B).
    userId: user.id,
    requisitionId: requisition.id,
    institutionId: institution.id,
    institutionName: institution.name,
    institutionCountry: country,
    accessValidForDays: agreement.access_valid_for_days,
  };
  const store = await cookies();
  store.set(PENDING_CONNECTION_COOKIE, JSON.stringify(pending), {
    httpOnly: true,
    // Lax (never Strict) - the user leaves to their bank's domain and
    // GoCardless redirects them back via a top-level GET; Strict drops the
    // cookie on exactly that cross-site-origin navigation, which would
    // silently break every single connection attempt.
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 15 * 60,
    path: "/",
  });

  return { link: requisition.link };
}

/** Saves the GoCardless API credentials for the whole instance - one
 * developer/sandbox registration shared by every user's bank connections,
 * not a per-account secret, so this is admin-only (Settings > Admin).
 * Both fields are required together: a partial update (e.g. rotating only
 * the key) isn't offered - simplest correct behaviour, and GoCardless
 * issues them as a pair anyway. */
export async function saveGocardlessCredentialsAction(secretId: string, secretKey: string): Promise<ActionResult> {
  return requireSession((user) =>
    toResult(async () => {
      if (!user.isAdmin) throw new Error("Admins only.");
      const trimmedId = secretId.trim();
      const trimmedKey = secretKey.trim();
      if (!trimmedId || !trimmedKey) throw new Error("Enter both the secret id and the secret key.");
      await setGocardlessCredentials(trimmedId, trimmedKey);
      revalidatePath("/settings");
    })
  );
}

export async function clearGocardlessCredentialsAction(): Promise<ActionResult> {
  return requireSession((user) =>
    toResult(async () => {
      if (!user.isAdmin) throw new Error("Admins only.");
      await clearGocardlessCredentials();
      revalidatePath("/settings");
    })
  );
}

export async function removeCategoryRule(id: number) {
  return requireSession(async () => {
    await deactivateCategoryRule(id);
    revalidatePath("/settings");
  });
}
