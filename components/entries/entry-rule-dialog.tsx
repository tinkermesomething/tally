"use client";

import { useEffect, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { adviseRule, moveRule } from "@/app/review/reclassify-actions";
import type { EntryRow } from "@/lib/db/queries";
import type { EntryRuleAdvice } from "@/lib/db/reclassify";

/** The Logged tab's "Rule" action. Asks the server what a rule can do for this
 * entry's payee, then either hands over to the Rule window (nothing covers it
 * yet), or says a rule already does, or offers to point a rule that files it
 * somewhere else. `onMakeRule` gets the payee to start the Rule window from. */
export function EntryRuleDialog({
  entry,
  onClose,
  onMakeRule,
}: {
  entry: EntryRow;
  onClose: () => void;
  onMakeRule: (seed: Extract<EntryRuleAdvice, { status: "none" }>["seed"]) => void;
}) {
  const [advice, setAdvice] = useState<EntryRuleAdvice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fixed, setFixed] = useState(false);
  const [pending, startTransition] = useTransition();
  const targetName = entry.label;

  // One look per open (the parent mounts this fresh for each entry).
  useEffect(() => {
    let live = true;
    adviseRule({ kind: entry.kind, id: entry.id }).then((res) => {
      if (!live) return;
      if (!res.ok) return setError(res.error);
      // Nothing covers it: go straight to the Rule window, no extra click.
      if (res.data.status === "none") return onMakeRule(res.data.seed);
      setAdvice(res.data);
    });
    return () => {
      live = false;
    };
    // once per mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function point(ruleId: number) {
    setError(null);
    startTransition(async () => {
      const res = await moveRule(
        ruleId,
        entry.kind === "expense"
          ? { kind: "expense", categoryId: entry.targetId }
          : { kind: "income", incomeSourceId: entry.targetId, debtPersonId: entry.debtPersonId ?? undefined }
      );
      if (!res.ok) return setError(res.error);
      setFixed(true);
    });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="entry-rule-dialog">
        <DialogHeader>
          <DialogTitle>Rule for {targetName}</DialogTitle>
          <DialogDescription>
            {error
              ? "Couldn't check the rules."
              : !advice
                ? "Checking your rules…"
                : advice.status === "unavailable"
                  ? "This entry was typed by hand or pencilled in, so there is no bank payee to build a rule from."
                  : advice.status === "covered"
                    ? "A rule already files this payee here."
                    : fixed
                      ? `That rule now points to ${targetName}.`
                      : "A rule files this payee somewhere else, so the next import goes there."}
          </DialogDescription>
        </DialogHeader>
        {advice && (advice.status === "covered" || advice.status === "conflict") && (
          <p className="rounded-lg border border-border p-2 text-sm" data-testid="entry-rule-existing">
            If {advice.rule.conditions} → {fixed ? targetName : advice.rule.currentTarget}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-status-critical">
            {error}
          </p>
        )}
        <DialogFooter>
          {advice?.status === "conflict" && !fixed && (
            <Button variant="outline" disabled={pending} onClick={() => point(advice.rule.ruleId)}>
              Point to {targetName}
            </Button>
          )}
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
