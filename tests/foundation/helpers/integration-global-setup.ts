// Vitest globalSetup for the `integration` project: migrates one template database per run, which
// createMigratedDb() clones (not a test file).
import { randomBytes } from "node:crypto";
import { admin, assertDatabaseName, provisionCanonicalSchema, urlForDatabase } from "./pg-fixtures";

export default async function setup(): Promise<() => Promise<void>> {
  // Unique per run, so concurrent worktrees sharing one server never collide.
  const templateName = assertDatabaseName(`homebar_tpl_${randomBytes(4).toString("hex")}`);
  const drop = () => admin(`DROP DATABASE IF EXISTS ${templateName} WITH (FORCE)`);

  await admin(`CREATE DATABASE ${templateName}`);
  try {
    // Closes its pool before returning: a database with open connections cannot be cloned.
    await provisionCanonicalSchema(urlForDatabase(templateName));
  } catch (error) {
    await drop().catch((cleanup) => console.error("cleanup drop failed", cleanup));
    throw error;
  }
  // Workers are forked after globalSetup, so they inherit this.
  process.env.TEST_DB_TEMPLATE_NAME = templateName;
  return drop;
}
