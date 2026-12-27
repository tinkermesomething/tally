import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "./schema";
import { DATABASE_PATH, inTransaction, sqlite } from "./index";

/** Backup and restore of the whole database file. */

export const MAX_RESTORE_BYTES = 200 * 1024 * 1024;
const KEEP_SAFETY_COPIES = 5;

/** Where the automatic "before restore" copies are kept: the backup folder
 * when one is configured (BACKUP_DIR), otherwise next to the database, so
 * they live on a persistent volume either way. */
export function backupDir() {
  const configured = process.env.BACKUP_DIR?.trim();
  return configured ? path.resolve(configured) : path.join(path.dirname(path.resolve(DATABASE_PATH)), "backups");
}

type Pragmas = { name: string }[];
const quote = (id: string) => `"${id.replace(/"/g, '""')}"`;
const userTables = (conn: Database.Database) =>
  (conn.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '__drizzle%'").all() as Pragmas).map((t) => t.name);

/** Tables that hold a secret the app uses to act for the user, rather than the
 * user's budget. A backup is a plain file (the password wrapper is optional,
 * and the safety copy made before a restore is never wrapped), so these are
 * left out of backups and left alone by restores. Putting one back is a paste
 * in Settings. Today: the Enable Banking private key, which would otherwise
 * let anyone holding a backup read the user's bank accounts, live, until
 * their consent ends. */
const SECRET_TABLES = new Set(["enable_banking_credentials"]);
const backedUpTables = (conn: Database.Database) => userTables(conn).filter((t) => !SECRET_TABLES.has(t));
const columnsOf = (conn: Database.Database, table: string, schema = "main") =>
  (conn.prepare(`select name from pragma_table_info(?, ?)`).all(table, schema) as Pragmas).map((c) => c.name);

/** A consistent copy of the live database, always written out as a PLAIN
 * file - regardless of whether the live connection (`sqlite`) is itself a
 * real per-user ENCRYPTED one. NOT `sqlite.backup(dest)`: SQLite's own
 * online backup API copies pages as-is, so an encrypted source makes an
 * equally-encrypted copy (confirmed directly - it even throws outright,
 * "backup is not supported with incompatible source and target databases",
 * rather than silently producing a file this app's OWN later password
 * layer (lib/backup-crypto.ts) could still open) - this feature's whole
 * contract is a plain file underneath, optionally wrapped in that app-level
 * password, never double-encrypted or cipher-locked to this account's own
 * key. Builds the destination's schema first (its own fresh migration,
 * nothing to do with the live connection), then copies every table's rows
 * over by attaching that plain file to the live connection with `KEY ''`
 * - confirmed directly that this direction (an encrypted main connection
 * writing into an attached plain one) produces a genuinely plain output. */
export async function writeBackup(dest: string) {
  const plain = new Database(dest);
  try {
    migrate(drizzle(plain, { schema }), { migrationsFolder: path.join(process.cwd(), "drizzle") });
  } finally {
    plain.close();
  }

  sqlite.pragma("foreign_keys = OFF");
  sqlite.prepare("ATTACH DATABASE ? AS backup_dest KEY ''").run(dest);
  try {
    for (const table of backedUpTables(sqlite)) {
      const cols = columnsOf(sqlite, table).map(quote).join(", ");
      sqlite.exec(`insert into backup_dest.${quote(table)} (${cols}) select ${cols} from main.${quote(table)}`);
    }
    const hasSeq = sqlite.prepare("select 1 from main.sqlite_master where name = 'sqlite_sequence'").get();
    if (hasSeq) sqlite.exec("insert into backup_dest.sqlite_sequence select * from main.sqlite_sequence");
  } finally {
    sqlite.exec("DETACH DATABASE backup_dest");
    sqlite.pragma("foreign_keys = ON");
  }
}

export type RestoreResult = { tables: number; rows: number; safetyBackup: string };

/** Checks that `file` is a healthy Tally database this version can take.
 * Throws a plain-words reason if not. Opens it read-only on its own
 * connection, so nothing is touched. */
function assertRestorable(file: string) {
  let probe: Database.Database;
  try {
    probe = new Database(file, { readonly: true, fileMustExist: true });
  } catch {
    throw new Error("That file isn't a Tally backup.");
  }
  try {
    let integrity: unknown;
    try {
      integrity = probe.pragma("integrity_check", { simple: true });
    } catch {
      throw new Error("That file isn't a Tally backup.");
    }
    if (integrity !== "ok") throw new Error("That backup file is damaged, so it was not restored.");
    const theirs = new Set(userTables(probe));
    if (!theirs.has("categories") || !theirs.has("app_settings")) throw new Error("That file isn't a Tally backup.");
    // A backup from a NEWER version has columns this one doesn't know: restoring it would silently drop data.
    for (const table of backedUpTables(sqlite)) {
      if (!theirs.has(table)) continue;
      const known = new Set(columnsOf(sqlite, table));
      const extra = columnsOf(probe, table).filter((c) => !known.has(c));
      if (extra.length > 0) throw new Error("That backup was made by a newer version of Tally. Update Tally first, then restore it.");
    }
  } finally {
    probe.close();
  }
}

/** Replaces ALL the app's data with the contents of the backup file.
 *
 * Safe by design: the file is validated first; a copy of the current data is
 * saved before anything changes; and the swap is one transaction, so any
 * failure leaves the current data exactly as it was. An older backup is
 * fine (columns it lacks get their defaults); a newer one is refused. */
export async function restoreFromFile(file: string): Promise<RestoreResult> {
  if (fs.statSync(file).size > MAX_RESTORE_BYTES) throw new Error("That file is too large to be a Tally backup.");
  assertRestorable(file);

  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safetyBackup = path.join(dir, `pre-restore-${stamp}.db`);
  await writeBackup(safetyBackup);
  const old = fs.readdirSync(dir).filter((f) => f.startsWith("pre-restore-")).sort();
  for (const f of old.slice(0, Math.max(0, old.length - KEEP_SAFETY_COPIES))) fs.rmSync(path.join(dir, f), { force: true });

  // Foreign keys can only be switched off outside a transaction; the whole
  // swap is checked with foreign_key_check before it commits instead.
  sqlite.pragma("foreign_keys = OFF");
  // KEY '' - `file` is always a plain database (see assertRestorable/
  // writeBackup); the live connection attaching it may itself be a real
  // per-user ENCRYPTED one, and an attached database needs its own key
  // clause stated explicitly in that case (confirmed directly, same as
  // writeBackup's own attach above).
  sqlite.prepare("ATTACH DATABASE ? AS restore_src KEY ''").run(file);
  try {
    let tables = 0;
    let rows = 0;
    await inTransaction(async () => {
      const theirs = new Set(
        (sqlite.prepare("select name from restore_src.sqlite_master where type = 'table'").all() as Pragmas).map((t) => t.name)
      );
      for (const table of backedUpTables(sqlite)) {
        sqlite.exec(`delete from main.${quote(table)}`);
        if (!theirs.has(table)) continue;
        const have = new Set(columnsOf(sqlite, table, "restore_src"));
        const cols = columnsOf(sqlite, table).filter((c) => have.has(c));
        const list = cols.map(quote).join(", ");
        sqlite.exec(`insert into main.${quote(table)} (${list}) select ${list} from restore_src.${quote(table)}`);
        tables++;
        rows += (sqlite.prepare(`select count(*) as n from main.${quote(table)}`).get() as { n: number }).n;
      }
      // Autoincrement counters, so new ids carry on after the restored ones.
      sqlite.exec("delete from main.sqlite_sequence");
      const hasSeq = sqlite.prepare("select 1 from restore_src.sqlite_master where name = 'sqlite_sequence'").get();
      if (hasSeq) {
        const live = backedUpTables(sqlite).map((t) => `'${t.replace(/'/g, "''")}'`).join(", ");
        sqlite.exec(`insert into main.sqlite_sequence (name, seq) select name, seq from restore_src.sqlite_sequence where name in (${live})`);
      }
      const broken = sqlite.pragma("foreign_key_check") as unknown[];
      if (broken.length > 0) throw new Error("That backup has links between records that don't match up, so it was not restored.");
    });
    return { tables, rows, safetyBackup };
  } finally {
    sqlite.exec("DETACH DATABASE restore_src");
    sqlite.pragma("foreign_keys = ON");
  }
}
