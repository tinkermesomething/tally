import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { withTestDb } from "./helpers/db";
import { db } from "@/lib/db";
import { categories } from "@/lib/db/schema";
import { getGridData, logExpense } from "@/lib/db/queries";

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
    await archiveAt(gone.id, new Date(YEAR - 1, 5, 15));
    expect(await names(YEAR)).not.toContain("Gone");
    expect(await names(YEAR - 1)).toContain("Gone");
    expect(await names(YEAR - 2)).toContain("Gone");
  });

  it("the boundary: archived on Jan 1 / Dec 31 of a year is still shown that year", async () => {
    const a = await mk("Jan1");
    const b = await mk("Dec31");
    await archiveAt(a.id, new Date(YEAR, 0, 1));
    await archiveAt(b.id, new Date(YEAR, 11, 31, 23, 59));
    expect(await names(YEAR)).toEqual(expect.arrayContaining(["Jan1", "Dec31"]));
    expect(await names(YEAR + 1)).not.toEqual(expect.arrayContaining(["Jan1"]));
    expect(await names(YEAR + 1)).not.toEqual(expect.arrayContaining(["Dec31"]));
  });
});
