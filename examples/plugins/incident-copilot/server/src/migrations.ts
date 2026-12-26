import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "pg";

export async function migrateDatabase(client: Client, directory: string) {
  const files = (await readdir(directory)).filter((name) => /^\d+_[a-z0-9_]+\.up\.sql$/.test(name)).sort();
  if (!files.length) throw new Error("No migrations found");
  const migrations = [];
  for (const name of files) {
    const sql = await readFile(join(directory, name), "utf8");
    migrations.push({ name, sql, hash: createHash("sha256").update(sql).digest("hex") });
  }
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(71251, 1)");
    await client.query(`CREATE TABLE IF NOT EXISTS incident_schema_migration (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM incident_schema_migration");
    const known = new Map(migrations.map((migration) => [migration.name, migration]));
    for (const row of applied.rows) {
      if (known.get(row.name)?.hash !== row.checksum) throw new Error(`Migration missing or changed: ${row.name}`);
    }
    const completed: string[] = [];
    for (const migration of migrations) {
      if (applied.rows.some((row) => row.name === migration.name)) continue;
      await client.query(migration.sql);
      await client.query("INSERT INTO incident_schema_migration (name, checksum) VALUES ($1, $2)", [migration.name, migration.hash]);
      completed.push(migration.name);
    }
    await client.query("COMMIT");
    return completed;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
