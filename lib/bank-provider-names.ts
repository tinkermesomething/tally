/** bank_accounts.provider values that have a live API behind them.
 * ("csv" accounts have none: they only take imported files.)
 * Kept apart from lib/bank-providers so a client component can import the
 * names without pulling in the server-only API clients. */
export const GOCARDLESS_PROVIDER = "gocardless";
export const ENABLE_BANKING_PROVIDER = "enable_banking";

export function providerLabel(provider: string): string {
  if (provider === GOCARDLESS_PROVIDER) return "GoCardless";
  if (provider === ENABLE_BANKING_PROVIDER) return "Enable Banking";
  return provider;
}
