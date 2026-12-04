import type { EntryChange, EntryState, ReclassifyResult } from "./db/reclassify";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const period = (s: EntryState) => `${MONTHS[s.month - 1]} ${s.year}`;

/** What a move does to one entry, one short line per thing that changes. */
export function describeChange({ before, after }: EntryChange): string[] {
  const lines = [`${before.label} → ${after.label}`];
  if (before.kind !== after.kind) lines.push(after.kind === "income" ? "Money out → money in" : "Money in → money out");
  if (period(before) !== period(after)) lines.push(`Budget month: ${period(before)} → ${period(after)}`);
  if (before.debt !== after.debt) {
    const word = after.kind === "income" ? "Loan from" : "Debt repayment to";
    lines.push(after.debt === null ? `Debt tag removed (${before.debt})` : `${word}: ${before.debt ? `${before.debt} → ` : ""}${after.debt}`);
  }
  if (before.savings !== after.savings) {
    lines.push(after.savings === null ? `Savings removed (${before.savings})` : `Savings: ${before.savings ? `${before.savings} → ` : ""}${after.savings}`);
  }
  if (before.shared !== after.shared) lines.push(after.shared ? "Now shared to the household" : "No longer shared to the household");
  return lines;
}

/** What a move does beyond the chosen entries. */
export function describeSideEffects(r: ReclassifyResult, date: (iso: string) => string): string[] {
  const lines: string[] = [];
  if (r.otherExpensesMoved > 0) {
    lines.push(`${r.otherExpensesMoved} other expense${r.otherExpensesMoved === 1 ? " moves" : "s move"} to a different budget month, because the pay date changes.`);
  }
  for (const b of r.billsAdvanced) lines.push(`Bill ${b.name}: next due ${date(b.from)} → ${date(b.to)}.`);
  if (r.unchanged > 0) lines.push(`${r.unchanged} already filed there.`);
  return lines;
}
