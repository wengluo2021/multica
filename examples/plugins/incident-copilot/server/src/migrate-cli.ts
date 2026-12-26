import { fileURLToPath } from "node:url";
import { connectDatabase } from "./database.ts";
import { migrateDatabase } from "./migrations.ts";

const client = await connectDatabase();
try {
  const applied = await migrateDatabase(client, fileURLToPath(new URL("../migrations/", import.meta.url)));
  console.log(JSON.stringify({ applied, status: "up_to_date" }));
} finally {
  await client.end();
}
