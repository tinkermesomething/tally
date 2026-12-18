import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { withTestDb } from "./helpers/db";
import { db } from "@/lib/db";
import { bankAccounts, expenseEntries, importedTransactions, incomeTransactions, savingsBuckets } from "@/lib/db/schema";
import { addCategory, addIncomeSource, logExpense, pencilInExpense } from "@/lib/db/queries";
import { addPerson } from "@/lib/db/debt";
import { addCategoryRule, updateCategoryRule, categorizeTransaction, categorizeTransactionAsIncome, getPossibleDuplicateDetails, getPossibleIncomeDuplicateDetails } from "@/lib/db/bank-sync";
import { adviseRuleForEntry, pointRuleAt } from "@/lib/db/reclassify";

withTestDb();

const cat = (name: string) => addCategory({ name, parentId: null, groupName: null, isAnnual: false, annualMonth: null });
const payee = (value: string) => [{ field: "payee" as const, operator: "contains" as const, value }];

async function account(name = "Bank") {
  const [a] = await db.insert(bankAccounts).values({ provider: "csv", institutionId: "csv", requisitionId: "csv", externalAccountId: name, displayName: name, consentExpiresAt: new Date(Date.now() + 9e9) }).returning();
  return a;
}
async function bankExpense(categoryId: number, payeeRaw = "TESCO STORES", bankAccountId?: number) {
  const acc = bankAccountId ?? (await account(payeeRaw)).id;
  const [row] = await db.insert(importedTransactions).values({ bankAccountId: acc, importedId: payeeRaw, amountPence: -1000, bookingDate: "2026-09-10", payeeRaw }).returning();
  await categorizeTransaction(row.id, { categoryId });
  return (await db.query.expenseEntries.findFirst({ where: eq(expenseEntries.importedTransactionId, row.id) }))!;
}
async function bankIncome(incomeSourceId: number, payeeRaw = "ACME PAYROLL") {
  const acc = await account(payeeRaw);
  const [row] = await db.insert(importedTransactions).values({ bankAccountId: acc.id, importedId: payeeRaw, amountPence: 250000, bookingDate: "2026-09-28", payeeRaw }).returning();
  await categorizeTransactionAsIncome(row.id, { incomeSourceId });
  return (await db.query.incomeTransactions.findFirst({ where: eq(incomeTransactions.importedTransactionId, row.id) }))!;
}

describe("rule advice for a logged entry", () => {
  it("offers a new rule, starting from the bank payee, when nothing covers it", async () => {
    const food = await cat("Food");
    const entry = await bankExpense(food.id);
    expect(await adviseRuleForEntry({ kind: "expense", id: entry.id })).toEqual({ status: "none", seed: { payeeRaw: "TESCO STORES", payeeClean: null, isIncome: false } });
  });

  it("says a rule already covers it when that rule files it under the same category", async () => {
    const food = await cat("Food");
    const rule = await addCategoryRule({ conditions: payee("tesco"), targetType: "expense", categoryId: food.id });
    const entry = await bankExpense(food.id);
    expect(await adviseRuleForEntry({ kind: "expense", id: entry.id })).toMatchObject({ status: "covered", rule: { ruleId: rule.id, conditions: 'payee contains "tesco"', currentTarget: "Food" } });
  });

  it("flags a rule that files it elsewhere, and is covered once pointed here", async () => {
    const food = await cat("Food");
    const home = await cat("Home");
    const rule = await addCategoryRule({ conditions: payee("tesco"), targetType: "expense", categoryId: food.id });
    const entry = await bankExpense(home.id);
    expect(await adviseRuleForEntry({ kind: "expense", id: entry.id })).toMatchObject({ status: "conflict", rule: { ruleId: rule.id, currentTarget: "Food" } });
    await pointRuleAt(rule.id, { kind: "expense", categoryId: home.id });
    expect(await adviseRuleForEntry({ kind: "expense", id: entry.id })).toMatchObject({ status: "covered" });
  });

  it("uses the first matching rule, as an import would", async () => {
    const food = await cat("Food");
    const home = await cat("Home");
    await addCategoryRule({ conditions: payee("tesco"), targetType: "expense", categoryId: home.id });
    await addCategoryRule({ conditions: payee("tesco stores"), targetType: "expense", categoryId: food.id });
    const entry = await bankExpense(food.id);
    expect(await adviseRuleForEntry({ kind: "expense", id: entry.id })).toMatchObject({ status: "conflict", rule: { currentTarget: "Home" } });
  });

  it("treats an ignore rule as a rule that files it elsewhere", async () => {
    const food = await cat("Food");
    await addCategoryRule({ conditions: payee("tesco"), targetType: "ignore" });
    const entry = await bankExpense(food.id);
    expect(await adviseRuleForEntry({ kind: "expense", id: entry.id })).toMatchObject({ status: "conflict", rule: { currentTarget: "Ignore" } });
  });

  it("matches an account condition against the entry's own bank account", async () => {
    const food = await cat("Food");
    const mine = await account("Mine");
    const other = await account("Other");
    await addCategoryRule({ conditions: [...payee("tesco"), { field: "account", operator: "is", value: String(other.id) }], targetType: "expense", categoryId: food.id });
    const entry = await bankExpense(food.id, "TESCO STORES", mine.id);
    expect(await adviseRuleForEntry({ kind: "expense", id: entry.id })).toMatchObject({ status: "none" });
  });

  it("covers money in the same way", async () => {
    const salary = await addIncomeSource("Salary");
    const other = await addIncomeSource("Other");
    const entry = await bankIncome(salary.id);
    expect(await adviseRuleForEntry({ kind: "income", id: entry.id })).toEqual({ status: "none", seed: { payeeRaw: "ACME PAYROLL", payeeClean: null, isIncome: true } });
    const rule = await addCategoryRule({ conditions: payee("acme"), targetType: "income", incomeSourceId: other.id });
    expect(await adviseRuleForEntry({ kind: "income", id: entry.id })).toMatchObject({ status: "conflict", rule: { ruleId: rule.id, currentTarget: "Other" } });
    await pointRuleAt(rule.id, { kind: "income", incomeSourceId: salary.id });
    expect(await adviseRuleForEntry({ kind: "income", id: entry.id })).toMatchObject({ status: "covered" });
  });

  it("has nothing to build from for a hand-typed or pencilled-in entry", async () => {
    const food = await cat("Food");
    const hand = await logExpense({ categoryId: food.id, amountPence: 500, entryDate: "2026-09-10" });
    const draft = await pencilInExpense({ categoryId: food.id, amountPence: 500, entryDate: "2026-09-10", note: "TESCO" });
    expect(await adviseRuleForEntry({ kind: "expense", id: hand.id })).toEqual({ status: "unavailable" });
    expect(await adviseRuleForEntry({ kind: "expense", id: draft.id })).toEqual({ status: "unavailable" });
  });

  it("fails loudly for an entry that is gone", async () => {
    await expect(adviseRuleForEntry({ kind: "expense", id: 999 })).rejects.toThrow("no longer exists");
    await expect(adviseRuleForEntry({ kind: "income", id: 999 })).rejects.toThrow("no longer exists");
  });
});

describe("what a pencilled-in match hands the Rule window", () => {
  it("carries the guess's category, person and savings bucket", async () => {
    const food = await cat("Food");
    const sam = await addPerson("Sam");
    const [trip] = await db.insert(savingsBuckets).values({ name: "Trip" }).returning();
    const draft = await pencilInExpense({ categoryId: food.id, amountPence: 500, entryDate: "2026-09-10", note: "TESCO", debtPersonId: sam.id, bucketId: trip.id });
    expect(await getPossibleDuplicateDetails(draft.id)).toMatchObject({ id: draft.id, categoryId: food.id, categoryName: "Food", debtPersonId: sam.id, savingsBucketId: trip.id, provisional: true });
  });

  it("gives null tags for an untagged guess, and the source for money in", async () => {
    const food = await cat("Food");
    const draft = await pencilInExpense({ categoryId: food.id, amountPence: 500, entryDate: "2026-09-10" });
    expect(await getPossibleDuplicateDetails(draft.id)).toMatchObject({ debtPersonId: null, savingsBucketId: null });
    const salary = await addIncomeSource("Salary");
    const entry = await bankIncome(salary.id);
    expect(await getPossibleIncomeDuplicateDetails(entry.id)).toMatchObject({ incomeSourceId: salary.id, sourceName: "Salary", debtPersonId: null });
  });
});

describe("the editable form of the rule in the advice", () => {
  it("carries the fields the edit form starts from, amounts in pounds", async () => {
    const food = await cat("Food");
    const acc = await account("Joint");
    const rule = await addCategoryRule({
      conditions: [
        { field: "payee", operator: "contains", value: "tesco" },
        { field: "amount", operator: "lt", value: "2000" },
        { field: "account", operator: "is", value: String(acc.id) },
      ],
      targetType: "expense",
      categoryId: food.id,
    });
    const entry = await bankExpense(food.id, "TESCO STORES", acc.id);
    const advice = await adviseRuleForEntry({ kind: "expense", id: entry.id });
    expect(advice).toMatchObject({
      status: "covered",
      rule: {
        editable: {
          id: rule.id,
          conditions: [
            { field: "payee", operator: "contains", value: "tesco" },
            { field: "amount", operator: "lt", value: "20.00" },
            { field: "account", operator: "is", value: String(acc.id) },
          ],
          targetType: "expense",
          categoryId: food.id,
          incomeSourceId: null,
          debtPersonId: null,
          savingsBucketId: null,
        },
      },
    });
  });

  it("follows an edit: a rule changed to miss the payee gives no advice, one changed to hit gives conflict", async () => {
    const food = await cat("Food");
    const home = await cat("Home");
    const rule = await addCategoryRule({ conditions: payee("tesco"), targetType: "expense", categoryId: food.id });
    const entry = await bankExpense(food.id);
    expect(await adviseRuleForEntry({ kind: "expense", id: entry.id })).toMatchObject({ status: "covered" });
    await updateCategoryRule(rule.id, { conditions: payee("tesco"), targetType: "expense", categoryId: home.id });
    expect(await adviseRuleForEntry({ kind: "expense", id: entry.id })).toMatchObject({ status: "conflict", rule: { currentTarget: "Home", editable: { categoryId: home.id } } });
    await updateCategoryRule(rule.id, { conditions: payee("asda"), targetType: "expense", categoryId: home.id });
    expect(await adviseRuleForEntry({ kind: "expense", id: entry.id })).toMatchObject({ status: "none" });
  });

  it("carries an income rule's source", async () => {
    const salary = await addIncomeSource("Salary");
    await addCategoryRule({ conditions: payee("acme"), targetType: "income", incomeSourceId: salary.id });
    const entry = await bankIncome(salary.id);
    expect(await adviseRuleForEntry({ kind: "income", id: entry.id })).toMatchObject({ status: "covered", rule: { editable: { targetType: "income", incomeSourceId: salary.id, categoryId: null } } });
  });
});
