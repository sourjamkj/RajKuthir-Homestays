/**
 * For the database tests: a database of its own with every table as the app's schema declares it, because the
 * other tests keep bare versions of the same tables. Call it before importing anything that opens the pool.
 */
export async function ownTestDatabase(url: string, name: string) {
  const own = new URL(url);
  own.pathname = `/${name}`;
  process.env["DATABASE_URL"] = own.toString();
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const admin = drizzle(url);
  await admin.execute(`DROP DATABASE IF EXISTS ${name}`);
  await admin.execute(`CREATE DATABASE ${name}`);
  await admin.$client.end();

  const dbModule = await import("@workspace/db");
  const { pool } = dbModule;
  const { getTableConfig, PgDialect, PgTable } = await import("drizzle-orm/pg-core");
  const { is, SQL } = await import("drizzle-orm");
  // The tables as the app's own schema declares them, without foreign keys.
  for (const table of Object.values(dbModule).filter((t) => is(t, PgTable))) {
    const { name: tableName, columns, indexes } = getTableConfig(table as InstanceType<typeof PgTable>);
    const defs: string[] = [];
    for (const c of columns) {
      const type = c.getSQLType();
      if (c.enumValues?.length && !/^(text|varchar)/.test(type)) {
        await pool.query(`DO $$ BEGIN CREATE TYPE ${type} AS ENUM (${c.enumValues.map((v) => `'${v}'`).join(",")}); EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
      }
      const d = c.default;
      const value = d === undefined ? null : is(d, SQL) ? new PgDialect().sqlToQuery(d).sql : `'${typeof d === "object" ? JSON.stringify(d) : String(d)}'`;
      defs.push(`"${c.name}" ${type}${value ? ` DEFAULT ${value}` : ""}${c.primary ? " PRIMARY KEY" : ""}`);
    }
    await pool.query(`CREATE TABLE IF NOT EXISTS "${tableName}" (${defs.join(", ")})`);
    for (const { config } of indexes.filter((i) => i.config.unique && !i.config.where)) {
      await pool.query(`CREATE UNIQUE INDEX ON "${tableName}" (${config.columns.map((c) => `"${(c as { name: string }).name}"`).join(",")})`);
    }
  }
  return { pool };
}
