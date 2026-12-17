import { accountLabels } from "@/lib/accounts";

/** Bank consent runs out after a fixed time. From this many days before, Tally warns. */
export const EXPIRY_WARNING_DAYS = 14;

/** Whole days left until `date`, rounded up; negative once it has passed. */
export const daysUntil = (date: Date, now: number = Date.now()) => Math.ceil((date.getTime() - now) / 86_400_000);

/** True once bank access has run out, or runs out within the warning window. */
export const needsAttention = (daysLeft: number) => daysLeft <= EXPIRY_WARNING_DAYS;

export type BankAttention = { id: number; name: string; daysLeft: number };

/** Linked bank accounts whose access needs renewing, the most urgent first.
 * Names are made unique across ALL the accounts given, so pass every account
 * the user can see, not only the ones that need attention. Leave out CSV-only
 * accounts: they have no bank access to renew. */
export function banksNeedingAttention(
  accounts: { id: number; displayName: string; alias?: string | null; consentExpiresAt: Date }[],
  now: number = Date.now()
): BankAttention[] {
  const names = new Map(accountLabels(accounts).map((a) => [a.id, a.name]));
  return accounts
    .map((a) => ({ id: a.id, name: names.get(a.id) ?? a.displayName, daysLeft: daysUntil(a.consentExpiresAt, now) }))
    .filter((a) => needsAttention(a.daysLeft))
    .sort((a, b) => a.daysLeft - b.daysLeft || a.id - b.id);
}
