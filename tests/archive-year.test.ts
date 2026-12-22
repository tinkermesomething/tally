import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { withTestDb } from "./helpers/db";
import { db } from "@/lib/db";
import { categories, categoryParentMoves, incomeSources, incomeTransactions } from "@/lib/db/schema";
import { addIncomeSource, getGridData, logExpense } from "@/lib/db/queries";

withTestDb();
const YEAR = new Date().getFullYear();
const mk = async (name: string) => (await db.insert(categories).values({ name, sortOrder: 0 }).returning())[0];
const archiveAt = (id: number, d: Date) => db.update(categories).set({ archivedAt: d }).where(eq(categories.id, id));
const names = async (year: number) => (await getGridData(year)).categories.map((c) => c.name);

describe("archiving is hidden from the NEXT year, not the one it happened in", () => {
  it("a category archived this year keeps its spending in this year's totals", async () => {
    const keep = await mk("Keep");
    const gone = await mk("Gone");
    await logExpense({ categoryId: keep.id, amountPence: 1000, entryDate: `${YEAR}-03-01` });
    await logExpense({ categoryId: gone.id, amountPence: 995, entryDate: `${YEAR}-03-02` });
    const before = (await getGridData(YEAR)).actuallySpentByMonth[2];
    await archiveAt(gone.id, new Date(YEAR, 5, 15));
    const after = await getGridData(YEAR);
    expect(after.actuallySpentByMonth[2]).toBe(before); // the £9.95 must not vanish
    expect(after.categories.map((c) => c.name)).toContain("Gone");
  });

  it("never touches earlier years: archiving this year leaves last year's totals identical", async () => {
    const gone = await mk("Gone");
    await logExpense({ categoryId: gone.id, amountPence: 995, entryDate: `${YEAR - 1}-10-02` });
    await logExpense({ categoryId: gone.id, amountPence: 500, entryDate: `${YEAR}-10-02` });
    const prev = await getGridData(YEAR - 1);
    const cur = await getGridData(YEAR);
    await archiveAt(gone.id, new Date(YEAR, 5, 15));
    const prev2 = await getGridData(YEAR - 1);
    const cur2 = await getGridData(YEAR);
    expect(prev2.actuallySpentByMonth).toEqual(prev.actuallySpentByMonth);
    expect(prev2.leftToSpendByMonth).toEqual(prev.leftToSpendByMonth);
    expect(cur2.actuallySpentByMonth).toEqual(cur.actuallySpentByMonth);
    expect(cur2.leftToSpendByMonth).toEqual(cur.leftToSpendByMonth);
  });

  it("is hidden from next year on, and from every year after that", async () => {
    const gone = await mk("Gone");
    await archiveAt(gone.id, new Date(YEAR, 5, 15));
    expect(await names(YEAR + 1)).not.toContain("Gone");
    expect(await names(YEAR + 2)).not.toContain("Gone");
  });

  it("archived in an earlier year: hidden this year, still shown for that year and before", async () => {
    const gone = await mk("Gone");
    for (const y of [YEAR - 2, YEAR - 1, YEAR]) await logExpense({ categoryId: gone.id, amountPence: 100, entryDate: `${y}-02-02` });
    await archiveAt(gone.id, new Date(YEAR - 1, 5, 15));
    expect(await names(YEAR)).not.toContain("Gone");
    expect(await names(YEAR - 1)).toContain("Gone");
    expect(await names(YEAR - 2)).toContain("Gone");
  });

  it("the boundary: archived on Jan 1 / Dec 31 of a year is still shown that year", async () => {
    const a = await mk("Jan1");
    const b = await mk("Dec31");
    for (const c of [a, b]) {
      await logExpense({ categoryId: c.id, amountPence: 100, entryDate: `${YEAR}-02-02` });
      await logExpense({ categoryId: c.id, amountPence: 100, entryDate: `${YEAR + 1}-02-02` });
    }
    await archiveAt(a.id, new Date(YEAR, 0, 1));
    await archiveAt(b.id, new Date(YEAR, 11, 31, 23, 59));
    expect(await names(YEAR)).toEqual(expect.arrayContaining(["Jan1", "Dec31"]));
    expect(await names(YEAR + 1)).not.toEqual(expect.arrayContaining(["Jan1"]));
    expect(await names(YEAR + 1)).not.toEqual(expect.arrayContaining(["Dec31"]));
  });
});

describe("archived rows with nothing in the viewed year stay out of the grid", () => {
  it("is drawn only where it has a planned entry or an expense", async () => {
    const old = await mk("Old");
    await logExpense({ categoryId: old.id, amountPence: 500, entryDate: `${YEAR - 1}-04-01` });
    await archiveAt(old.id, new Date(YEAR, 5, 15));
    expect(await names(YEAR - 1)).toContain("Old"); // has data that year
    expect(await names(YEAR)).not.toContain("Old"); // archived this year, nothing logged this year
  });
  it("shows again in the archive year as soon as it has an expense", async () => {
    const c = await mk("C");
    await archiveAt(c.id, new Date(YEAR, 5, 15));
    expect(await names(YEAR)).not.toContain("C");
    await logExpense({ categoryId: c.id, amountPence: 995, entryDate: `${YEAR}-02-02` });
    expect(await names(YEAR)).toContain("C");
  });
  it("an archived parent stays while a child has data, and the child keeps its place", async () => {
    const parent = await mk("Parent");
    const child = (await db.insert(categories).values({ name: "Child", sortOrder: 0, parentId: parent.id }).returning())[0];
    await logExpense({ categoryId: child.id, amountPence: 700, entryDate: `${YEAR}-02-02` });
    await archiveAt(parent.id, new Date(YEAR, 5, 15));
    await archiveAt(child.id, new Date(YEAR, 5, 15));
    const grid = await getGridData(YEAR);
    const p = grid.categories.find((c) => c.name === "Parent");
    expect(p?.children.map((c) => c.name)).toEqual(["Child"]);
  });
  it("never changes a total", async () => {
    const c = await mk("Idle");
    const keep = await mk("Keep");
    await logExpense({ categoryId: keep.id, amountPence: 1234, entryDate: `${YEAR}-03-03` });
    const before = await getGridData(YEAR);
    await archiveAt(c.id, new Date(YEAR, 5, 15));
    const after = await getGridData(YEAR);
    expect(after.actuallySpentByMonth).toEqual(before.actuallySpentByMonth);
    expect(after.leftToSpendByMonth).toEqual(before.leftToSpendByMonth);
  });
});

describe("the same rules hold for moved children, live children and income sources", () => {
  it("an archived empty parent stays while a NOT-archived child sits under it", async () => {
    const parent = await mk("Parent");
    await db.insert(categories).values({ name: "Live", sortOrder: 0, parentId: parent.id });
    await archiveAt(parent.id, new Date(YEAR, 5, 15));
    const grid = await getGridData(YEAR);
    expect(grid.categories.find((c) => c.name === "Parent")?.children.map((c) => c.name)).toEqual(["Live"]);
  });
  it("a child moved under an archived parent keeps that parent drawn", async () => {
    const parent = await mk("Parent");
    const kid = await mk("Kid");
    await logExpense({ categoryId: kid.id, amountPence: 300, entryDate: `${YEAR}-02-02` });
    await db.insert(categoryParentMoves).values({ categoryId: kid.id, parentId: parent.id, effectiveYear: YEAR });
    await archiveAt(parent.id, new Date(YEAR, 5, 15));
    const grid = await getGridData(YEAR);
    expect(grid.categories.find((c) => c.name === "Parent")?.children.map((c) => c.name)).toEqual(["Kid"]);
    expect(grid.categories.map((c) => c.name)).not.toContain("Kid"); // it is nested, not top-level
  });
  it("an archived income source shows only in years where it has a budget entry or a received transaction", async () => {
    const src = await addIncomeSource("Side gig");
    await db.insert(incomeTransactions).values({ incomeSourceId: src.id, year: YEAR - 1, month: 3, amountPence: 5000, entryDate: `${YEAR - 1}-03-03` });
    await db.update(incomeSources).set({ archivedAt: new Date(YEAR, 5, 15) }).where(eq(incomeSources.id, src.id));
    const has = async (y: number) => (await getGridData(y)).incomeSources.some((s) => s.name === "Side gig");
    expect(await has(YEAR - 1)).toBe(true);
    expect(await has(YEAR)).toBe(false); // archived this year, nothing received this year
    expect(await has(YEAR + 1)).toBe(false);
  });
  it("a never-archived row is always drawn, empty or not", async () => {
    await mk("Always");
    await addIncomeSource("Salary");
    const g = await getGridData(YEAR);
    expect(g.categories.map((c) => c.name)).toContain("Always");
    expect(g.incomeSources.map((s) => s.name)).toContain("Salary");
  });
});
