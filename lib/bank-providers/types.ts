/** What sync needs from a bank provider, in Tally's own terms. A provider
 * turns its API into this, so staging, rules, duplicate checks and the pending
 * preview never learn which provider a row came from. */

export type BookedTransaction = {
  /** The dedup key: the same real transaction must always get the same id. */
  importedId: string;
  /** Negative = money out, positive = money in. */
  amountPence: number;
  /** ISO YYYY-MM-DD */
  bookingDate: string;
  payeeRaw: string;
};

export type PendingTransaction = {
  amountPence: number;
  /** A pending row may have no settled date. This is the best one the bank gave. */
  date: string | null;
  payeeRaw: string;
};

/** The columns of bank_accounts that a provider reads. */
export type ProviderAccount = { id: number; externalAccountId: string };

export interface BankProvider {
  /** Rows from `dateFrom` (ISO date) on, or all the bank allows when omitted. */
  fetchTransactions(account: ProviderAccount, dateFrom?: string): Promise<{ booked: BookedTransaction[]; pending: PendingTransaction[] }>;
  /** The one balance to show, or null when the bank reports none. */
  fetchBalancePence(account: ProviderAccount): Promise<number | null>;
}
