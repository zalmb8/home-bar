// #315: the gate teaser and gate-preview reads share one in-flight default-pool read. No database.
import { is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db, guardedTransaction, type DbExecutor } from "@/db";
import { serviceUnavailable } from "@/lib/http/errors";
import { getGatePreviewMediaEligibility, getGateTeaser } from "@/modules/catalog/read-service";

vi.mock("@/db", () => ({ db: {}, guardedTransaction: vi.fn() }));

const transaction = vi.mocked(guardedTransaction);
const NONE = { mode: "none", cards: [] };

/** Holds the next shared snapshot open; `GateRead` is what the snapshot resolves to. */
function holdRead() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const held = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  transaction.mockReturnValueOnce(held as never);
  return { resolve, reject };
}

const photo = { photoId: "p", cocktailId: "c", key: "k", byteSize: 1 };
const read = () => ({ teaser: { mode: "spotlight", cards: [] }, photos: new Map([["p", photo]]) });

/** A caller's transaction is used as is, so a failing `select` stands in for its read. */
const explicitTx = () => {
  const select = vi.fn(() => {
    throw serviceUnavailable();
  });
  const tx = Object.assign(Object.create(PgTransaction.prototype), { select }) as DbExecutor;
  expect(is(tx, PgTransaction)).toBe(true);
  return { tx, select };
};

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => {
  transaction.mockReset();
  vi.restoreAllMocks();
});

describe("gate read coalescing", () => {
  it("serves concurrent teaser and preview callers from one read, then reads again", async () => {
    const held = holdRead();
    const callers = [
      getGateTeaser(),
      getGateTeaser(db),
      getGatePreviewMediaEligibility("p"),
      getGatePreviewMediaEligibility("unknown"),
    ] as const;
    expect(transaction).toHaveBeenCalledTimes(1);
    const result = read();
    held.resolve(result);
    await expect(Promise.all(callers)).resolves.toEqual([result.teaser, result.teaser, photo, null]);

    holdRead().resolve(read());
    await getGateTeaser();
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("fails the teaser soft and the preview closed, and forgets the failed read", async () => {
    const held = holdRead();
    const teaser = getGateTeaser();
    const preview = getGatePreviewMediaEligibility("p");
    const failure = serviceUnavailable();
    held.reject(failure);
    await expect(preview).rejects.toBe(failure);
    await expect(teaser).resolves.toEqual(NONE);
    expect(transaction).toHaveBeenCalledTimes(1);

    holdRead().resolve(read());
    await expect(getGatePreviewMediaEligibility("p")).resolves.toEqual(photo);
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("never shares an explicit transaction's read", async () => {
    const held = holdRead();
    const shared = getGateTeaser();
    const first = explicitTx();
    const second = explicitTx();
    await expect(getGateTeaser(first.tx)).resolves.toEqual(NONE);
    await expect(getGatePreviewMediaEligibility("p", second.tx)).rejects.toMatchObject({ status: 503 });
    expect([first.select, second.select].map((select) => select.mock.calls.length)).toEqual([1, 1]);
    expect(transaction).toHaveBeenCalledTimes(1);
    held.resolve(read());
    await shared;
  });
});
