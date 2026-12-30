import { PGlite } from "@electric-sql/pglite";
import { drizzle as embedded } from "drizzle-orm/pglite";
import { drizzle as postgres } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { migrate } from "./migrate";
import { persistLocalSnapshot, restoreLocalSnapshot } from "./snapshot";
import * as schema from "./schema";

async function connectPostgres(connectionString: string) {
  const pool = new Pool({ connectionString });
  pool.on("error", (error) =>
    console.error("Idle PostgreSQL connection failed", error.message),
  );
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(824061017)");
      await migrate({
        exec: (sql) => client.query(sql),
        query: (sql, params) => client.query(sql, params),
      });
      if (process.env.LOCAL_DB_DIR) await restoreLocalSnapshot(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return postgres({ client: pool, schema });
  } catch (error) {
    await pool.end();
    throw error;
  }
}

async function connectLocal(directory?: string) {
  const client = new PGlite(directory);
  try {
    await client.transaction(async (tx) => {
      await migrate(tx);
      if (!directory || process.env.LOCAL_DB_DIR)
        await restoreLocalSnapshot(tx);
    });
    return embedded({ client, schema });
  } catch (error) {
    await client.close();
    throw error;
  }
}

type Database = Awaited<
  ReturnType<typeof connectLocal | typeof connectPostgres>
>;
export let db: Database;
let opening: Promise<void> | undefined;
let snapshotTimer: ReturnType<typeof setInterval> | undefined;

export async function saveLocalDatabase() {
  if (!snapshotTimer || !(db.$client instanceof PGlite)) return;
  await persistLocalSnapshot(db.$client).catch((error) =>
    console.error("Saving snapshot failed", error),
  );
}

async function connect() {
  if (process.env.DATABASE_URL) {
    db = await connectPostgres(process.env.DATABASE_URL);
    return;
  }
  db = await connectLocal(process.env.PGLITE_DIR || undefined);
  if (!process.env.PGLITE_DIR) {
    snapshotTimer = setInterval(saveLocalDatabase, 30000);
    snapshotTimer.unref();
  }
}

export function openDatabase() {
  opening ??= connect().catch((error) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

export async function closeDatabase() {
  if (!opening) return;
  await opening;
  clearInterval(snapshotTimer);
  await saveLocalDatabase();
  snapshotTimer = undefined;
  if (db.$client instanceof PGlite) await db.$client.close();
  else await db.$client.end();
  opening = undefined;
}
