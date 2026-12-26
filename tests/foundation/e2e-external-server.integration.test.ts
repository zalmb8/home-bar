// Issue #137: the run stops unless the E2E_BASE_URL server reads TEST_DATABASE_URL. The server is a
// stand-in that looks the session cookie up in a database, as GET /api/v1/auth/session does.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { sha256Bytes } from "../../src/modules/access/crypto";
import { assertServerUsesDatabase } from "../support/e2e-external-server";
import { createMigratedDb, type EphemeralDb, withClient } from "./helpers/pg-fixtures";

describe("assertServerUsesDatabase", () => {
  let tests: EphemeralDb;
  let other: EphemeralDb;
  let server: Server;
  let origin: string;
  let serverDatabase: string;

  beforeAll(async () => {
    tests = await createMigratedDb("homebar_probe");
    other = await createMigratedDb("homebar_probe_other");
    server = createServer((request, response) => {
      const token = /hb_identity=([^;]+)/.exec(request.headers.cookie ?? "")?.[1] ?? "";
      void withClient(serverDatabase, async (client) => {
        const sql = "SELECT user_profile_id AS id FROM user_sessions WHERE token_hash = $1";
        const { rows } = await client.query<{ id: string }>(sql, [sha256Bytes(token)]);
        response.end(JSON.stringify({ user: rows[0] ?? null }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    await tests?.drop();
    await other?.drop();
  });

  const leftovers = () =>
    withClient(tests.url, async (client) => {
      const sql = "SELECT (SELECT count(*) FROM user_profiles) + (SELECT count(*) FROM user_sessions) AS total";
      return Number((await client.query<{ total: string }>(sql)).rows[0]!.total);
    });

  it("passes for a server on the same database, and leaves no row", async () => {
    serverDatabase = tests.url;
    await assertServerUsesDatabase(origin, tests.url);
    expect(await leftovers()).toBe(0);
  });

  it("throws for a server on another database, and leaves no row", async () => {
    serverDatabase = other.url;
    await expect(assertServerUsesDatabase(origin, tests.url)).rejects.toThrow(/does not see .*TEST_DATABASE_URL/);
    expect(await leftovers()).toBe(0);
  });

  it("throws when nothing answers, and leaves no row", async () => {
    await expect(assertServerUsesDatabase("http://127.0.0.1:1", tests.url)).rejects.toThrow(/did not answer/);
    expect(await leftovers()).toBe(0);
  });
});
