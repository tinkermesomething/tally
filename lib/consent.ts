/** Bank consent runs out after a fixed time. From this many days before, Tally warns. */
export const EXPIRY_WARNING_DAYS = 14;

/** Whole days left until `date`, rounded up; negative once it has passed. */
export const daysUntil = (date: Date, now: number = Date.now()) => Math.ceil((date.getTime() - now) / 86_400_000);
