import { ENABLE_BANKING_PROVIDER, GOCARDLESS_PROVIDER } from "./bank-provider-names";

/** The 30 EEA countries: the EU, Norway, Iceland and Liechtenstein. This is
 * Enable Banking's whole reach (its knowledge base: "all 30 countries in the
 * European Economic Area"). The UK is not in the EEA, so Enable Banking has no
 * UK banks - confirmed against its live API, which lists none. */
export const EEA_COUNTRIES = [
  "IE", "DE", "FR", "ES", "IT", "NL", "BE", "AT", "PT", "LU", "FI", "SE", "DK", "NO", "IS", "LI",
  "PL", "CZ", "SK", "SI", "HU", "RO", "BG", "HR", "GR", "CY", "MT", "EE", "LV", "LT",
] as const;

/** GoCardless adds the UK. */
export const GOCARDLESS_COUNTRIES = ["GB", ...EEA_COUNTRIES] as const;

/** Every account linked before countries were stored was listed under this. It
 * is a GoCardless country: only GoCardless ever listed banks before. */
export const DEFAULT_BANK_COUNTRY = "GB";

/** The countries a provider can be asked about. A country outside this list
 * would only ever return an empty list, so it is not offered. A provider still
 * lists only the banks it really has in a country. */
export function bankCountriesFor(provider: string): readonly string[] {
  if (provider === ENABLE_BANKING_PROVIDER) return EEA_COUNTRIES;
  if (provider === GOCARDLESS_PROVIDER) return GOCARDLESS_COUNTRIES;
  return [];
}

export function isBankCountryFor(provider: string, code: unknown): code is string {
  return typeof code === "string" && bankCountriesFor(provider).includes(code);
}

/** "GB" -> "United Kingdom", in the viewer's language where the runtime knows it. */
export function bankCountryName(code: string, locale = "en"): string {
  try {
    return new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}
