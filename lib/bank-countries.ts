/** Countries a bank can be listed under: the EU, the UK, and the three other
 * EEA countries. This is the reach of both providers (EU/UK Open Banking), so
 * a country outside it would only ever return an empty list. A bank that a
 * provider does not cover in one of these countries simply is not listed. */
export const BANK_COUNTRIES = [
  "GB", "IE", "DE", "FR", "ES", "IT", "NL", "BE", "AT", "PT", "LU", "FI", "SE", "DK", "NO", "IS", "LI",
  "PL", "CZ", "SK", "SI", "HU", "RO", "BG", "HR", "GR", "CY", "MT", "EE", "LV", "LT",
] as const;

/** Every account linked before countries were stored was listed under this. */
export const DEFAULT_BANK_COUNTRY = "GB";

export function isBankCountry(code: unknown): code is string {
  return typeof code === "string" && (BANK_COUNTRIES as readonly string[]).includes(code);
}

/** "GB" -> "United Kingdom", in the viewer's language where the runtime knows it. */
export function bankCountryName(code: string, locale = "en"): string {
  try {
    return new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}
