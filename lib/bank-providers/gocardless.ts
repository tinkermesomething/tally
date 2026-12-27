import { getAccountTransactions, getAccountBalances, pickBalance, toRawImportedTransaction, gcAmountToPence, payeeFromTransaction } from "../gocardless";
import type { BankProvider } from "./types";

export const goCardlessProvider: BankProvider = {
  async fetchTransactions(account, dateFrom) {
    const { booked, pending } = await getAccountTransactions(account.externalAccountId, dateFrom);
    return {
      // One malformed item must not block the account's other transactions (or
      // keep lastSyncedAt from advancing) - skip it loudly instead.
      booked: booked.flatMap((t) => {
        const parsed = toRawImportedTransaction(t);
        if (!parsed) console.warn(`[bank-sync] skipped unusable booked transaction on account ${account.id}:`, t.transactionId ?? t.internalTransactionId);
        return parsed ? [parsed] : [];
      }),
      pending: pending.map((t) => ({
        amountPence: gcAmountToPence(t.transactionAmount.amount),
        date: t.bookingDate ?? t.valueDate ?? null,
        payeeRaw: payeeFromTransaction(t),
      })),
    };
  },

  async fetchBalancePence(account) {
    const balance = pickBalance(await getAccountBalances(account.externalAccountId));
    return balance ? gcAmountToPence(balance.balanceAmount.amount) : null;
  },
};
