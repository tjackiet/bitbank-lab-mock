import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { invariantViolations } from "../../src/engine/invariants.ts";
import { buildServer } from "../../src/server/http.ts";
import { loadOrInitDefault, SessionStore } from "../../src/store/session.ts";
import { buildState } from "../engine/helpers.ts";

/**
 * 大きい数量の部分約定が作る状態から起動できること。
 *
 * 倍精度で計算すると `8208.0011 − 16.0009` は `8192.000199999999` になり、trade の `amount`
 * の合計が `startAmount` からずれる。数量は 10 進の文字列で正確に持つので、合計は
 * `startAmount` にちょうど一致し、書き出した状態は読み込み時の不変量の検査を通る。
 */
describe("large-amount partial fill then full fill", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  it("writes a state file that loads back without invariant violations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bitbank-mock-large-fill-"));
    const path = join(dir, "state.json");
    cleanups.push(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const store = new SessionStore(buildState({ balances: { jpy: 1_000_000, xrp: 100_000 } }), {
      path,
      fillMode: "manual",
    });
    const fastify = await buildServer({ store, controlEnabled: true });
    cleanups.push(async () => {
      await fastify.close();
    });

    // 1. xrp_jpy の売り指値を 8208.0011 で発注する（桁 4 の格子に載る量）。
    const placed = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "xrp_jpy", side: "sell", type: "limit", amount: "8208.0011", price: "50" },
    });
    expect(placed.statusCode).toBe(200);
    const orderId = (placed.json() as { data: { order_id: number } }).data.order_id;

    // 2. 16.0009 だけ部分約定させる。残量はちょうど 8192.0002 になる。
    const partial = await fastify.inject({
      method: "POST",
      url: `/_control/orders/${orderId}/fill`,
      payload: { amount: 16.0009 },
    });
    expect(partial.statusCode).toBe(200);

    // 3. 本文 {} で残量を全部約定させる。
    const rest = await fastify.inject({
      method: "POST",
      url: `/_control/orders/${orderId}/fill`,
      payload: {},
    });
    expect(rest.statusCode).toBe(200);

    const state = store.state();
    const order = state.orders.find((o) => o.id === String(orderId));
    expect(order?.status).toBe("FULLY_FILLED");
    // trade の数量の合計は約定済み数量にちょうど一致する。
    const fills = state.trades.filter((t) => t.orderId === String(orderId));
    expect(fills.map((t) => t.amount)).toEqual(["16.0009", "8192.0002"]);
    expect(order?.executedAmount).toBe("8208.0011");
    expect(invariantViolations(state)).toEqual([]);

    // 書き出した state ファイルから起動できること（loadOrInitDefault は違反があれば throw する）。
    await store.persist();
    const reloaded = await loadOrInitDefault("1000000", { path, fillMode: "manual" });
    // 自動修復していないこと。読み直した状態は書き出したものと同じ。
    const reloadedOrder = reloaded.state().orders.find((o) => o.id === String(orderId));
    expect(reloadedOrder?.executedAmount).toBe(order?.executedAmount);
    expect(reloaded.state().trades.map((t) => t.amount)).toEqual(fills.map((t) => t.amount));
  });
});
