import { describe, expect, it } from "vitest";
import { BANK_COUNTRIES, DEFAULT_BANK_COUNTRY, bankCountryName, isBankCountry } from "@/lib/bank-countries";

describe("bank countries", () => {
  it("lists each country once, as upper-case two-letter codes, and includes the default", () => {
    expect(new Set(BANK_COUNTRIES).size).toBe(BANK_COUNTRIES.length);
    expect(BANK_COUNTRIES.every((c) => /^[A-Z]{2}$/.test(c))).toBe(true);
    expect(BANK_COUNTRIES).toContain(DEFAULT_BANK_COUNTRY);
  });

  it("covers the 27 EU members, the UK and the three other EEA countries", () => {
    const eu = "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(" ");
    expect(eu).toHaveLength(27);
    for (const c of [...eu, "GB", "NO", "IS", "LI"]) expect(isBankCountry(c)).toBe(true);
    expect(BANK_COUNTRIES).toHaveLength(31);
  });

  it("accepts nothing else", () => {
    for (const bad of ["US", "gb", "", "GBR", "GB ", undefined, null, 7]) expect(isBankCountry(bad)).toBe(false);
  });

  it("has a readable name for every code", () => {
    for (const c of BANK_COUNTRIES) expect(bankCountryName(c)).not.toBe(c);
    expect(bankCountryName("GB")).toBe("United Kingdom");
    expect(bankCountryName("DE", "de")).toBe("Deutschland");
  });
});
