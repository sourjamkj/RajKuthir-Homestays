/** Leaves out the rows whose id is a test stay (test-stay-filter.ts). */
export function dropIds<T extends { id: string }>(rows: T[], ids: ReadonlySet<string>): T[] {
  return ids.size ? rows.filter((row) => !ids.has(row.id)) : rows;
}
