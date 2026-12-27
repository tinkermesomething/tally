import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createSession, enableBankingRedirectUrl, EB_PENDING_COOKIE, type EbPendingConnection, type EbSessionAccount } from "@/lib/enable-banking";
import { ENABLE_BANKING_PROVIDER } from "@/lib/bank-provider-names";
import { getEnableBankingCredentials } from "@/lib/db/enable-banking-credentials";
import { linkOrRenewBankAccount, syncBankAccount } from "@/lib/db/bank-sync";
import { resolveCurrentUser } from "@/lib/db/current-user";
import { runWithUserDb } from "@/lib/db/context";
import { features } from "@/lib/features";

/** What to call an account in the list. Their own description first, then the
 * IBAN, then the holder's name - and a number when two would read the same. */
function accountLabels(accounts: EbSessionAccount[]): string[] {
  const base = accounts.map((a) => a.details || a.iban || a.name || "Account");
  return base.map((label, i) => (base.filter((l) => l === label).length > 1 ? `${label} (${i + 1})` : label));
}

// Where Enable Banking sends the user back to after the bank's consent step.
// Same shape as bank-sync-callback: the correlation state is in an httpOnly
// cookie, and the only thing read from the URL is the one-time `code`, plus
// `state`, which must match what this browser started with.
export async function GET(request: Request) {
  if (!features.bankSync) return new NextResponse(null, { status: 404 });
  // The public origin comes from config, not request.url: behind the standalone
  // server request.url resolves to its bind address (see bank-sync-callback).
  const settingsUrl = new URL("/settings?tab=bank-sync", new URL(enableBankingRedirectUrl()).origin);
  const fail = (code: string) => {
    settingsUrl.searchParams.set("bankSyncError", code);
    return NextResponse.redirect(settingsUrl);
  };

  const store = await cookies();
  const raw = store.get(EB_PENDING_COOKIE)?.value;
  store.delete(EB_PENDING_COOKIE);
  if (!raw) return fail("missing_state");

  let pending: EbPendingConnection;
  try {
    pending = JSON.parse(raw);
  } catch {
    return fail("missing_state");
  }

  const params = new URL(request.url).searchParams;
  // The user refused at the bank, or the bank failed. Their page has no `code`.
  if (params.get("error")) return fail("denied");
  const code = params.get("code");
  if (!code || params.get("state") !== pending.state) return fail("missing_state");

  try {
    const { user, conn } = await resolveCurrentUser();
    if (user.id !== pending.userId) {
      // Someone else's pending connection on a browser that is no longer theirs.
      // Never apply bank data under the wrong account. The reason goes to the
      // log only.
      console.error(`[enable-banking-callback] pending connection belongs to user ${pending.userId}, signed in as ${user.id}`);
      return fail("missing_state");
    }
    return await runWithUserDb(conn, async () => {
      const creds = await getEnableBankingCredentials();
      if (!creds) return fail("link_failed");
      const session = await createSession(creds, code);
      if (session.accounts.length === 0) return fail("no_accounts");

      const consentExpiresAt = session.validUntil ?? new Date(pending.validUntil);
      const labels = accountLabels(session.accounts);
      const linked: { id: number }[] = [];
      for (const [i, account] of session.accounts.entries()) {
        linked.push(await linkOrRenewBankAccount({
          provider: ENABLE_BANKING_PROVIDER,
          institutionId: pending.institutionId,
          institutionCountry: pending.country,
          requisitionId: session.sessionId,
          externalAccountId: account.uid,
          stableAccountId: account.identificationHash,
          displayName: `${pending.institutionName} - ${labels[i]}`,
          consentExpiresAt,
        }));
      }
      // Import now, not on the next scheduled sync. Many banks hand out the full
      // transaction history only for a short time after the user approves
      // access (about an hour), and only the last 90 days after that. A failure
      // here must never undo the connection: the scheduled sync tries again.
      for (const account of linked) {
        try {
          await syncBankAccount(account.id);
        } catch (err) {
          console.warn(`[enable-banking-callback] first import failed for account ${account.id}:`, err);
        }
      }
      settingsUrl.searchParams.set("connected", String(session.accounts.length));
      return NextResponse.redirect(settingsUrl);
    });
  } catch (err) {
    // The error can carry the API's own response text. Never put that in a URL
    // the browser keeps. The user gets a fixed code.
    console.error("[enable-banking-callback] linking failed:", err);
    return fail("link_failed");
  }
}
