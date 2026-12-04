import { describe, expect, it } from "vitest";
import { chooseColumns, guessColumns } from "@/lib/csv-columns";
import { layoutOf, guessMapping } from "@/lib/csv-import";
import { daysUntil } from "@/lib/consent";

const CSV = "Date,Description,Amount\n05/10/2026,TESCO,-12.50\n06/10/2026,Salary,1000.00\n";
const saved = () => {
  const mapping = guessMapping(CSV, ",", "dmy");
  return { ...mapping, ...layoutOf(CSV, mapping) };
};

describe("chooseColumns", () => {
  it("guesses, with a view on the signs, when nothing is saved", () => {
    const got = chooseColumns(CSV, null, "dmy");
    expect(got.layoutNote).toBeNull();
    expect(got.sign).not.toBeNull();
  });

  it("reuses the saved columns for a file laid out the same way", () => {
    const mine = { ...saved(), flipSign: true, statusCol: null };
    expect(chooseColumns(CSV, mine, "dmy")).toEqual({ mapping: mine, layoutNote: null, sign: null });
  });

  it("adds the status column to columns saved before it existed", () => {
    const old = saved();
    delete old.statusCol;
    expect(chooseColumns(CSV, old, "dmy").mapping.statusCol).toBeNull();
  });

  it("guesses again and says why when the layout changed", () => {
    const other = "When,Who,Paid out,Paid in,Balance\n05/10/2026,TESCO,12.50,,100.00\n";
    const got = chooseColumns(other, saved(), "dmy");
    expect(got.layoutNote).toMatch(/laid out differently/);
    expect(got.sign).not.toBeNull();
  });

  it("keeps the layout note when the user changes the separator", () => {
    expect(guessColumns(CSV, ";", "dmy", "why").layoutNote).toBe("why");
  });
});

describe("daysUntil", () => {
  const now = Date.UTC(2026, 0, 1);
  it("rounds part days up and goes negative once past", () => {
    expect(daysUntil(new Date(now + 1000), now)).toBe(1);
    expect(daysUntil(new Date(now + 14 * 86_400_000), now)).toBe(14);
    expect(daysUntil(new Date(now - 2 * 86_400_000), now)).toBe(-2);
  });
});
