"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { OptionPicker } from "@/components/review/option-picker";
import { NEW_PERSON, PersonPickerField, usePersonSelection } from "@/components/grid/person-picker";
import { useAppSettings } from "@/components/providers/app-settings-provider";
import { createCategoryForReview, createIncomeSourceForReview } from "@/app/review/actions";
import { moveEntries, moveRule, previewMove } from "@/app/review/reclassify-actions";
import type { EntryKind, ReclassifyResult, ReclassifyTarget, RuleConflict } from "@/lib/db/reclassify";
import type { EntryRow } from "@/lib/db/queries";
import { describeChange, describeSideEffects } from "@/lib/reclassify-summary";
import { formatDate } from "@/lib/date-format";
import { formatPence } from "@/lib/money";
import { cn } from "@/lib/utils";

const SHOWN = 20;

export type ReclassifyLists = {
  categories: { id: number; name: string }[];
  incomeSources: { id: number; name: string; requiresDebtPerson: boolean }[];
  people: { id: number; name: string }[];
};

type Seed = NonNullable<ReclassifyResult["ruleSeed"]> & { targetId: number; debtPersonId: number | null };

/** Which kinds every chosen entry can end up as. A bank or file entry (and a
 * pencilled-in one) keeps its direction; a hand-typed one can swap. */
function allowedKinds(entries: EntryRow[]): EntryKind[] {
  return (["expense", "income"] as const).filter((kind) => entries.every((e) => e.kind === kind || (!e.fromBank && !e.provisional)));
}

/** Moves the chosen logged entries to another category or income source. Shows
 * what will change before anything is saved, then offers to fix the rule that
 * would file the next one the old way. */
export function ReclassifyDialog({
  entries,
  onClose,
  onMakeRule,
  ...lists
}: { entries: EntryRow[]; onClose: (moved: boolean) => void; onMakeRule: (seed: Seed) => void } & ReclassifyLists) {
  const { categories, incomeSources, people } = lists;
  const { currency, dateFormat } = useAppSettings();
  const kinds = allowedKinds(entries);
  const [kind, setKind] = useState<EntryKind>(() => (kinds.includes(entries[0].kind) ? entries[0].kind : (kinds[0] ?? "expense")));
  const [targetId, setTargetId] = useState("");
  const { personId, setPersonId, newPersonName, setNewPersonName } = usePersonSelection();
  const [preview, setPreview] = useState<ReclassifyResult | null>(null);
  const [done, setDone] = useState<ReclassifyResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();
  const request = useRef(0);

  const source = kind === "income" ? incomeSources.find((s) => String(s.id) === targetId) : undefined;
  const needsPerson = !!source?.requiresDebtPerson && entries.some((e) => e.debtPersonId === null || e.kind !== "income");
  const personReady = !needsPerson || (personId === NEW_PERSON ? newPersonName.trim() !== "" : personId !== "");

  let target: ReclassifyTarget | null = null;
  if (targetId && personReady) {
    const id = parseInt(targetId, 10);
    target =
      kind === "expense"
        ? { kind, categoryId: id }
        : {
            kind,
            incomeSourceId: id,
            ...(needsPerson ? (personId === NEW_PERSON ? { newPersonName } : { debtPersonId: parseInt(personId, 10) }) : {}),
          };
  }
  const targetKey = JSON.stringify(target);
  const refs = entries.map((e) => ({ kind: e.kind, id: e.id }));

  useEffect(() => {
    const mine = ++request.current;
    setPreview(null);
    setError(null);
    if (!target) return;
    const wait = setTimeout(async () => {
      const res = await previewMove(refs, target);
      if (mine !== request.current) return; // a newer choice is on its way
      if (res.ok) setPreview(res.data);
      else setError(res.error);
    }, 250);
    return () => clearTimeout(wait);
    // the chosen entries are fixed while the window is open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  function save() {
    if (!target) return;
    const chosen = target;
    startSaving(async () => {
      const res = await moveEntries(refs, chosen);
      if (!res.ok) return setError(res.error);
      if (res.data.ruleConflicts.length === 0 && !res.data.ruleSeed) return onClose(true);
      setDone(res.data);
    });
  }

  const one = entries.length === 1 ? entries[0] : null;
  const noun = `${entries.length} entr${entries.length === 1 ? "y" : "ies"}`;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose(done !== null)}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-xl">
        {done ? (
          <RuleFollowUp
            result={done}
            kind={kind}
            targetId={parseInt(targetId, 10)}
            targetName={(kind === "expense" ? categories : incomeSources).find((o) => String(o.id) === targetId)?.name ?? "the new place"}
            onMakeRule={onMakeRule}
            onDone={() => onClose(true)}
          />
        ) : (
          <div className="space-y-4">
            <DialogHeader>
              <DialogTitle>{one ? "Change where this is filed" : `Change where ${noun} are filed`}</DialogTitle>
              <DialogDescription>
                {one
                  ? `${formatDate(one.entryDate, dateFormat)} · ${one.label} · ${formatPence(Math.abs(one.amountPence), currency)}. The date and amount stay as they are.`
                  : "Dates and amounts stay as they are."}
              </DialogDescription>
            </DialogHeader>

            {kinds.length === 0 ? (
              <p className="text-sm text-status-critical">
                Your selection has both money in and money out from your bank. Select only one of the two.
              </p>
            ) : (
              <>
                {kinds.length === 2 && (
                  <div role="group" aria-label="Money direction" className="flex items-center gap-1">
                    {kinds.map((k) => (
                      <button
                        key={k}
                        type="button"
                        aria-pressed={kind === k}
                        onClick={() => {
                          setKind(k);
                          setTargetId("");
                        }}
                        className={cn("rounded-full border px-2.5 py-0.5 text-xs", kind === k ? "border-foreground" : "border-border text-muted-foreground")}
                      >
                        {k === "expense" ? "Money out (category)" : "Money in (income source)"}
                      </button>
                    ))}
                  </div>
                )}
                {kind === "expense" ? (
                  <OptionPicker key="expense" options={categories} value={targetId} onChange={setTargetId} placeholder="Choose a category" newLabel="+ New category…" newPlaceholder="Category name" create={createCategoryForReview} />
                ) : (
                  <OptionPicker key="income" options={incomeSources} value={targetId} onChange={setTargetId} placeholder="Choose a source" newLabel="+ New income source…" newPlaceholder="Source name" create={createIncomeSourceForReview} />
                )}
                {needsPerson && (
                  <PersonPickerField idPrefix="reclassify" label="Who is the money from?" placeholder="Choose who" people={people} personId={personId} onPersonIdChange={setPersonId} newPersonName={newPersonName} onNewPersonNameChange={setNewPersonName} />
                )}
              </>
            )}

            {preview && (
              <div className="space-y-2 rounded-lg border border-border p-3 text-sm" data-testid="reclassify-preview">
                {preview.changes.length === 0 && <p className="text-muted-foreground">Nothing to change.</p>}
                <ul className="space-y-1.5">
                  {preview.changes.slice(0, SHOWN).map((c, i) => (
                    <li key={i}>
                      {!one && (
                        <span className="text-muted-foreground">
                          {formatDate(c.entryDate, dateFormat)} · {formatPence(c.amountPence, currency)} ·{" "}
                        </span>
                      )}
                      {describeChange(c).join(" · ")}
                    </li>
                  ))}
                </ul>
                {preview.changes.length > SHOWN && <p className="text-muted-foreground">…and {preview.changes.length - SHOWN} more.</p>}
                {describeSideEffects(preview, (d) => formatDate(d, dateFormat)).map((line) => (
                  <p key={line} className="text-muted-foreground">
                    {line}
                  </p>
                ))}
              </div>
            )}

            {error && (
              <p role="alert" className="text-sm text-status-critical">
                {error}
              </p>
            )}

            <DialogFooter>
              <Button variant="outline" onClick={() => onClose(false)}>
                Cancel
              </Button>
              <Button onClick={save} disabled={saving || !preview || preview.changes.length === 0}>
                {saving ? "Saving…" : preview ? `Move ${preview.changes.length} entr${preview.changes.length === 1 ? "y" : "ies"}` : "Move"}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** After a move: the rules that would still file the same payee the old way,
 * or the offer to make one. Nothing changes without a click. */
function RuleFollowUp({
  result,
  kind,
  targetId,
  targetName,
  onMakeRule,
  onDone,
}: {
  result: ReclassifyResult;
  kind: EntryKind;
  targetId: number;
  targetName: string;
  onMakeRule: (seed: Seed) => void;
  onDone: () => void;
}) {
  const [moved, setMoved] = useState<Set<number>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const seed = result.ruleSeed;

  function point(rule: RuleConflict) {
    setError(null);
    startTransition(async () => {
      const res = await moveRule(rule.ruleId, kind === "expense" ? { kind, categoryId: targetId } : { kind, incomeSourceId: targetId, debtPersonId: result.debtPersonId ?? undefined });
      if (!res.ok) return setError(res.error);
      setMoved((prev) => new Set(prev).add(rule.ruleId));
    });
  }

  return (
    <div className="space-y-4" data-testid="reclassify-rules">
      <DialogHeader>
        <DialogTitle>
          Moved {result.changes.length} entr{result.changes.length === 1 ? "y" : "ies"} to {targetName}
        </DialogTitle>
        <DialogDescription>
          {result.ruleConflicts.length > 0 ? "A rule would still file the next import the old way." : "No rule covers this payee yet."}
        </DialogDescription>
      </DialogHeader>
      <ul className="space-y-2">
        {result.ruleConflicts.map((rule) => (
          <li key={rule.ruleId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-2 text-sm">
            <span>
              If {rule.conditions} → {rule.currentTarget}
            </span>
            {moved.has(rule.ruleId) ? (
              <span className="text-xs text-status-good">Now points to {targetName}</span>
            ) : (
              <Button size="xs" variant="outline" disabled={pending} onClick={() => point(rule)}>
                Point to {targetName}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-sm text-status-critical">
          {error}
        </p>
      )}
      <DialogFooter>
        {seed && (
          <Button variant="outline" onClick={() => onMakeRule({ ...seed, targetId, debtPersonId: result.debtPersonId })}>
            Make a rule…
          </Button>
        )}
        <Button onClick={onDone}>Done</Button>
      </DialogFooter>
    </div>
  );
}
