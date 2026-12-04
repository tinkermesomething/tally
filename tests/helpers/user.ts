import { resolveAndApplySignIn } from "@/lib/db/users";
import { resolveCurrentUser } from "@/lib/db/current-user";
import { runWithUserDb } from "@/lib/db/context";

/** Seeds a real account (system connection row + sealed DEK) the same way
 * a genuine first login does, for tests that exercise code past
 * resolveAndEnterCurrentUser - a fake `@/auth` session alone isn't enough
 * once a route/action actually resolves a per-user encrypted connection
 * from `session.user.sub`, not just checks that a session exists. */
export async function seedSignedInUser(sub = "test-sub", email = "t@t") {
  const { user } = await resolveAndApplySignIn(email, sub, "Test User", email);
  if (!user) throw new Error("seedSignedInUser: resolveAndApplySignIn refused this sign-in");
  return user;
}

/** Wraps an `it()` callback so the whole test body runs with that user's own
 * connection active, inside whatever the file's test database set up. */
export function asSignedInUser(sub: string, email: string, fn: () => Promise<void>) {
  return async () => {
    await seedSignedInUser(sub, email);
    const { conn } = await resolveCurrentUser();
    await runWithUserDb(conn, fn);
  };
}
