/** Leaves out the rows whose id is a test stay (test-stay-filter.ts). */
export function dropIds<T extends { id: string }>(rows: T[], ids: ReadonlySet<string>): T[] {
  return ids.size ? rows.filter((row) => !ids.has(row.id)) : rows;
}

/**
 * Whether a deposit refund belongs on the owner's lists and reminders. A test stay's deposit only marked paid
 * by hand has no money to return, so it never nags; one paid for real through Razorpay must still go back.
 */
export function refundNeedsOwner(deposit: { bookingId: string; razorpay: boolean }, testIds: ReadonlySet<string>): boolean {
  return deposit.razorpay || !testIds.has(deposit.bookingId);
}
