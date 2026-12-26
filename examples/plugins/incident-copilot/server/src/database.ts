import pg from "pg";

export async function connectDatabase() {
  const connectionString = process.env.INCIDENT_COPILOT_DATABASE_URL;
  if (!connectionString) throw new Error("INCIDENT_COPILOT_DATABASE_URL is required");
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const result = await client.query<{ name: string }>("SELECT current_database() AS name");
    if (result.rows[0].name !== "incident_copilot") {
      throw new Error("Commands require the dedicated incident_copilot database");
    }
    return client;
  } catch (error) {
    await client.end();
    throw error;
  }
}
