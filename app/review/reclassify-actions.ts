"use server";

import { revalidatePath } from "next/cache";
import { requireSession } from "@/lib/session";
import { toDataResult } from "@/lib/action-result";
import { reconcileHouseholdDataForUser } from "@/lib/db/household";
import { adviseRuleForEntry, pointRuleAt, previewReclassify, reclassifyEntries, type EntryRef, type ReclassifyTarget } from "@/lib/db/reclassify";

const id = (n: unknown): number => {
  if (!Number.isInteger(n)) throw new Error("That request isn't valid.");
  return n as number;
};

/** Server actions are public endpoints: rebuild the input from checked parts. */
function checked(entries: EntryRef[], target: ReclassifyTarget): [EntryRef[], ReclassifyTarget] {
  if (!Array.isArray(entries)) throw new Error("That request isn't valid.");
  const refs = entries.map((e): EntryRef => ({ kind: e?.kind === "income" ? "income" : "expense", id: id(e?.id) }));
  if (target?.kind === "expense") return [refs, { kind: "expense", categoryId: id(target.categoryId) }];
  return [
    refs,
    {
      kind: "income",
      incomeSourceId: id(target?.incomeSourceId),
      debtPersonId: target.debtPersonId === undefined ? undefined : id(target.debtPersonId),
      newPersonName: typeof target.newPersonName === "string" ? target.newPersonName.slice(0, 80) : undefined,
    },
  ];
}

/** What moving these entries would do. Changes nothing. */
export async function previewMove(entries: EntryRef[], target: ReclassifyTarget) {
  return requireSession(() => toDataResult(() => previewReclassify(...checked(entries, target))));
}

/** Whether a rule could file this logged entry's payee, and what it would start from. Changes nothing. */
export async function adviseRule(entry: EntryRef) {
  return requireSession(() => toDataResult(() => adviseRuleForEntry({ kind: entry?.kind === "income" ? "income" : "expense", id: id(entry?.id) })));
}

export async function moveEntries(entries: EntryRef[], target: ReclassifyTarget) {
  return requireSession((user) =>
    toDataResult(async () => {
      const result = await reclassifyEntries(...checked(entries, target));
      await reconcileHouseholdDataForUser(user.id);
      for (const path of ["/review", "/grid", "/debt", "/savings", "/bills", "/reports", "/household"]) revalidatePath(path);
      return result;
    })
  );
}

export async function moveRule(ruleId: number, target: { kind: "expense"; categoryId: number } | { kind: "income"; incomeSourceId: number; debtPersonId?: number }) {
  return requireSession(() =>
    toDataResult(async () => {
      await pointRuleAt(
        id(ruleId),
        target.kind === "expense"
          ? { kind: "expense", categoryId: id(target.categoryId) }
          : { kind: "income", incomeSourceId: id(target.incomeSourceId), debtPersonId: target.debtPersonId === undefined ? undefined : id(target.debtPersonId) }
      );
      revalidatePath("/settings");
      revalidatePath("/review");
    })
  );
}
