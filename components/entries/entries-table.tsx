"use client";

import { parsePounds } from "@/lib/money-input";
import { useMemo, useRef, useState, useTransition } from "react";
import { ChevronDown, Trash2, Zap } from "lucide-react";
import { editExpenseEntry, removeExpenseEntry, editIncomeTransaction, removeIncomeTransaction } from "@/app/grid/actions";
import { formatPence } from "@/lib/money";
import { formatDate } from "@/lib/date-format";
import { useAppSettings } from "@/components/providers/app-settings-provider";
import type { EntryRow, ExpenseEntryRow } from "@/lib/db/queries";
import { amountText, fuzzyScore } from "@/lib/fuzzy";
import { FIELD_COLOR } from "@/lib/field-colors";
import { EntryTagsControl } from "@/components/entries/entry-tags-control";
import { SplitExpenseDialog } from "@/components/entries/split-expense-dialog";
import { ReclassifyDialog, type ReclassifyLists } from "@/components/entries/reclassify-dialog";
import { EntryRuleDialog } from "@/components/entries/entry-rule-dialog";
import { RuleDialog, type RuleContext } from "@/components/review/rule-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { expenseToEntryRow } from "@/lib/entry-row";
import { cn } from "@/lib/utils";
import { useStateFrom } from "@/lib/hooks";

type Filter = "all" | "income" | "expense";

const keyOf = (r: EntryRow) => `${r.kind}-${r.id}`;

export function EntriesTable({
  entries,
  categories,
  incomeSources,
  people,
  buckets,
  accounts,
}: {
  entries: EntryRow[];
  buckets: { id: number; name: string }[];
  accounts: { id: number; name: string }[];
} & ReclassifyLists) {
  const { currency, dateFormat } = useAppSettings();
  // Moving entries changes names, months and tags on the server: take the fresh list.
  const [rows, setRows] = useStateFrom(entries, (list) => list);
  const [, startTransition] = useTransition();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [moving, setMoving] = useState<EntryRow[] | null>(null);
  const [ruleFor, setRuleFor] = useState<EntryRow | null>(null);
  const [ruleContext, setRuleContext] = useState<RuleContext | null>(null);
  const ruleCount = useRef(0);

  const filtered = useMemo(() => (filter === "all" ? rows : rows.filter((r) => r.kind === filter)), [rows, filter]);

  // Best matches first while searching; original order when not. Only this
  // period's loaded entries are searched.
  const shown = useMemo(() => {
    if (query.trim() === "") return filtered;
    return filtered
      .map((r, i) => ({ r, i, s: fuzzyScore(query, [r.label, r.note, amountText(r.amountPence), r.entryDate]) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || a.i - b.i)
      .map((x) => x.r);
  }, [filtered, query]);

  /** Returns the canonical "10.00"-formatted value to redisplay on a valid
   * edit, or null on invalid input - the input is uncontrolled (defaultValue
   * only applies once, at mount), so without this the box would keep
   * showing whatever raw text was typed ("10") forever instead of settling
   * on the formatted amount. Null tells the caller to revert instead. */
  function commitAmount(entry: EntryRow, raw: string): string | null {
    const pounds = (parsePounds(raw) ?? NaN);
    if (Number.isNaN(pounds) || pounds <= 0) return null;
    const signed = entry.kind === "income" ? Math.round(pounds * 100) : -Math.round(pounds * 100);
    setRows((rs) => rs.map((r) => (r.id === entry.id && r.kind === entry.kind ? { ...r, amountPence: signed } : r)));
    startTransition(async () => {
      if (entry.kind === "income") await editIncomeTransaction(entry.id, { pounds });
      else await editExpenseEntry(entry.id, { pounds });
    });
    return pounds.toFixed(2);
  }

  function commitNote(entry: EntryRow, note: string) {
    setRows((rs) => rs.map((r) => (r.id === entry.id && r.kind === entry.kind ? { ...r, note: note || null } : r)));
    startTransition(async () => {
      if (entry.kind === "income") await editIncomeTransaction(entry.id, { note });
      else await editExpenseEntry(entry.id, { note });
    });
  }

  function remove(entry: EntryRow) {
    setRows((rs) => rs.filter((r) => !(r.id === entry.id && r.kind === entry.kind)));
    startTransition(async () => {
      if (entry.kind === "income") await removeIncomeTransaction(entry.id);
      else await removeExpenseEntry(entry.id);
    });
  }

  // Bulk actions only touch ticked rows you can see.
  const chosen = shown.filter((r) => selected.has(keyOf(r)));
  const allChosen = shown.length > 0 && chosen.length === shown.length;

  function toggle(entry: EntryRow) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(keyOf(entry))) next.add(keyOf(entry));
      return next;
    });
  }

  /** The action already did the real work (and re-queried the new rows fully
   * joined) - this just mirrors that into local state, same as every other
   * mutation here, so the old entry vanishes and the new ones appear with no
   * page reload. */
  function handleSplit(original: EntryRow, created: ExpenseEntryRow[]) {
    setRows((rs) => [
      ...created.map(expenseToEntryRow),
      ...rs.filter((r) => !(r.id === original.id && r.kind === "expense")),
    ]);
  }

  const filterLabel: Record<Filter, string> = { all: "All", income: "Incoming", expense: "Outgoing" };

  // Outside the list: moving the last entry to another month empties the page
  // while the window still has something to say.
  const windows = (
    <>
      {moving && (
        <ReclassifyDialog
          entries={moving}
          categories={categories}
          incomeSources={incomeSources}
          people={people}
          onClose={(moved) => {
            setMoving(null);
            if (moved) setSelected(new Set());
          }}
          onMakeRule={(seed) => {
            setMoving(null);
            setSelected(new Set());
            setRuleContext({
              openId: ++ruleCount.current,
              transaction: seed,
              isIncome: seed.isIncome,
              initialCategoryId: seed.isIncome ? "" : String(seed.targetId),
              initialIncomeSourceId: seed.isIncome ? String(seed.targetId) : "",
              initialTagDebt: seed.debtPersonId !== null,
              initialPersonId: seed.debtPersonId === null ? "" : String(seed.debtPersonId),
            });
          }}
        />
      )}
      {ruleFor && (
        <EntryRuleDialog
          // a fresh look for every entry
          key={keyOf(ruleFor)}
          entry={ruleFor}
          categories={categories}
          incomeSources={incomeSources}
          people={people}
          buckets={buckets}
          accounts={accounts}
          onClose={() => setRuleFor(null)}
          onMakeRule={(seed) => {
            const entry = ruleFor;
            setRuleFor(null);
            setRuleContext({
              openId: ++ruleCount.current,
              transaction: seed,
              isIncome: seed.isIncome,
              initialCategoryId: seed.isIncome ? "" : String(entry.targetId),
              initialIncomeSourceId: seed.isIncome ? String(entry.targetId) : "",
              initialTagDebt: entry.debtPersonId !== null,
              initialPersonId: entry.debtPersonId === null ? "" : String(entry.debtPersonId),
              initialBucketId: entry.savingsBucketId === null ? undefined : String(entry.savingsBucketId),
            });
          }}
        />
      )}
      <RuleDialog context={ruleContext} onClose={() => setRuleContext(null)} categories={categories} incomeSources={incomeSources} people={people} buckets={buckets} accounts={accounts} />
    </>
  );

  if (rows.length === 0) {
    return (
      <>
        <p className="rounded-xl border border-border bg-card p-6 text-center text-sm text-muted-foreground">
          Nothing logged for this period.
        </p>
        {windows}
      </>
    );
  }

  return (
    <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search category, note, amount…"
        aria-label="Search entries"
        className="h-8 w-64 rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring"
      />
      <div className="flex items-center gap-1" role="group" aria-label="Filter by direction">
        {(["all", "income", "expense"] as const).map((f) => (
          <button
            key={f}
            type="button"
            aria-pressed={filter === f}
            onClick={() => setFilter(f)}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-xs",
              filter === f ? "border-foreground text-foreground" : "border-border text-muted-foreground hover:text-foreground"
            )}
          >
            {filterLabel[f]}
          </button>
        ))}
      </div>
      {(query.trim() !== "" || filter !== "all") && (
        <span className="text-xs text-muted-foreground" data-testid="entries-filter-count">
          Showing {shown.length} of {rows.length}
        </span>
      )}
    </div>
    {chosen.length > 0 && (
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-secondary px-3 py-2 text-sm">
        <span className="mr-auto">{chosen.length} selected</span>
        <Button size="sm" onClick={() => setMoving(chosen)}>
          Change category
        </Button>
        <Button size="sm" variant="outline" onClick={() => setSelected(new Set())}>
          Clear
        </Button>
      </div>
    )}
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border bg-muted text-left">
            <th className="w-8 px-3 py-2">
              <Checkbox checked={allChosen} onCheckedChange={() => setSelected(allChosen ? new Set() : new Set(shown.map(keyOf)))} aria-label="Select all entries" />
            </th>
            <th className={`px-3 py-2 font-medium ${FIELD_COLOR.date}`}>Date</th>
            <th className={`px-3 py-2 font-medium ${FIELD_COLOR.category}`}>Category / Source</th>
            <th className={`px-3 py-2 text-right font-medium ${FIELD_COLOR.amount}`}>Amount</th>
            <th className={`px-3 py-2 font-medium ${FIELD_COLOR.note}`}>Note</th>
            <th className="px-3 py-2 font-medium">Counts towards</th>
            <th className="w-8 px-2 py-2" />
          </tr>
        </thead>
        <tbody>
          {shown.length === 0 && (
            <tr>
              <td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">
                No entries match.
              </td>
            </tr>
          )}
          {shown.map((entry) => (
            <tr key={keyOf(entry)} className={`row-line border-t border-border ${entry.provisional ? "bg-muted/40" : ""}`}>
              <td className="px-3 py-2">
                <Checkbox checked={selected.has(keyOf(entry))} onCheckedChange={() => toggle(entry)} aria-label={`Select ${entry.label} on ${entry.entryDate}`} />
              </td>
              <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{formatDate(entry.entryDate, dateFormat)}</td>
              <td className="px-3 py-2 font-medium">
                <button
                  type="button"
                  onClick={() => setMoving([entry])}
                  title="Change where this is filed"
                  aria-label={`Change category for ${entry.label} on ${entry.entryDate}`}
                  className="-mx-1.5 inline-flex items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 text-left hover:border-input"
                >
                  {entry.label}
                  <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                </button>
                {entry.provisional && (
                  <span
                    className="ml-1.5 rounded-full border border-dashed border-muted-foreground/40 px-1.5 py-0.5 text-[0.65rem] font-normal text-muted-foreground"
                    title="Pencilled in from a pending bank transaction - not yet confirmed"
                  >
                    pencilled in
                  </span>
                )}
              </td>
              <td className={cn("px-3 py-2 text-right", entry.kind === "income" && "text-status-good")}>
                <input
                  defaultValue={(Math.abs(entry.amountPence) / 100).toFixed(2)}
                  inputMode="decimal"
                  onBlur={(e) => {
                    e.target.value = commitAmount(entry, e.target.value) ?? (Math.abs(entry.amountPence) / 100).toFixed(2);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                  className="w-20 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-right tabular-nums hover:border-input focus:border-input focus:bg-background focus:outline-none"
                  aria-label={`Amount for ${entry.label} on ${entry.entryDate}`}
                />
              </td>
              <td className="px-3 py-2">
                <input
                  defaultValue={entry.note ?? ""}
                  placeholder="Add a note…"
                  onBlur={(e) => commitNote(entry, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                  className="w-full rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-muted-foreground hover:border-input focus:border-input focus:bg-background focus:text-foreground focus:outline-none"
                  aria-label={`Note for ${entry.label} on ${entry.entryDate}`}
                />
              </td>
              <td className="px-3 py-2">
                <EntryTagsControl
                  entryId={entry.id}
                  kind={entry.kind}
                  requiresDebtPerson={entry.requiresDebtPerson}
                  label={`${entry.label} on ${entry.entryDate}`}
                  tags={entry}
                  onChanged={(next) => setRows((rs) => rs.map((r) => (r.id === entry.id && r.kind === entry.kind ? { ...r, ...next } : r)))}
                />
              </td>
              <td className="px-2 py-2 text-right">
                <div className="flex items-center justify-end gap-0.5">
                  {entry.fromBank && !entry.provisional && (
                    <button
                      type="button"
                      onClick={() => setRuleFor(entry)}
                      className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
                      title="Make a rule from this payee"
                      aria-label={`Rule for ${entry.label} on ${entry.entryDate}`}
                    >
                      <Zap className="size-3.5 text-chart-4" />
                    </button>
                  )}
                  {entry.kind === "expense" && !entry.provisional && (
                    <SplitExpenseDialog entry={entry} categories={categories} onSplit={(created) => handleSplit(entry, created)} />
                  )}
                  <button
                    type="button"
                    onClick={() => remove(entry)}
                    className="rounded p-1 text-muted-foreground hover:bg-status-critical/10 hover:text-status-critical"
                    title="Delete this entry"
                  >
                    <Trash2 className="size-3.5 text-status-critical" />
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-border bg-secondary font-medium">
            <td className="px-3 py-2" colSpan={3}>
              {filter === "all" ? "Net" : "Total"}
              {shown.length !== rows.length ? ` (${shown.length} of ${rows.length} shown)` : ""}
            </td>
            <td className="px-3 py-2 text-right tabular-nums">
              {formatPence(shown.reduce((sum, r) => sum + r.amountPence, 0), currency)}
            </td>
            <td colSpan={3} />
          </tr>
        </tfoot>
      </table>
    </div>
    {windows}
    </div>
  );
}
