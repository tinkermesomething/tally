/** Moving logged entries to another category or income source - including a
 * hand-typed entry that was logged as the wrong kind. Everything that hangs
 * off the old filing follows: the grid's paid ticks, the debt, savings and
 * household tags, bills, pay-period boundaries and the budget months they
 * decide. Date and amount never change.
 *
 * A preview is the real move, rolled back: it cannot disagree with what
 * pressing the button does. */
import { eq, inArray } from "drizzle-orm";
import { db, inTransaction } from "./index";
import { markCellPaid, unpayCellIfNoExpenses } from "./cells";
import { addPerson, deleteDebtEntriesForExpense } from "./debt";
import { advanceBillsForExpense } from "./bills";
import { claimAnchor, releaseAnchor } from "./pay-period";
import { addTagsToExpense, setIncomeEntryDebtTag } from "./retro-tags";
import { deleteExpenseEntry, deleteIncomeTransaction, logExpense, logIncomeTransaction } from "./queries";
import { getCategoryRules, matchCategoryRule, updateCategoryRule, type CategoryRule } from "./bank-sync";
import { bankAccounts, bills, categories, categoryRules, expenseEntries, importedTransactions, incomeSources, incomeTransactions, people, savingsBuckets, savingsEntries } from "./schema";
import { parseIsoDate } from "../date";
import { describeConditions, ruleConditionsOf } from "../rules";
import { accountLabels } from "../accounts";

export const MAX_RECLASSIFY = 500;

export type EntryKind = "expense" | "income";
export type EntryRef = { kind: EntryKind; id: number };

export type ReclassifyTarget =
  | { kind: "expense"; categoryId: number }
  /** The person is only used where the source requires one and the entry has none. */
  | { kind: "income"; incomeSourceId: number; debtPersonId?: number; newPersonName?: string };

/** Everything about an entry's filing that a move can change. */
export type EntryState = {
  kind: EntryKind;
  label: string;
  year: number;
  month: number;
  debt: string | null;
  savings: string | null;
  shared: boolean;
};

export type EntryChange = { entryDate: string; note: string | null; amountPence: number; before: EntryState; after: EntryState };

/** A saved rule that would still file the same payee somewhere else next time. */
export type RuleConflict = { ruleId: number; conditions: string; currentTarget: string };

export type ReclassifyResult = {
  changes: EntryChange[];
  /** Chosen entries that were already filed there. */
  unchanged: number;
  /** Other expenses whose budget month moved because a pay boundary did. */
  otherExpensesMoved: number;
  billsAdvanced: { name: string; from: string; to: string }[];
  ruleConflicts: RuleConflict[];
  /** One bank or file entry that no rule covers: what a new rule starts from. */
  ruleSeed: { payeeRaw: string; payeeClean: string | null; isIncome: boolean } | null;
  /** Who was tagged where the new source requires a person. */
  debtPersonId: number | null;
};

type Expense = typeof expenseEntries.$inferSelect;
type Income = typeof incomeTransactions.$inferSelect;
type Category = typeof categories.$inferSelect;
type Source = typeof incomeSources.$inferSelect;
type Loaded = { kind: "expense"; row: Expense } | { kind: "income"; row: Income };
type Destination = { kind: "expense"; category: Category } | { kind: "income"; source: Source; person: () => Promise<number> };

class Preview {
  constructor(readonly result: ReclassifyResult) {}
}

export function reclassifyEntries(entries: EntryRef[], target: ReclassifyTarget): Promise<ReclassifyResult> {
  return inTransaction(() => reclassify(entries, target));
}

export async function previewReclassify(entries: EntryRef[], target: ReclassifyTarget): Promise<ReclassifyResult> {
  try {
    await inTransaction(async () => {
      throw new Preview(await reclassify(entries, target));
    });
  } catch (err) {
    if (err instanceof Preview) return err.result;
    throw err;
  }
  throw new Error("The preview did not finish.");
}

async function reclassify(refs: EntryRef[], target: ReclassifyTarget): Promise<ReclassifyResult> {
  const unique = [...new Map(refs.map((r) => [`${r.kind}-${r.id}`, r])).values()];
  if (unique.length === 0) throw new Error("Choose at least one entry.");
  if (unique.length > MAX_RECLASSIFY) throw new Error(`Move at most ${MAX_RECLASSIFY} entries at a time.`);

  let personId: number | null = null;
  const destination = await loadDestination(target, (id) => (personId = id));

  const loaded: Loaded[] = [];
  for (const ref of unique) loaded.push(await load(ref));
  const moving = loaded.filter((e) => !isAlreadyThere(e, destination));
  // Income first: it can move pay boundaries, and expenses must be filed after that.
  moving.sort((a, b) => Number(a.kind === "expense") - Number(b.kind === "expense"));

  const periodsBefore = await expensePeriods();
  const billsBefore = await billDates();
  const before = new Map<Loaded, EntryState>();
  for (const e of moving) before.set(e, await stateOf(e));

  const moved: { from: Loaded; to: EntryRef }[] = [];
  for (const entry of moving) {
    // Read again: an earlier move in this batch may have re-filed this one.
    const fresh = await load({ kind: entry.kind, id: entry.row.id });
    moved.push({ from: entry, to: await move(fresh, destination) });
  }

  const changes: EntryChange[] = [];
  for (const { from, to } of moved) {
    const after = await load(to);
    changes.push({
      entryDate: from.row.entryDate,
      note: from.row.note,
      amountPence: from.row.amountPence,
      before: before.get(from)!,
      after: await stateOf(after),
    });
  }

  const chosen = new Set([...unique, ...moved.map((m) => m.to)].filter((r) => r.kind === "expense").map((r) => r.id));
  const periodsAfter = await expensePeriods();
  const otherExpensesMoved = [...periodsBefore].filter(([id, period]) => !chosen.has(id) && periodsAfter.get(id) !== period).length;
  const billsAdvanced = (await billDates()).flatMap((b) => {
    const old = billsBefore.find((o) => o.id === b.id);
    return old && old.nextDueDate !== b.nextDueDate ? [{ name: b.name, from: old.nextDueDate, to: b.nextDueDate }] : [];
  });

  return {
    changes,
    unchanged: loaded.length - moving.length,
    otherExpensesMoved,
    billsAdvanced,
    ...(await ruleAdvice(moving, destination)),
    debtPersonId: personId,
  };
}

async function loadDestination(target: ReclassifyTarget, onPerson: (id: number) => void): Promise<Destination> {
  if (target.kind === "expense") {
    const category = await db.query.categories.findFirst({ where: eq(categories.id, target.categoryId) });
    if (!category || category.archivedAt) throw new Error("That category isn't available.");
    return { kind: "expense", category };
  }
  const source = await db.query.incomeSources.findFirst({ where: eq(incomeSources.id, target.incomeSourceId) });
  if (!source || source.archivedAt) throw new Error("That income source isn't available.");
  let resolved: number | null = null;
  const person = async () => {
    if (resolved !== null) return resolved;
    const name = target.newPersonName?.trim();
    if (target.debtPersonId !== undefined) {
      const found = await db.query.people.findFirst({ where: eq(people.id, target.debtPersonId) });
      if (!found || found.archived) throw new Error("They're not available.");
      resolved = found.id;
    } else if (name) {
      resolved = (await addPerson(name)).id;
    } else {
      throw new Error(`${source.name} needs to know who the money is from. Choose a person.`);
    }
    onPerson(resolved);
    return resolved;
  };
  return { kind: "income", source, person };
}

async function load(ref: EntryRef): Promise<Loaded> {
  if (ref.kind === "expense") {
    const row = await db.query.expenseEntries.findFirst({ where: eq(expenseEntries.id, ref.id) });
    if (row) return { kind: "expense", row };
  } else {
    const row = await db.query.incomeTransactions.findFirst({ where: eq(incomeTransactions.id, ref.id) });
    if (row) return { kind: "income", row };
  }
  throw new Error("One of those entries no longer exists. Reload the page.");
}

function isAlreadyThere(e: Loaded, d: Destination) {
  if (e.kind === "expense") return d.kind === "expense" && e.row.categoryId === d.category.id;
  return d.kind === "income" && e.row.incomeSourceId === d.source.id;
}

function move(e: Loaded, d: Destination): Promise<EntryRef> {
  if (e.kind === "expense") return d.kind === "expense" ? changeCategory(e.row, d.category) : expenseToIncome(e.row, d);
  return d.kind === "income" ? changeSource(e.row, d) : incomeToExpense(e.row, d.category);
}

/** A tag that came from the old category's own link follows to the new
 * category's link; a tag chosen by hand (or removed by hand) stays as it is. */
async function changeCategory(entry: Expense, to: Category): Promise<EntryRef> {
  const from = (await db.query.categories.findFirst({ where: eq(categories.id, entry.categoryId) }))!;

  if (entry.debtPersonId === from.linkedDebtPersonId && from.linkedDebtPersonId !== to.linkedDebtPersonId) {
    await deleteDebtEntriesForExpense(entry.id);
    await db.update(expenseEntries).set({ debtPersonId: to.linkedDebtPersonId }).where(eq(expenseEntries.id, entry.id));
    if (to.linkedDebtPersonId !== null) await addTagsToExpense(entry, { debt: true, savings: false }, { debtPersonId: to.linkedDebtPersonId });
  }

  if (from.linkedBucketId !== to.linkedBucketId) {
    const deposits = await db.select().from(savingsEntries).where(eq(savingsEntries.expenseEntryId, entry.id));
    const fromLink = deposits.filter((d) => d.bucketId === from.linkedBucketId);
    const followsDefault = from.linkedBucketId === null ? deposits.length === 0 : fromLink.length > 0;
    if (followsDefault) {
      if (fromLink.length > 0) await db.delete(savingsEntries).where(inArray(savingsEntries.id, fromLink.map((d) => d.id)));
      if (to.linkedBucketId !== null && !deposits.some((d) => d.bucketId === to.linkedBucketId)) {
        await addTagsToExpense(entry, { debt: false, savings: true }, { savingsBucketId: to.linkedBucketId });
      }
    }
  }

  await db
    .update(expenseEntries)
    .set({ categoryId: to.id, sharedToHousehold: to.sharedToHousehold || (entry.sharedToHousehold && !from.sharedToHousehold) })
    .where(eq(expenseEntries.id, entry.id));
  await markCellPaid(to.id, entry.year, entry.month);
  await unpayCellIfNoExpenses(from.id, entry.year, entry.month);
  // Same rule as logging: only a settled expense moves a bill on. The old
  // category's bill stays where it is, as when an expense is deleted.
  if (!entry.provisional) await advanceBillsForExpense(to.id, entry.entryDate);
  return { kind: "expense", id: entry.id };
}

/** The budget month a deposit belongs to once it is under `source`. */
async function periodUnder(source: Source, entry: { entryDate: string; provisional: boolean }, released?: { year: number; month: number }) {
  // A pencilled-in guess never sets a pay boundary; confirming it does.
  return source.isPayAnchor && !entry.provisional ? claimAnchor(source.id, entry.entryDate, released) : parseIsoDate(entry.entryDate);
}

async function changeSource(entry: Income, d: Extract<Destination, { kind: "income" }>): Promise<EntryRef> {
  const from = (await db.query.incomeSources.findFirst({ where: eq(incomeSources.id, entry.incomeSourceId) }))!;
  await db.update(incomeTransactions).set({ incomeSourceId: d.source.id }).where(eq(incomeTransactions.id, entry.id));
  if (d.source.requiresDebtPerson && entry.debtPersonId === null) await setIncomeEntryDebtTag(entry.id, await d.person());

  // A pencilled-in guess never made a boundary, so it can't take one away.
  const released = entry.provisional ? undefined : ((await releaseAnchor(from.id, entry.entryDate)) ?? undefined);
  // Between two ordinary sources the month stays; leaving or joining pay re-decides it.
  if (released || from.isPayAnchor || d.source.isPayAnchor) {
    const { year, month } = await periodUnder(d.source, entry, released);
    await db.update(incomeTransactions).set({ year, month }).where(eq(incomeTransactions.id, entry.id));
  }
  return { kind: "income", id: entry.id };
}

function assertHandTyped(entry: { importedTransactionId: number | null; provisional: boolean; entryDate: string }) {
  if (entry.importedTransactionId !== null || entry.provisional) {
    throw new Error(`The entry on ${entry.entryDate} came from your bank, so money in and money out can't be swapped.`);
  }
}

async function expenseToIncome(entry: Expense, d: Extract<Destination, { kind: "income" }>): Promise<EntryRef> {
  assertHandTyped(entry);
  await deleteExpenseEntry(entry.id);
  const period = await periodUnder(d.source, entry);
  const created = await logIncomeTransaction({
    incomeSourceId: d.source.id,
    amountPence: entry.amountPence,
    entryDate: entry.entryDate,
    ...period,
    note: entry.note ?? undefined,
    debtPersonId: d.source.requiresDebtPerson ? await d.person() : undefined,
  });
  return { kind: "income", id: created.id };
}

async function incomeToExpense(entry: Income, to: Category): Promise<EntryRef> {
  assertHandTyped(entry);
  await deleteIncomeTransaction(entry.id);
  const created = await logExpense({ categoryId: to.id, amountPence: entry.amountPence, entryDate: entry.entryDate, note: entry.note ?? undefined });
  return { kind: "expense", id: created.id };
}

async function stateOf(e: Loaded): Promise<EntryState> {
  const { year, month, debtPersonId } = e.row;
  const person = debtPersonId === null ? null : await db.query.people.findFirst({ where: eq(people.id, debtPersonId) });
  if (e.kind === "income") {
    const source = await db.query.incomeSources.findFirst({ where: eq(incomeSources.id, e.row.incomeSourceId) });
    return { kind: "income", label: source!.name, year, month, debt: person?.name ?? null, savings: null, shared: false };
  }
  const category = await db.query.categories.findFirst({ where: eq(categories.id, e.row.categoryId) });
  const buckets = await db
    .select({ name: savingsBuckets.name })
    .from(savingsEntries)
    .innerJoin(savingsBuckets, eq(savingsBuckets.id, savingsEntries.bucketId))
    .where(eq(savingsEntries.expenseEntryId, e.row.id))
    .orderBy(savingsEntries.id);
  return {
    kind: "expense",
    label: category!.name,
    year,
    month,
    debt: person?.name ?? null,
    savings: buckets.map((b) => b.name).join(", ") || null,
    shared: e.row.sharedToHousehold,
  };
}

async function expensePeriods(): Promise<Map<number, number>> {
  const rows = await db.select({ id: expenseEntries.id, year: expenseEntries.year, month: expenseEntries.month }).from(expenseEntries);
  return new Map(rows.map((r) => [r.id, r.year * 100 + r.month]));
}

const billDates = () => db.select({ id: bills.id, name: bills.name, nextDueDate: bills.nextDueDate }).from(bills);

// ---- Rules ----

/** The first active rule that would claim this bank row: first match wins on import. */
function winningRule(row: typeof importedTransactions.$inferSelect, rules: CategoryRule[]) {
  return rules.find((rule) => matchCategoryRule(row, [rule]) !== null);
}

const pointsAt = (rule: CategoryRule, d: Destination) =>
  d.kind === "expense" ? rule.targetType === "expense" && rule.categoryId === d.category.id : rule.targetType === "income" && rule.incomeSourceId === d.source.id;

const accountNames = async () => new Map(accountLabels(await db.select().from(bankAccounts)).map((a) => [String(a.id), a.name]));

/** A saved rule in words: its conditions and where it files. */
async function describeRule(rule: CategoryRule, names: Map<string, string>): Promise<RuleConflict> {
  const target =
    rule.targetType === "ignore"
      ? "Ignore"
      : rule.targetType === "expense"
        ? (await db.query.categories.findFirst({ where: eq(categories.id, rule.categoryId!) }))?.name
        : (await db.query.incomeSources.findFirst({ where: eq(incomeSources.id, rule.incomeSourceId!) }))?.name;
  return { ruleId: rule.id, conditions: describeConditions(ruleConditionsOf(rule), (id) => names.get(id) ?? "an unlinked account"), currentTarget: target ?? "a removed target" };
}

/** What a rule can do for one logged entry (the Logged tab's "Rule" action). */
export type EntryRuleAdvice =
  /** Typed by hand or pencilled in: there is no bank payee to build a rule from. */
  | { status: "unavailable" }
  /** No rule claims this payee: a new one can start from it. */
  | { status: "none"; seed: { payeeRaw: string; payeeClean: string | null; isIncome: boolean } }
  /** A rule already files this payee where the entry is. */
  | { status: "covered"; rule: EntryRuleView }
  /** A rule files this payee somewhere else, so the next import would go there. */
  | { status: "conflict"; rule: EntryRuleView };

/** The rule in words, plus its fields as the edit form starts (amounts in pounds). */
export type EntryRuleView = RuleConflict & {
  editable: {
    id: number;
    conditions: { field: "payee" | "amount" | "account"; operator: "contains" | "is" | "gt" | "lt"; value: string }[];
    targetType: "expense" | "income" | "ignore";
    categoryId: number | null;
    incomeSourceId: number | null;
    debtPersonId: number | null;
    savingsBucketId: number | null;
  };
};

async function viewRule(rule: CategoryRule): Promise<EntryRuleView> {
  return {
    ...(await describeRule(rule, await accountNames())),
    editable: {
      id: rule.id,
      conditions: ruleConditionsOf(rule).map((c) => ({
        field: c.field,
        operator: c.operator,
        value: c.field === "amount" ? (parseInt(c.value, 10) / 100).toFixed(2) : c.value,
      })),
      targetType: rule.targetType,
      categoryId: rule.categoryId,
      incomeSourceId: rule.incomeSourceId,
      debtPersonId: rule.debtPersonId,
      savingsBucketId: rule.savingsBucketId,
    },
  };
}

export async function adviseRuleForEntry(ref: EntryRef): Promise<EntryRuleAdvice> {
  const entry =
    ref.kind === "expense"
      ? await db.query.expenseEntries.findFirst({ where: eq(expenseEntries.id, ref.id) })
      : await db.query.incomeTransactions.findFirst({ where: eq(incomeTransactions.id, ref.id) });
  if (!entry) throw new Error("This entry no longer exists.");
  if (entry.importedTransactionId === null || entry.provisional) return { status: "unavailable" };
  const row = await db.query.importedTransactions.findFirst({ where: eq(importedTransactions.id, entry.importedTransactionId) });
  if (!row) return { status: "unavailable" };

  const rule = winningRule(row, await getCategoryRules());
  if (!rule) return { status: "none", seed: { payeeRaw: row.payeeRaw, payeeClean: row.payeeClean, isIncome: ref.kind === "income" } };
  const here = ref.kind === "expense" ? rule.targetType === "expense" && rule.categoryId === (entry as Expense).categoryId : rule.targetType === "income" && rule.incomeSourceId === (entry as Income).incomeSourceId;
  return { status: here ? "covered" : "conflict", rule: await viewRule(rule) };
}

async function ruleAdvice(moving: Loaded[], d: Destination): Promise<Pick<ReclassifyResult, "ruleConflicts" | "ruleSeed">> {
  // Only a bank or file entry that kept its direction has a payee a rule could file.
  const importedIds = moving.filter((e) => e.kind === d.kind).flatMap((e) => e.row.importedTransactionId ?? []);
  if (importedIds.length === 0) return { ruleConflicts: [], ruleSeed: null };
  const rows = await db.select().from(importedTransactions).where(inArray(importedTransactions.id, importedIds));
  const rules = await getCategoryRules();
  const wrong = new Map<number, CategoryRule>();
  for (const row of rows) {
    const rule = winningRule(row, rules);
    if (rule && !pointsAt(rule, d)) wrong.set(rule.id, rule);
  }

  const ruleConflicts: RuleConflict[] = [];
  if (wrong.size > 0) {
    const names = await accountNames();
    for (const rule of wrong.values()) ruleConflicts.push(await describeRule(rule, names));
  }

  const only = moving.length === 1 && rows.length === 1 && !winningRule(rows[0], rules) ? rows[0] : null;
  return { ruleConflicts, ruleSeed: only ? { payeeRaw: only.payeeRaw, payeeClean: only.payeeClean, isIncome: d.kind === "income" } : null };
}

/** Sends an existing rule to the new place, keeping its conditions, its order
 * and the tags chosen on it. Only future imports are affected. */
export function pointRuleAt(ruleId: number, target: { kind: "expense"; categoryId: number } | { kind: "income"; incomeSourceId: number; debtPersonId?: number }) {
  return inTransaction(async () => {
    const rule = await db.query.categoryRules.findFirst({ where: eq(categoryRules.id, ruleId) });
    if (!rule || !rule.active) throw new Error("This rule no longer exists.");
    const conditions = ruleConditionsOf(rule);
    await updateCategoryRule(
      ruleId,
      target.kind === "expense"
        ? { conditions, targetType: "expense", categoryId: target.categoryId, debtPersonId: rule.debtPersonId ?? undefined, savingsBucketId: rule.savingsBucketId ?? undefined }
        : { conditions, targetType: "income", incomeSourceId: target.incomeSourceId, debtPersonId: rule.debtPersonId ?? target.debtPersonId }
    );
  });
}
