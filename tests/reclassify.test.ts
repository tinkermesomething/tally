import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers/db";
import { db } from "@/lib/db";
import { bankAccounts, bills, categories, categoryEntries, categoryRules, debtLedgerEntries, expenseEntries, incomeSources, incomeTransactions, importedTransactions, payPeriodAnchors, people, savingsBuckets, savingsEntries } from "@/lib/db/schema";
import { addCategory, addIncomeSource, deleteIncomeTransaction, discardPencilledIncome, logExpense, logIncomeTransaction, setIncomeSourceRequiresDebtPerson } from "@/lib/db/queries";
import { addPerson } from "@/lib/db/debt";
import { addCategoryRule, categorizeTransaction } from "@/lib/db/bank-sync";
import { claimAnchor, setPayAnchorSource } from "@/lib/db/pay-period";
import { MAX_RECLASSIFY, pointRuleAt, previewReclassify, reclassifyEntries } from "@/lib/db/reclassify";
import { describeChange, describeSideEffects } from "@/lib/reclassify-summary";

beforeEach(() => resetDb());

const cat = (name: string, set: Partial<typeof categories.$inferInsert> = {}) =>
  addCategory({ name, parentId: null, groupName: null, isAnnual: false, annualMonth: null }).then(async (c) => {
    if (Object.keys(set).length) await db.update(categories).set(set).where(eq(categories.id, c.id));
    return c;
  });
const bucket = async (name: string) => (await db.insert(savingsBuckets).values({ name }).returning())[0];
const expense = async (id: number) => (await db.query.expenseEntries.findFirst({ where: eq(expenseEntries.id, id) }))!;
const income = async (id: number) => (await db.query.incomeTransactions.findFirst({ where: eq(incomeTransactions.id, id) }))!;
const paid = async (categoryId: number) => (await db.query.categoryEntries.findFirst({ where: eq(categoryEntries.categoryId, categoryId) }))?.paid ?? false;
const ledger = () => db.select().from(debtLedgerEntries);
const deposits = () => db.select().from(savingsEntries);
const anchors = () => db.select().from(payPeriodAnchors);
const toCategory = (id: number, categoryId: number) => reclassifyEntries([{ kind: "expense", id }], { kind: "expense", categoryId });
const log = (categoryId: number, entryDate = "2026-09-10", extra: Partial<Parameters<typeof logExpense>[0]> = {}) =>
  logExpense({ categoryId, amountPence: 1000, entryDate, ...extra });
const logIncome = (incomeSourceId: number, entryDate = "2026-09-28", extra: { debtPersonId?: number; provisional?: boolean; year?: number; month?: number } = {}) =>
  logIncomeTransaction({ incomeSourceId, amountPence: 5000, entryDate, year: 2026, month: 9, ...extra });

async function bankExpense(categoryId: number, payeeRaw = "TESCO STORES") {
  const [account] = await db.insert(bankAccounts).values({ provider: "csv", institutionId: "csv", requisitionId: "csv", externalAccountId: payeeRaw, displayName: "Bank", consentExpiresAt: new Date(Date.now() + 9e9) }).returning();
  const [row] = await db.insert(importedTransactions).values({ bankAccountId: account.id, importedId: payeeRaw, amountPence: -1000, bookingDate: "2026-09-10", payeeRaw }).returning();
  await categorizeTransaction(row.id, { categoryId });
  return (await db.query.expenseEntries.findFirst({ where: eq(expenseEntries.importedTransactionId, row.id) }))!;
}

describe("changing an expense's category", () => {
  it("keeps date, amount, note and bank link, and moves the paid tick", async () => {
    const food = await cat("Food");
    const home = await cat("Home");
    const entry = await bankExpense(food.id);
    await toCategory(entry.id, home.id);
    expect(await expense(entry.id)).toMatchObject({ categoryId: home.id, entryDate: entry.entryDate, amountPence: 1000, note: entry.note, importedTransactionId: entry.importedTransactionId, month: 9 });
    expect(await paid(food.id)).toBe(false);
    expect(await paid(home.id)).toBe(true);
  });

  it("leaves the old cell paid while another expense is still in it", async () => {
    const food = await cat("Food");
    const home = await cat("Home");
    const a = await log(food.id);
    await log(food.id);
    await toCategory(a.id, home.id);
    expect(await paid(food.id)).toBe(true);
  });

  it("swaps tags that came from the old category's links for the new one's", async () => {
    const sam = await addPerson("Sam");
    const kim = await addPerson("Kim");
    const trip = await bucket("Trip");
    const car = await bucket("Car");
    const a = await cat("A", { linkedDebtPersonId: sam.id, linkedBucketId: trip.id, sharedToHousehold: true });
    const b = await cat("B", { linkedDebtPersonId: kim.id, linkedBucketId: car.id });
    const entry = await log(a.id);
    await toCategory(entry.id, b.id);
    expect(await expense(entry.id)).toMatchObject({ debtPersonId: kim.id, sharedToHousehold: false });
    expect(await ledger()).toMatchObject([{ personId: kim.id, expenseEntryId: entry.id, direction: "repayment", amountPence: 1000 }]);
    expect(await deposits()).toMatchObject([{ bucketId: car.id, expenseEntryId: entry.id, direction: "deposit" }]);
  });

  it("removes default tags when the new category has none, and adds the new defaults to an untagged entry", async () => {
    const sam = await addPerson("Sam");
    const trip = await bucket("Trip");
    const linked = await cat("Linked", { linkedDebtPersonId: sam.id, linkedBucketId: trip.id });
    const plain = await cat("Plain");
    const entry = await log(linked.id);
    await toCategory(entry.id, plain.id);
    expect((await expense(entry.id)).debtPersonId).toBeNull();
    expect(await ledger()).toEqual([]);
    expect(await deposits()).toEqual([]);
    await toCategory(entry.id, linked.id);
    expect((await expense(entry.id)).debtPersonId).toBe(sam.id);
    expect(await ledger()).toHaveLength(1);
    expect(await deposits()).toHaveLength(1);
  });

  it("keeps tags chosen or removed by hand", async () => {
    const sam = await addPerson("Sam");
    const kim = await addPerson("Kim");
    const trip = await bucket("Trip");
    const car = await bucket("Car");
    const a = await cat("A", { linkedDebtPersonId: sam.id, linkedBucketId: trip.id });
    const b = await cat("B", { linkedDebtPersonId: sam.id, linkedBucketId: car.id });
    const plain = await cat("Plain");
    const hand = await log(plain.id, "2026-09-10", { debtPersonId: kim.id, bucketId: car.id });
    await toCategory(hand.id, a.id);
    expect((await expense(hand.id)).debtPersonId).toBe(kim.id);
    expect(await deposits()).toMatchObject([{ bucketId: car.id }]);
    const removed = await log(a.id, "2026-09-11", { debtPersonId: null, bucketId: null });
    await toCategory(removed.id, b.id);
    expect((await expense(removed.id)).debtPersonId).toBeNull();
    expect((await deposits()).filter((d) => d.expenseEntryId === removed.id)).toEqual([]);
  });

  it("advances a bill on the new category for a settled expense only", async () => {
    const food = await cat("Food");
    const rent = await cat("Rent");
    await db.insert(bills).values({ name: "Rent", amountPence: 1000, cadence: "monthly", nextDueDate: "2026-09-01", categoryId: rent.id });
    const draft = await log(food.id, "2026-09-10", { provisional: true });
    expect((await toCategory(draft.id, rent.id)).billsAdvanced).toEqual([]);
    const settled = await log(food.id);
    expect((await toCategory(settled.id, rent.id)).billsAdvanced).toEqual([{ name: "Rent", from: "2026-09-01", to: "2026-10-01" }]);
  });

  it("refuses an archived or missing category, a missing entry, and too many", async () => {
    const food = await cat("Food");
    const old = await cat("Old", { archivedAt: new Date() });
    const entry = await log(food.id);
    await expect(toCategory(entry.id, old.id)).rejects.toThrow(/isn't available/);
    await expect(toCategory(entry.id, 9999)).rejects.toThrow(/isn't available/);
    await expect(toCategory(9999, food.id)).rejects.toThrow(/no longer exists/);
    await expect(reclassifyEntries([], { kind: "expense", categoryId: food.id })).rejects.toThrow(/at least one/);
    await expect(reclassifyEntries(Array.from({ length: MAX_RECLASSIFY + 1 }, (_, id) => ({ kind: "expense" as const, id })), { kind: "expense", categoryId: food.id })).rejects.toThrow(/at most/);
  });

  it("moves many at once, counts the ones already there, and is all or nothing", async () => {
    const food = await cat("Food");
    const home = await cat("Home");
    const a = await log(food.id);
    const b = await log(home.id);
    const res = await reclassifyEntries([{ kind: "expense", id: a.id }, { kind: "expense", id: b.id }, { kind: "expense", id: a.id }], { kind: "expense", categoryId: home.id });
    expect(res).toMatchObject({ unchanged: 1, changes: [{ before: { label: "Food" }, after: { label: "Home" } }] });
    await expect(reclassifyEntries([{ kind: "expense", id: a.id }, { kind: "expense", id: 9999 }], { kind: "expense", categoryId: food.id })).rejects.toThrow();
    expect((await expense(a.id)).categoryId).toBe(home.id);
  });
});

describe("the preview", () => {
  it("reports exactly what would happen and saves nothing", async () => {
    const sam = await addPerson("Sam");
    const food = await cat("Food");
    const owed = await cat("Owed", { linkedDebtPersonId: sam.id });
    const entry = await log(food.id);
    const res = await previewReclassify([{ kind: "expense", id: entry.id }], { kind: "expense", categoryId: owed.id });
    expect(describeChange(res.changes[0])).toEqual(["Food → Owed", "Debt repayment to: Sam"]);
    expect((await expense(entry.id)).categoryId).toBe(food.id);
    expect(await ledger()).toEqual([]);
    expect(await paid(owed.id)).toBe(false);
  });

  it("does not keep a person typed into it", async () => {
    const pay = await addIncomeSource("Other");
    const loans = await addIncomeSource("Loans");
    await setIncomeSourceRequiresDebtPerson(loans.id, true);
    const entry = await logIncome(pay.id);
    const res = await previewReclassify([{ kind: "income", id: entry.id }], { kind: "income", incomeSourceId: loans.id, newPersonName: "Zed" });
    expect(res.changes[0].after.debt).toBe("Zed");
    expect(await db.select().from(people)).toEqual([]);
    expect(await ledger()).toEqual([]);
  });
});

describe("changing an income source", () => {
  it("asks who the money is from when the new source needs it, then records the loan", async () => {
    const other = await addIncomeSource("Other");
    const loans = await addIncomeSource("Loans");
    await setIncomeSourceRequiresDebtPerson(loans.id, true);
    const entry = await logIncome(other.id);
    const move = (extra: object) => reclassifyEntries([{ kind: "income", id: entry.id }], { kind: "income", incomeSourceId: loans.id, ...extra });
    await expect(move({})).rejects.toThrow(/who the money is from/);
    expect((await income(entry.id)).incomeSourceId).toBe(other.id);
    const bob = await addPerson("Bob");
    expect((await move({ debtPersonId: bob.id })).debtPersonId).toBe(bob.id);
    expect(await ledger()).toMatchObject([{ personId: bob.id, direction: "loan", incomeTransactionId: entry.id }]);
  });

  it("keeps the month between ordinary sources", async () => {
    const a = await addIncomeSource("A");
    const b = await addIncomeSource("B");
    const entry = await logIncome(a.id, "2026-09-28", { month: 10 });
    await reclassifyEntries([{ kind: "income", id: entry.id }], { kind: "income", incomeSourceId: b.id });
    expect((await income(entry.id)).month).toBe(10);
  });

  async function pay() {
    const wages = await addIncomeSource("Wages");
    const gift = await addIncomeSource("Gift");
    await setPayAnchorSource(wages.id);
    const food = await cat("Food");
    return { wages, gift, food };
  }

  it("into the pay source: sets a boundary and moves later expenses into the funded month", async () => {
    const { wages, gift, food } = await pay();
    const spent = await log(food.id, "2026-09-29");
    const entry = await logIncome(gift.id);
    const res = await reclassifyEntries([{ kind: "income", id: entry.id }], { kind: "income", incomeSourceId: wages.id });
    expect(await income(entry.id)).toMatchObject({ incomeSourceId: wages.id, month: 10 });
    expect((await expense(spent.id)).month).toBe(10);
    expect(await anchors()).toMatchObject([{ incomeSourceId: wages.id, receivedDate: "2026-09-28", month: 10 }]);
    expect(res.otherExpensesMoved).toBe(1);
    expect(describeSideEffects(res, String)[0]).toMatch(/1 other expense moves/);
  });

  it("out of the pay source: removes its boundary and moves those expenses back", async () => {
    const { wages, gift, food } = await pay();
    const entry = await logIncome(wages.id, "2026-09-28", { month: 10 });
    await claimAnchor(wages.id, "2026-09-28");
    const spent = await log(food.id, "2026-09-29");
    expect(spent.month).toBe(10);
    await reclassifyEntries([{ kind: "income", id: entry.id }], { kind: "income", incomeSourceId: gift.id });
    expect(await anchors()).toEqual([]);
    expect(await income(entry.id)).toMatchObject({ month: 9 });
    expect((await expense(spent.id)).month).toBe(9);
    expect(await paid(food.id)).toBe(true);
  });

  it("keeps the boundary while another pay deposit that day remains", async () => {
    const { wages, gift } = await pay();
    const first = await logIncome(wages.id, "2026-09-28", { month: 10 });
    await logIncome(wages.id, "2026-09-28", { month: 10 });
    await claimAnchor(wages.id, "2026-09-28");
    await reclassifyEntries([{ kind: "income", id: first.id }], { kind: "income", incomeSourceId: gift.id });
    expect(await anchors()).toHaveLength(1);
    expect((await income(first.id)).month).toBe(9);
  });

  it("keeps the month you picked when the pay flag has moved to another source", async () => {
    const { wages } = await pay();
    const newJob = await addIncomeSource("New job");
    const entry = await logIncome(wages.id, "2026-09-05", { month: 10 });
    await claimAnchor(wages.id, "2026-09-05", { year: 2026, month: 10 });
    await setPayAnchorSource(newJob.id);
    await reclassifyEntries([{ kind: "income", id: entry.id }], { kind: "income", incomeSourceId: newJob.id });
    expect(await anchors()).toMatchObject([{ incomeSourceId: newJob.id, month: 10 }]);
    expect((await income(entry.id)).month).toBe(10);
  });

  it("moving a pencilled-in deposit never takes a boundary away", async () => {
    const { wages, gift } = await pay();
    await claimAnchor(wages.id, "2026-09-28");
    const draft = await logIncome(wages.id, "2026-09-28", { provisional: true });
    await reclassifyEntries([{ kind: "income", id: draft.id }], { kind: "income", incomeSourceId: gift.id });
    expect(await anchors()).toHaveLength(1);
  });

  it("a pencilled-in deposit never sets a boundary", async () => {
    const { wages, gift } = await pay();
    const draft = await logIncome(gift.id, "2026-09-28", { provisional: true });
    await reclassifyEntries([{ kind: "income", id: draft.id }], { kind: "income", incomeSourceId: wages.id });
    expect(await anchors()).toEqual([]);
    expect((await income(draft.id)).month).toBe(9);
  });
});

describe("deleting a pay deposit", () => {
  async function wages() {
    const source = await addIncomeSource("Wages");
    await setPayAnchorSource(source.id);
    return { source, food: await cat("Food") };
  }

  it("removes its boundary and moves those expenses back", async () => {
    const { source, food } = await wages();
    const entry = await logIncome(source.id, "2026-09-28", { month: 10 });
    await claimAnchor(source.id, "2026-09-28");
    const spent = await log(food.id, "2026-09-29");
    expect(spent.month).toBe(10);
    await deleteIncomeTransaction(entry.id);
    expect(await anchors()).toEqual([]);
    expect((await expense(spent.id)).month).toBe(9);
  });

  it("keeps the boundary while another pay deposit that day remains", async () => {
    const { source } = await wages();
    const first = await logIncome(source.id, "2026-09-28", { month: 10 });
    await logIncome(source.id, "2026-09-28", { month: 10 });
    await claimAnchor(source.id, "2026-09-28");
    await deleteIncomeTransaction(first.id);
    expect(await anchors()).toHaveLength(1);
  });

  it("throwing away a pencilled-in guess leaves the boundary alone", async () => {
    const { source } = await wages();
    await claimAnchor(source.id, "2026-09-28");
    const draft = await logIncome(source.id, "2026-09-28", { provisional: true });
    await discardPencilledIncome(draft.id);
    expect(await anchors()).toHaveLength(1);
  });
});

describe("swapping money in and money out", () => {
  it("expense to income: the repayment, savings and paid tick go; the income arrives", async () => {
    const sam = await addPerson("Sam");
    const trip = await bucket("Trip");
    const food = await cat("Food", { linkedDebtPersonId: sam.id, linkedBucketId: trip.id });
    const gift = await addIncomeSource("Gift");
    const entry = await log(food.id, "2026-09-10", { note: "refund" });
    const res = await reclassifyEntries([{ kind: "expense", id: entry.id }], { kind: "income", incomeSourceId: gift.id });
    expect(await db.select().from(expenseEntries)).toEqual([]);
    expect(await ledger()).toEqual([]);
    expect(await deposits()).toEqual([]);
    expect(await paid(food.id)).toBe(false);
    expect(await db.select().from(incomeTransactions)).toMatchObject([{ amountPence: 1000, entryDate: "2026-09-10", note: "refund", month: 9 }]);
    expect(describeChange(res.changes[0])).toEqual(["Food → Gift", "Money out → money in", "Debt tag removed (Sam)", "Savings removed (Trip)"]);
  });

  it("income to expense: the loan goes, the category's defaults apply, and a pay boundary is removed", async () => {
    const wages = await addIncomeSource("Wages");
    await setPayAnchorSource(wages.id);
    const bob = await addPerson("Bob");
    const sam = await addPerson("Sam");
    const food = await cat("Food", { linkedDebtPersonId: sam.id });
    const entry = await logIncome(wages.id, "2026-09-28", { debtPersonId: bob.id, month: 10 });
    await claimAnchor(wages.id, "2026-09-28");
    await reclassifyEntries([{ kind: "income", id: entry.id }], { kind: "expense", categoryId: food.id });
    expect(await anchors()).toEqual([]);
    expect(await db.select().from(incomeTransactions)).toEqual([]);
    expect(await db.select().from(expenseEntries)).toMatchObject([{ categoryId: food.id, amountPence: 5000, month: 9, debtPersonId: sam.id }]);
    expect(await ledger()).toMatchObject([{ personId: sam.id, direction: "repayment" }]);
  });

  it("is refused for bank entries and pencilled-in ones, changing nothing", async () => {
    const food = await cat("Food");
    const gift = await addIncomeSource("Gift");
    const bank = await bankExpense(food.id);
    const draft = await log(food.id, "2026-09-12", { provisional: true });
    for (const id of [bank.id, draft.id]) {
      await expect(reclassifyEntries([{ kind: "expense", id }], { kind: "income", incomeSourceId: gift.id })).rejects.toThrow(/can't be swapped/);
    }
    expect(await db.select().from(expenseEntries)).toHaveLength(2);
    expect(await db.select().from(incomeSources)).toHaveLength(1);
  });
});

describe("rules after a move", () => {
  it("names the rule that would still file it the old way, and can point it at the new place", async () => {
    const food = await cat("Food");
    const home = await cat("Home");
    const sam = await addPerson("Sam");
    const rule = await addCategoryRule({ conditions: [{ field: "payee", operator: "contains", value: "tesco" }], targetType: "expense", categoryId: food.id, debtPersonId: sam.id });
    const entry = await bankExpense(food.id);
    const res = await toCategory(entry.id, home.id);
    expect(res.ruleConflicts).toEqual([{ ruleId: rule.id, conditions: 'payee contains "tesco"', currentTarget: "Food" }]);
    expect(res.ruleSeed).toBeNull();
    await pointRuleAt(rule.id, { kind: "expense", categoryId: home.id });
    expect(await db.select().from(categoryRules)).toMatchObject([{ categoryId: home.id, debtPersonId: sam.id, sortOrder: rule.sortOrder }]);
  });

  it("offers a new rule only when none covers one bank entry", async () => {
    const food = await cat("Food");
    const home = await cat("Home");
    const entry = await bankExpense(food.id);
    expect((await toCategory(entry.id, home.id)).ruleSeed).toEqual({ payeeRaw: "TESCO STORES", payeeClean: null, isIncome: false });
    await addCategoryRule({ conditions: [{ field: "payee", operator: "contains", value: "tesco" }], targetType: "expense", categoryId: food.id });
    expect(await toCategory(entry.id, food.id)).toMatchObject({ ruleSeed: null, ruleConflicts: [] });
    const hand = await log(food.id);
    expect(await toCategory(hand.id, home.id)).toMatchObject({ ruleSeed: null, ruleConflicts: [] });
  });
});
