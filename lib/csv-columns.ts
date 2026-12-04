import { detectDelimiter, type Delimiter } from "@/lib/csv";
import { detectSign, guessMapping, layoutStatus, mapCsvRows, splitTable, type CsvMapping } from "@/lib/csv-import";
import type { DateFormat } from "@/lib/date-format";

/** The columns the import window starts with for a file, and what to tell the
 * user about them. */
export type CsvColumns = {
  mapping: CsvMapping;
  /** Why the saved columns were not used. */
  layoutNote: string | null;
  /** What Tally worked out about which way round the amounts are, for a fresh guess. */
  sign: { text: string | null; unsure: boolean } | null;
};

export function guessColumns(content: string, delimiter: Delimiter, dateFormat: DateFormat, layoutNote: string | null = null): CsvColumns {
  const mapping = guessMapping(content, delimiter, dateFormat);
  const sign = detectSign(content, mapping);
  return { mapping, layoutNote, sign: { text: sign.note, unsure: sign.certainty === "unsure" } };
}

/** The account's saved mapping when this file is laid out like the one it was
 * confirmed on; otherwise a fresh guess, with a note saying why. */
export function chooseColumns(content: string, saved: CsvMapping | null | undefined, dateFormat: DateFormat): CsvColumns {
  const delimiter = detectDelimiter(content);
  let layoutNote: string | null = null;
  if (saved) {
    const layout = layoutStatus(content, saved);
    if (layout.state === "changed") {
      layoutNote = `This file is laid out differently from the last one imported into this account. ${layout.reason} Check the columns below.`;
    } else if (!saved.hasHeader || splitTable(content, { ...saved }).headers.length > 0) {
      const check = mapCsvRows(content, saved);
      if (check.rows.length > 0 && check.errors.length <= check.rows.length) {
        // Saved before status columns existed: pick one up so pending lines stay out.
        const mapping = saved.statusCol === undefined ? { ...saved, statusCol: guessMapping(content, delimiter, dateFormat).statusCol ?? null } : saved;
        return { mapping, layoutNote, sign: null };
      }
    }
  }
  return guessColumns(content, delimiter, dateFormat, layoutNote);
}
