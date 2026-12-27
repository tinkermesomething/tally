import { goCardlessProvider } from "./gocardless";
import { enableBankingProvider } from "./enable-banking";
import { GOCARDLESS_PROVIDER, ENABLE_BANKING_PROVIDER } from "../bank-provider-names";
import type { BankProvider } from "./types";

export type { BankProvider, BookedTransaction, PendingTransaction, ProviderAccount } from "./types";

export { GOCARDLESS_PROVIDER, ENABLE_BANKING_PROVIDER } from "../bank-provider-names";

export function providerFor(name: string): BankProvider {
  if (name === GOCARDLESS_PROVIDER) return goCardlessProvider;
  if (name === ENABLE_BANKING_PROVIDER) return enableBankingProvider;
  throw new Error(`Unknown bank provider "${name}".`);
}
