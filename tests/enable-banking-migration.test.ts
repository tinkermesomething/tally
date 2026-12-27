import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { migrationsFolderUpTo } from "./helpers/migrations";

describe("0043_enable_banking - the upgrade from a database that only knows GoCardless", () => {
  it("keeps every existing bank account and its history, adds empty stable id and country columns, and adds the credentials table", () => {
    const sqlite = new Database(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tally-db-")), "test.db"));
    sqlite.pragma("foreign_keys = ON");

    // A real v5.5.3 database: fully migrated through 0042, with a linked
    // GoCardless account that has a synced balance, a cached pending row and
    // a staged transaction.
    migrate(drizzle(sqlite), { migrationsFolder: migrationsFolderUpTo("0042_ingest_config") });
    sqlite.exec(
      `INSERT INTO bank_accounts (id, provider, institution_id, requisition_id, external_account_id, display_name, consent_expires_at, last_synced_at, pending_preview_json, alias, cached_balance_pence)
       VALUES (1, 'gocardless', 'NATWEST_NWBKGB2L', 'req-1', 'ext-1', 'NatWest - Current', 1800000000, 1790000000, '[{"amountPence":-150}]', 'Main', 101)`
    );
    sqlite.exec(`INSERT INTO imported_transactions (bank_account_id, imported_id, amount_pence, booking_date, payee_raw) VALUES (1, 'gc-1', -995, '2026-12-20', 'S2S Ltd')`);
    expect(() => sqlite.prepare("select stable_account_id from bank_accounts").all()).toThrow(/no such column/);

    migrate(drizzle(sqlite), { migrationsFolder: path.join(process.cwd(), "drizzle") });

    expect(sqlite.prepare("select * from bank_accounts").all()).toEqual([
      expect.objectContaining({
        id: 1,
        provider: "gocardless",
        institution_id: "NATWEST_NWBKGB2L",
        requisition_id: "req-1",
        external_account_id: "ext-1",
        alias: "Main",
        cached_balance_pence: 101,
        pending_preview_json: '[{"amountPence":-150}]',
        stable_account_id: null,
        institution_country: null,
      }),
    ]);
    expect(sqlite.prepare("select imported_id, amount_pence from imported_transactions").all()).toEqual([{ imported_id: "gc-1", amount_pence: -995 }]);
    expect(sqlite.prepare("select count(*) as n from enable_banking_credentials").get()).toEqual({ n: 0 });
  });
});
