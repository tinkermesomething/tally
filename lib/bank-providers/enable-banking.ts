import { getAccountTransactions, getAccountBalances, pickEbBalance, splitEbTransactions } from "../enable-banking";
import { gcAmountToPence } from "../gocardless";
import { getEnableBankingCredentials } from "../db/enable-banking-credentials";
import type { BankProvider } from "./types";

async function credentials() {
  const creds = await getEnableBankingCredentials();
  if (!creds) throw new Error("Enable Banking isn't set up yet. Add your application id and private key in Settings > Bank sync.");
  return creds;
}

export const enableBankingProvider: BankProvider = {
  async fetchTransactions(account, dateFrom) {
    return splitEbTransactions(await getAccountTransactions(await credentials(), account.externalAccountId, dateFrom));
  },

  async fetchBalancePence(account) {
    const balance = pickEbBalance(await getAccountBalances(await credentials(), account.externalAccountId));
    return balance ? gcAmountToPence(balance.balance_amount.amount) : null;
  },
};
