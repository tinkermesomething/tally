import type { EntryRow, ExpenseEntryRow, IncomeTransactionRow } from "./db/queries";

/** The one place an expense or an income transaction becomes a ledger row
 * (the server builds the list with it, the client patches the list with it). */
export function expenseToEntryRow(e: ExpenseEntryRow): EntryRow {
  return {
    id: e.id,
    kind: "expense",
    targetId: e.categoryId,
    label: e.categoryName,
    year: e.year,
    month: e.month,
    amountPence: -e.amountPence,
    note: e.note,
    entryDate: e.entryDate,
    provisional: e.provisional,
    fromBank: e.importedTransactionId !== null,
    debtPersonId: e.debtPersonId,
    debtPersonName: e.debtPersonName,
    savingsBucketId: e.savingsBucketId,
    savingsBucketName: e.savingsBucketName,
    sharedToHousehold: e.sharedToHousehold,
    requiresDebtPerson: false,
  };
}

export function incomeToEntryRow(i: IncomeTransactionRow): EntryRow {
  return {
    id: i.id,
    kind: "income",
    targetId: i.incomeSourceId,
    label: i.sourceName,
    year: i.year,
    month: i.month,
    amountPence: i.amountPence,
    note: i.note,
    entryDate: i.entryDate,
    provisional: i.provisional,
    fromBank: i.importedTransactionId !== null,
    debtPersonId: i.debtPersonId,
    debtPersonName: i.debtPersonName,
    savingsBucketId: null,
    savingsBucketName: null,
    sharedToHousehold: false,
    requiresDebtPerson: i.requiresDebtPerson,
  };
}
