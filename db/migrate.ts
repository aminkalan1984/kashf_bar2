import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

type MigrationClient = {
  exec(sql: string): Promise<unknown>;
  query(sql: string, params?: string[]): Promise<{ rows: { name: string }[] }>;
};

// The caller owns a single transaction, including the migration ledger.
export async function migrate(client: MigrationClient) {
  const directory = join(process.cwd(), "db", "migrations");
  const names = (await readdir(directory))
    .filter((name) => /^\d+_/.test(name))
    .sort();
  if (!names.length) throw new Error("No database migrations found");
  await client.exec(
    "CREATE TABLE IF NOT EXISTS kashf_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const applied = await client.query("SELECT name FROM kashf_migrations");
  const done = new Set(applied.rows.map((row) => row.name));
  for (const name of names) {
    if (done.has(name)) continue;
    await client.exec(
      await readFile(join(directory, name, "migration.sql"), "utf8"),
    );
    await client.query("INSERT INTO kashf_migrations(name) VALUES ($1)", [
      name,
    ]);
  }
}
