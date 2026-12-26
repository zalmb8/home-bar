// Issue #172 against PostgreSQL. A database cannot be backdated, so "a day later" is a later `now`,
// and every sweep is narrowed to this file's own names: the server is shared with other runs.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { sweepStaleDatabases, sweepStaleLeftovers } from "../support/e2e-stale-cleanup";
import { admin, testDatabaseUrl, urlForDatabase, withClient } from "./helpers/pg-fixtures";

const RUN = `sweep_${randomBytes(4).toString("hex")}`;
const WORKER = `homebar_e2e_w99_${RUN}_test`;
const TEMPLATE = `homebar_e2etpl_${RUN}`;
const BUSY = `homebar_e2e_w99_${RUN}_busy_test`;
const OTHER = `homebar_keep_${RUN}_test`;
const ALL = [WORKER, TEMPLATE, BUSY, OTHER];
const only = (name: string) => name.includes(RUN);
const DAY_LATER = () => Date.now() + 25 * 3_600_000;

const existing = () =>
  withClient(urlForDatabase("postgres"), async (client) => {
    const { rows } = await client.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY datname",
      [ALL],
    );
    return rows.map((row) => row.datname);
  });

const sweep = (now: number) =>
  withClient(urlForDatabase("postgres"), (client) => sweepStaleDatabases(client, { only, now }));

describe("stale e2e database sweep", () => {
  let busy: pg.Client;

  beforeAll(async () => {
    for (const name of ALL) await admin(`CREATE DATABASE ${name}`);
    busy = new pg.Client({ connectionString: urlForDatabase(BUSY) });
    await busy.connect();
  });

  afterAll(async () => {
    await busy?.end();
    for (const name of ALL) await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });

  it("keeps databases younger than a day", async () => {
    expect(await sweep(Date.now())).toEqual([]);
    expect(await existing()).toEqual([...ALL].sort());
  });

  it("drops the old ones, but not one in use or with another name", async () => {
    expect((await sweep(DAY_LATER())).sort()).toEqual([WORKER, TEMPLATE].sort());
    expect(await existing()).toEqual([BUSY, OTHER].sort());
  });

  it("drops it once nothing is connected, through the entry point the setup calls", async () => {
    await busy.end();
    await sweepStaleLeftovers(testDatabaseUrl(), { only, now: DAY_LATER() });
    expect(await existing()).toEqual([OTHER]);
  });
});
