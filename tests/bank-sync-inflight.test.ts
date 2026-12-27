import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { withTestDb } from "./helpers/db";
import { db } from "@/lib/db";
import { runWithUserDb } from "@/lib/db/context";
import * as schema from "@/lib/db/schema";
import { bankAccounts } from "@/lib/db/schema";
import type { UserConn } from "@/lib/db/connection";

const gc = vi.hoisted(() => ({ getAccountTransactions: vi.fn(), getAccountBalances: vi.fn() }));
vi.mock("@/lib/gocardless", async (orig) => ({ ...(await orig<typeof import("@/lib/gocardless")>()), ...gc }));

import { syncAllBankAccounts } from "@/lib/db/bank-sync";

withTestDb();

function secondUserConn(): UserConn {
  const sqlite = new Database(":memory:");
  const d = drizzle(sqlite, { schema });
  migrate(d, { migrationsFolder: path.join(process.cwd(), "drizzle") });
  return { sqlite, db: d } as unknown as UserConn;
}

const seed = (name: string, ext: string) =>
  db.insert(bankAccounts).values({ provider: "gocardless", institutionId: "i", requisitionId: "r", externalAccountId: ext, displayName: name, consentExpiresAt: new Date(Date.now() + 1e9) });

describe("syncAllBankAccounts passes", () => {
  it("are per user: one user's caller never joins another user's pass, and the same user's second caller joins their own", async () => {
    const other = secondUserConn();
    await seed("Alice's bank", "ext-alice");
    await runWithUserDb(other, () => seed("Bob's bank", "ext-bob"));

    const release = new Map<string, () => void>();
    gc.getAccountTransactions.mockImplementation(
      (ext: string) => new Promise((resolve) => release.set(ext, () => resolve({ booked: [], pending: [] })))
    );
    gc.getAccountBalances.mockResolvedValue([]);

    const alice = syncAllBankAccounts();
    const aliceAgain = syncAllBankAccounts();
    const bob = runWithUserDb(other, () => syncAllBankAccounts());
    // let both passes reach their first bank call
    await vi.waitFor(() => expect(release.size).toBe(2));

    expect(aliceAgain).toBe(alice);
    expect(bob).not.toBe(alice);

    release.get("ext-alice")!();
    release.get("ext-bob")!();
    expect((await alice).map((r) => r.displayName)).toEqual(["Alice's bank"]);
    expect((await bob).map((r) => r.displayName)).toEqual(["Bob's bank"]);
    expect(gc.getAccountTransactions).toHaveBeenCalledTimes(2);
  });

  it("start fresh once the previous one has finished", async () => {
    await seed("A", "ext-a");
    gc.getAccountTransactions.mockReset();
    gc.getAccountTransactions.mockResolvedValue({ booked: [], pending: [] });
    gc.getAccountBalances.mockResolvedValue([]);
    await syncAllBankAccounts();
    await syncAllBankAccounts();
    expect(gc.getAccountTransactions).toHaveBeenCalledTimes(2);
  });
});
