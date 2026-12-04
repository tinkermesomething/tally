import { auth } from "@/auth";
import { runWithUserDb } from "./context";
import { getOrOpenUserDb } from "./pool";
import { getUserBySub, type UserRow } from "./users";
import { openDek, dekToHex } from "../user-dek";
import type { UserConn } from "./connection";
import { SESSION_BROKEN_MESSAGES } from "../session-messages";

const [NOT_SIGNED_IN, ACCOUNT_GONE, ACCOUNT_DISABLED, NO_DEK] = SESSION_BROKEN_MESSAGES;

/** The real per-user swap this whole design has been building toward: reads
 * the signed-in session's OIDC `sub` (see auth.config.ts's jwt/session
 * callbacks), looks up which account that is, and opens (or reuses) THEIR
 * OWN encrypted database file. Does NOT itself make it the active
 * connection - see `withCurrentUser` below for why.
 *
 * Fails loud, never silently falls back to someone else's data: a missing
 * session, a disabled/deleted account, or a DEK that won't open under this
 * sub (see lib/user-dek.ts) all throw rather than returning a connection. */
export async function resolveCurrentUser(): Promise<{ user: UserRow; conn: UserConn }> {
  const session = await auth();
  const sub = session?.user?.sub;
  if (!sub) throw new Error(NOT_SIGNED_IN);

  const user = await getUserBySub(sub);
  if (!user) throw new Error(ACCOUNT_GONE);
  if (user.disabledAt) throw new Error(ACCOUNT_DISABLED);
  if (!user.dekSealed) throw new Error(NO_DEK);

  const dek = openDek(user.dekSealed, sub);
  const conn = getOrOpenUserDb(user.id, dekToHex(dek));
  return { user, conn };
}

/** Resolves the signed-in user's connection and runs `fn` with it active
 * for everything `fn` does, including every nested await.
 *
 * The connection is scoped around `fn` (`als.run`) rather than set on the
 * ambient context: confirmed live that the ambient form was lost across a
 * React Server Component's own later `await`s. Every page/layout/route wraps
 * its whole body in this.
 */
export async function withCurrentUser<T>(fn: (user: UserRow) => Promise<T>): Promise<T> {
  const { user, conn } = await resolveCurrentUser();
  return runWithUserDb(conn, () => fn(user));
}
