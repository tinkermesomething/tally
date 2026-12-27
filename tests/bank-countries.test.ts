import { describe, expect, it } from "vitest";
import {
  DEFAULT_BANK_COUNTRY,
  EEA_COUNTRIES,
  GOCARDLESS_COUNTRIES,
  bankCountriesFor,
  bankCountryName,
  isBankCountryFor,
} from "@/lib/bank-countries";

const EU27 = "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(" ");

describe("bank countries", () => {
  it("lists each country once, as upper-case two-letter codes", () => {
    for (const list of [EEA_COUNTRIES, GOCARDLESS_COUNTRIES]) {
      expect(new Set(list).size).toBe(list.length);
      expect(list.every((c) => /^[A-Z]{2}$/.test(c))).toBe(true);
    }
  });

  it("Enable Banking covers the 30 EEA countries and NOT the UK", () => {
    expect(EU27).toHaveLength(27);
    for (const c of [...EU27, "NO", "IS", "LI"]) expect(isBankCountryFor("enable_banking", c)).toBe(true);
    expect(EEA_COUNTRIES).toHaveLength(30);
    expect(isBankCountryFor("enable_banking", "GB")).toBe(false);
  });

  it("GoCardless covers the EEA plus the UK", () => {
    for (const c of [...EU27, "NO", "IS", "LI", "GB"]) expect(isBankCountryFor("gocardless", c)).toBe(true);
    expect(GOCARDLESS_COUNTRIES).toHaveLength(31);
  });

  it("the default country is one GoCardless offers, and not an Enable Banking one", () => {
    expect(bankCountriesFor("gocardless")).toContain(DEFAULT_BANK_COUNTRY);
    expect(bankCountriesFor("enable_banking")).not.toContain(DEFAULT_BANK_COUNTRY);
  });

  it("accepts nothing else, and nothing for an unknown provider", () => {
    for (const bad of ["US", "gb", "", "GBR", "GB ", undefined, null, 7]) {
      expect(isBankCountryFor("gocardless", bad)).toBe(false);
      expect(isBankCountryFor("enable_banking", bad)).toBe(false);
    }
    expect(bankCountriesFor("nope")).toEqual([]);
    expect(isBankCountryFor("nope", "DE")).toBe(false);
  });

  it("has a readable name for every code", () => {
    for (const c of GOCARDLESS_COUNTRIES) expect(bankCountryName(c)).not.toBe(c);
    expect(bankCountryName("GB")).toBe("United Kingdom");
    expect(bankCountryName("DE", "de")).toBe("Deutschland");
  });
});
