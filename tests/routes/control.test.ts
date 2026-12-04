import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadState } from "../../src/engine/persist.ts";
import { activeOrders, type OrderStatus } from "../../src/engine/state.ts";
import { controlRoutes, controlTokenHeader } from "../../src/routes/control.ts";
import type { ClockMode } from "../../src/server/config.ts";
import { FaultInjector } from "../../src/server/faults.ts";
import { buildServer } from "../../src/server/http.ts";
import { SessionStore } from "../../src/store/session.ts";
import type { PrivateStreamMessage } from "../../src/stream/events.ts";
import { DEFAULT_HOLD_LIMIT } from "../../src/stream/hub.ts";
import { buildOrder, buildState, buildTrade, type OrderInput } from "../engine/helpers.ts";

/** src/routes/control.ts の `MAX_CLOCK_AHEAD_MS` と同じ値（実装は export していない）。 */
const MAX_CLOCK_AHEAD_MS = 24 * 60 * 60 * 1000;

async function buildControl(
  state = buildState({
    balances: { jpy: 10_000_000 },
    orders: [buildOrder({ id: "1", price: 5_000_000, startAmount: 0.001 })],
  }),
  opts: {
    token?: string;
    controlEnabled?: boolean;
    streamHoldLimit?: number;
    clockMode?: ClockMode;
  } = {},
) {
  const store = new SessionStore(state, {
    path: null,
    fillMode: "manual",
    clockMode: opts.clockMode,
  });
  const fastify = await buildServer({
    store,
    logger: false,
    controlEnabled: opts.controlEnabled ?? true,
    controlToken: opts.token,
    streamHoldLimit: opts.streamHoldLimit,
  });
  return { fastify, store };
}

describe("GET/POST /_control without BITBANK_MOCK_CONTROL", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  it("returns 404 when control is disabled", async () => {
    const { fastify } = await buildControl(buildState(), { controlEnabled: false });
    cleanups.push(async () => {
      await fastify.close();
    });
    const res = await fastify.inject({ method: "GET", url: "/_control/state" });
    expect(res.statusCode).toBe(404);
  });
});

describe("/_control routes", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  async function setup(
    state?: Parameters<typeof buildControl>[0],
    opts?: Parameters<typeof buildControl>[1],
  ) {
    const r = await buildControl(state, opts);
    cleanups.push(async () => {
      await r.fastify.close();
    });
    return r;
  }

  it("returns state on loopback", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({ method: "GET", url: "/_control/state" });
    expect(res.statusCode).toBe(200);
    // PaperState に、状態ファイルへの書き出しの状況と足の取得の状況を添えて返す。
    expect(res.json()).toEqual({
      ...store.state(),
      persist: store.persistHealth(),
      candles: store.candlesHealth(),
    });
    expect(res.json().persist).toEqual({ lastError: null, consecutiveFailures: 0 });
    // 一度も取りに行っていない状態。`fillMode` があるので、manual だから取りに行って
    // いないのか、market でまだ機会が無いだけなのかを応答だけで読み分けられる。
    expect(res.json().candles).toEqual({
      lastError: null,
      consecutiveFailures: 0,
      lastSuccessAt: null,
      fillMode: "manual",
    });
  });

  // `persist` と `candles` は PaperState の一部ではない。PaperStateSchema は不明なキーを
  // 落とすので、この応答をそのまま状態ファイルへ書き戻しても読み込みは通る。
  it("応答をそのまま状態ファイルへ書き戻しても読み込める", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({ method: "GET", url: "/_control/state" });
    expect(res.json().persist).toBeDefined();
    expect(res.json().candles).toBeDefined();

    const dir = await mkdtemp(join(tmpdir(), "bitbank-mock-control-"));
    try {
      const path = join(dir, "state.json");
      await writeFile(path, JSON.stringify(res.json(), null, 2));
      expect(await loadState(path)).toEqual({ success: true, data: store.state() });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("forbids non-loopback when no token is configured", async () => {
    const { fastify } = await setup();
    const res = await fastify.inject({
      method: "GET",
      url: "/_control/state",
      remoteAddress: "10.0.0.8",
    });
    expect(res.statusCode).toBe(403);
  });

  it("forbids non-loopback without a token", async () => {
    const { fastify } = await setup(undefined, { token: "secret" });
    const res = await fastify.inject({
      method: "GET",
      url: "/_control/state",
      remoteAddress: "10.0.0.8",
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "FORBIDDEN" });
  });

  it("allows non-loopback with the matching token", async () => {
    const { fastify } = await setup(undefined, { token: "secret" });
    const res = await fastify.inject({
      method: "GET",
      url: "/_control/state",
      remoteAddress: "10.0.0.8",
      headers: { "x-control-token": "secret" },
    });
    expect(res.statusCode).toBe(200);
  });

  // 誤ったトークンは、違う位置・違う長さのどちらでも同じ 403 になる。
  it.each([["secreT"], ["Secret"], ["s"], ["secret "], ["secretsecret"]])(
    "forbids non-loopback with a wrong token: %s",
    async (token) => {
      const { fastify } = await setup(undefined, { token: "secret" });
      const res = await fastify.inject({
        method: "GET",
        url: "/_control/state",
        remoteAddress: "10.0.0.8",
        headers: { "x-control-token": token },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "FORBIDDEN" });
    },
  );

  // 同名ヘッダが 2 行来ると Node は request.headers 側で ", " 繋ぎの 1 本にするので、
  // 繋いだ結果が設定値と一致し得る。行数は生ヘッダで数えて 1 本のときだけ受ける。
  it("takes the token only when exactly one header line carries it", () => {
    /** 生ヘッダだけを持つ最小の request を作る（`controlTokenHeader` はそこしか見ない）。 */
    const withRaw = (rawHeaders: string[]) =>
      ({ raw: { rawHeaders } }) as unknown as Parameters<typeof controlTokenHeader>[0];
    expect(controlTokenHeader(withRaw(["Host", "x", "X-Control-Token", "secret"]))).toBe("secret");
    expect(controlTokenHeader(withRaw(["host", "x", "x-control-token", "secret"]))).toBe("secret");
    expect(controlTokenHeader(withRaw(["Host", "x"]))).toBeNull();
    expect(
      controlTokenHeader(withRaw(["X-Control-Token", "part1", "X-Control-Token", "part2"])),
    ).toBeNull();
  });

  // 許可判定はソケットの対向アドレスだけを見る。trustProxy を有効にしたサーバでも
  // X-Forwarded-For でループバックを騙れない（buildServer は trustProxy を設定しないが、
  // 判定が request.ip に依存していると、有効にした瞬間に境界が消える）。
  it("ignores X-Forwarded-For even when the server trusts proxies", async () => {
    const store = new SessionStore(buildState(), { path: null, fillMode: "manual" });
    const fastify = Fastify({ logger: false, trustProxy: true });
    fastify.decorate("store", store);
    await fastify.register(controlRoutes, {
      prefix: "/_control",
      token: "secret",
      faults: new FaultInjector(store),
    });
    cleanups.push(async () => {
      await fastify.close();
    });
    for (const forwarded of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "127.0.0.1, 10.0.0.8"]) {
      const res = await fastify.inject({
        method: "GET",
        url: "/_control/state",
        remoteAddress: "10.0.0.8",
        headers: { "x-forwarded-for": forwarded },
      });
      expect(res.statusCode).toBe(403);
    }
  });

  it("fills an active order completely", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      order: { status: string; executed_amount: string };
      trade: { amount: string };
    };
    expect(body.order.status).toBe("FULLY_FILLED");
    expect(body.order.executed_amount).toBe("0.0010");
    expect(body.trade.amount).toBe("0.0010");
    expect(activeOrders(store.state())).toHaveLength(0);
  });

  it("partially fills when amount is less than remaining", async () => {
    const { fastify } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { amount: 0.0004 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      order: {
        status: string;
        executed_amount: string;
        remaining_amount: string;
        average_price: string;
      };
    };
    expect(body.order.status).toBe("PARTIALLY_FILLED");
    expect(body.order.executed_amount).toBe("0.0004");
    expect(body.order.remaining_amount).toBe("0.0006");
    expect(body.order.average_price).toBe("5000000");
  });

  it("returns 404 when the order does not exist", async () => {
    const { fastify } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/999/fill",
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "ORDER_NOT_FOUND" });
  });

  it("returns 409 when the order is terminal", async () => {
    const { fastify } = await setup(
      buildState({
        orders: [
          buildOrder({
            id: "1",
            status: "CANCELED_UNFILLED",
            canceledAt: "2026-01-01T00:01:00.000Z",
          }),
        ],
      }),
    );
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "ORDER_NOT_ACTIVE", status: "CANCELED_UNFILLED" });
  });

  it("returns 400 when amount exceeds remaining", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { amount: 0.002 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_AMOUNT", remaining: 0.001 });
    expect(activeOrders(store.state())).toHaveLength(1);
  });

  /**
   * 残量ちょうどの数量指定（`docs/fidelity.md` の「control の fill / tick 検証」節）。
   *
   * 倍精度で計算すると `0.3 − 0.1` は `0.19999999999999998`、`9000.3 − 0.1` は
   * `9000.199999999999` になり、残量ちょうどの `0.2` / `9000.2` が残量超過に見える。
   * 数量は 10 進の文字列で正確に持つので、残量はちょうどの値になる。
   */
  it.each([
    { start: 0.3, first: 0.1, rest: 0.2, restText: "0.2000" },
    { start: 9000.3, first: 0.1, rest: 9000.2, restText: "9000.2000" },
  ])("$start から $first を約定した後、残量ちょうどの $rest を約定できる", async (c) => {
    const { fastify, store } = await setup(
      buildState({
        balances: { jpy: 0, btc: c.start },
        orders: [buildOrder({ id: "1", side: "sell", price: 5_000_000, startAmount: c.start })],
      }),
    );
    const first = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { amount: c.first },
    });
    expect(first.statusCode).toBe(200);
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { amount: c.rest },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { order: Record<string, unknown>; trade: Record<string, unknown> };
    expect(body.order.status).toBe("FULLY_FILLED");
    expect(body.order.remaining_amount).toBe("0.0000");
    expect(body.trade.amount).toBe(c.restText);
    expect(store.state().orders[0]?.executedAmount).toBe(String(c.start));
  });

  // 格子の上で 1 単位でも多ければ、従来どおり残量超過として断る（状態は変えない）。
  it("残量を格子の 1 単位でも超える数量は断る", async () => {
    const { fastify, store } = await setup(
      buildState({
        balances: { jpy: 0, btc: 0.3 },
        orders: [buildOrder({ id: "1", side: "sell", price: 5_000_000, startAmount: 0.3 })],
      }),
    );
    await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { amount: 0.1 },
    });
    const before = JSON.stringify(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { amount: 0.2001 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "INVALID_AMOUNT" });
    expect(JSON.stringify(store.state())).toBe(before);
  });

  it("returns 400 when amount has extra digits", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { amount: 0.00001 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_AMOUNT", remaining: 0.001 });
    expect(store.state().trades).toHaveLength(0);
  });

  // 倍精度では発注数量 1e15 の付近の 1 ulp が 0.125 で、0.0001 を約定済み数量に足しても
  // 値が変わらなかった。数量は正確に持つので、上限付近でも最小単位の部分約定が残量に反映される。
  it("上限付近の注文でも最小単位の部分約定を反映する", async () => {
    const executed = "999999999999999.875";
    const state = buildState({
      balances: { jpy: executed, btc: "0.125" },
      orders: [
        buildOrder({
          side: "sell",
          price: 1,
          startAmount: "1000000000000000",
          executedAmount: executed,
          executedNotional: executed,
          status: "PARTIALLY_FILLED",
        }),
      ],
      trades: [buildTrade({ side: "sell", amount: executed, price: 1, feeQuote: 0 })],
    });
    const { fastify, store } = await setup(state);
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { amount: 0.0001 },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().order.remaining_amount).toBe("0.1249");
    expect(store.state().balances.btc).toBe("0.1249");
    expect(store.state().orders[0]?.executedAmount).toBe("999999999999999.8751");

    // 残量すべてなら約定し、btc の残高は 0 になる。
    const all = await fastify.inject({ method: "POST", url: "/_control/orders/1/fill" });
    expect(all.statusCode).toBe(200);
    expect(store.state().balances.btc).toBe("0");
    expect(store.state().orders[0]?.status).toBe("FULLY_FILLED");
  });

  it("returns 400 when a supplied fill price has extra digits", async () => {
    const { fastify, store } = await setup(
      buildState({
        balances: { jpy: 0, btc: 0.001 },
        orders: [buildOrder({ id: "1", side: "sell", price: 5_000_000, startAmount: 0.001 })],
      }),
    );
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { price: 5_000_000.5 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_PRICE" });
    expect(store.state().trades).toHaveLength(0);
  });

  /**
   * `fill` の `price` / `amount` の **0 と負**。
   *
   * 既存は `amount` が残量超過（`0.002`）と桁溢れ（`0.00001`）、`price` が桁溢れと
   * `Infinity` だけで、**0 と負をどちらも通っていなかった**。そのため
   * `price <= 0` を `< 0` に、`amount <= 0` を `< 0` に変えても 1 件も落ちない（実測）。
   *
   * 0 を通すと、約定価格 0 の trade や数量 0 の trade が state に残る。
   * `docs/fidelity.md` の「control の fill / tick 検証」節が
   * 「`amount` が非正…は 400 `INVALID_AMOUNT`」「`price` が非正・非有限は 400
   * `INVALID_PRICE`」と明記している挙動である。
   */
  it.each([
    ["price が 0", { price: 0 }, "INVALID_PRICE"],
    ["price が負", { price: -1 }, "INVALID_PRICE"],
    ["amount が 0", { amount: 0 }, "INVALID_AMOUNT"],
    ["amount が負", { amount: -0.001 }, "INVALID_AMOUNT"],
    // 0 でないのに最小単位へ丸めると 0 になる値。改訂前は数量 `"0.0000"`・価格 `"0"` の約定が残った。
    ["amount が最小単位に満たない", { amount: 5e-13 }, "INVALID_AMOUNT"],
    ["price が最小単位に満たない", { price: 5e-9 }, "INVALID_PRICE"],
  ])("fill は %s を断り、状態を変えない", async (_label, payload, error) => {
    const { fastify, store } = await setup();
    const before = JSON.stringify(store.state());

    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error });
    expect(JSON.stringify(store.state())).toBe(before);
  });

  // Number() で読むと true は 1、"0x10" は 16、[0.0005] は 0.0005 になり、約定してしまう。
  it.each([
    ["price が true", { price: true }, "INVALID_PRICE"],
    ["price が 16 進表記", { price: "0x10" }, "INVALID_PRICE"],
    ["price が配列", { price: [16] }, "INVALID_PRICE"],
    ["amount が配列", { amount: [0.0005] }, "INVALID_AMOUNT"],
    ["amount が true", { amount: true }, "INVALID_AMOUNT"],
  ])(
    "fill は数値として読めない %s を受け付けず、状態を変えない",
    async (_label, payload, error) => {
      const { fastify, store } = await setup();
      const before = JSON.stringify(store.state());
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/orders/1/fill",
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error });
      expect(JSON.stringify(store.state())).toBe(before);
    },
  );

  it("fill は 10 進表記の文字列の price と amount を数値として読む", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { price: "4900000", amount: "0.0005" },
    });
    expect(res.statusCode).toBe(200);
    expect(store.state().trades).toMatchObject([{ price: "4900000", amount: "0.0005" }]);
  });

  // 0.0001 + 0.0002 は倍精度で 0.00030000000000000003。価格も数量も桁の格子点へ寄せて約定する。
  it("fill は倍精度の誤差を含む数値の price と amount を桁へ寄せる", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { price: 4899999.999999999, amount: 0.0001 + 0.0002 },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(store.state().trades).toMatchObject([{ price: "4900000", amount: "0.0003" }]);
    expect(store.state().orders[0]?.executedAmount).toBe("0.0003");
  });

  /** 文字列は倍精度を通らないので寄せない（`docs/fidelity.md` の「数量・価格の精度」節）。 */
  it.each([
    ["price", { price: "4899999.999999999" }, "INVALID_PRICE"],
    ["amount", { amount: "0.00030000000000000003" }, "INVALID_AMOUNT"],
  ])("fill は桁から外れた文字列の %s を 400 にする", async (_label, payload, error) => {
    const { fastify, store } = await setup();
    const before = store.state();
    const res = await fastify.inject({ method: "POST", url: "/_control/orders/1/fill", payload });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error });
    expect(store.state()).toEqual(before);
  });

  it("returns 400 when price is not a finite positive number", async () => {
    const { fastify } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { price: Number.POSITIVE_INFINITY },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_PRICE" });
  });

  describe("POST /_control/orders/:order_id/reject", () => {
    /** jpy の `locked_amount`（`GET /v1/user/assets` の見え方）。 */
    async function lockedJpy(fastify: Awaited<ReturnType<typeof setup>>["fastify"]) {
      const res = await fastify.inject({ method: "GET", url: "/v1/user/assets" });
      const assets = res.json().data.assets as Array<{ asset: string; locked_amount: string }>;
      return assets.find((a) => a.asset === "jpy")?.locked_amount;
    }

    it("UNFILLED の注文を REJECTED にし、GET order と同じ注文を素の JSON で返す。ロックが外れる", async () => {
      const { fastify, store } = await setup();
      const balances = store.state().balances;
      expect(await lockedJpy(fastify)).toBe("5006.0000");

      const res = await fastify.inject({ method: "POST", url: "/_control/orders/1/reject" });

      expect(res.statusCode).toBe(200);
      const body = res.json() as { order: { status: string; executed_amount: string } };
      // fill の `{ order, trade }` と違い、約定が起きないので `order` だけ。
      expect(Object.keys(body)).toEqual(["order"]);
      expect(body.order.status).toBe("REJECTED");
      expect(body.order.executed_amount).toBe("0.0000");
      const fetched = await fastify.inject({
        method: "GET",
        url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
      });
      expect(body.order).toEqual(fetched.json().data);

      expect(store.state().orders[0]).toMatchObject({ status: "REJECTED", canceledAt: null });
      expect(activeOrders(store.state())).toHaveLength(0);
      expect(store.state().trades).toEqual([]);
      // 残高は動かさず、ロックだけが外れる（ロックは active な注文から計算する）。
      expect(store.state().balances).toEqual(balances);
      expect(await lockedJpy(fastify)).toBe("0.0000");
    });

    it("INACTIVE の注文も REJECTED にする", async () => {
      const { fastify, store } = await setup(
        buildState({ orders: [buildOrder({ id: "1", status: "INACTIVE" })] }),
      );
      const res = await fastify.inject({ method: "POST", url: "/_control/orders/1/reject" });
      expect(res.statusCode).toBe(200);
      expect(res.json().order.status).toBe("REJECTED");
      expect(store.state().orders[0]?.status).toBe("REJECTED");
    });

    it("存在しない注文は 404 ORDER_NOT_FOUND で、状態を変えない", async () => {
      const { fastify, store } = await setup();
      const before = JSON.stringify(store.state());
      const res = await fastify.inject({ method: "POST", url: "/_control/orders/999/reject" });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "ORDER_NOT_FOUND" });
      expect(JSON.stringify(store.state())).toBe(before);
    });

    /**
     * 受け付けるのは `UNFILLED` と `INACTIVE` だけ。**部分約定済みを断るのは不変量 2**
     * （`REJECTED` の約定量は 0）のためで、終端の 4 状態は不変量 4（終端は以後変わらない）の
     * ため。`REJECTED` 自身も 2 度目は断る。
     */
    it.each<[OrderStatus, OrderInput]>([
      ["PARTIALLY_FILLED", { executedAmount: 0.0004, executedNotional: 2_000 }],
      ["FULLY_FILLED", { executedAmount: 0.001, executedNotional: 5_000 }],
      ["CANCELED_UNFILLED", { canceledAt: "2026-01-01T00:01:00.000Z" }],
      [
        "CANCELED_PARTIALLY_FILLED",
        {
          executedAmount: 0.0004,
          executedNotional: 2_000,
          canceledAt: "2026-01-01T00:01:00.000Z",
        },
      ],
      ["REJECTED", {}],
    ])(
      "%s の注文は 409 ORDER_NOT_ACTIVE（status を添える）で断り、状態を変えない",
      async (status, overrides) => {
        const { fastify, store } = await setup(
          buildState({ orders: [buildOrder({ id: "1", status, ...overrides })] }),
        );
        const before = JSON.stringify(store.state());
        const res = await fastify.inject({ method: "POST", url: "/_control/orders/1/reject" });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: "ORDER_NOT_ACTIVE", status });
        expect(JSON.stringify(store.state())).toBe(before);
      },
    );

    it("REJECTED にした注文の取消は cancel_order も cancel_orders も 50009 で、1 件も取り消さない", async () => {
      const { fastify, store } = await setup(
        buildState({
          orders: [buildOrder({ id: "1" }), buildOrder({ id: "2" })],
        }),
      );
      const rejected = await fastify.inject({ method: "POST", url: "/_control/orders/1/reject" });
      expect(rejected.statusCode).toBe(200);

      const single = await fastify.inject({
        method: "POST",
        url: "/v1/user/spot/cancel_order",
        payload: { pair: "btc_jpy", order_id: 1 },
      });
      expect(single.json()).toEqual({ success: 0, data: { code: 50009 } });
      // active な 2 と混ぜても、終端が混ざった一括取消は 1 件も取り消さない。
      const batch = await fastify.inject({
        method: "POST",
        url: "/v1/user/spot/cancel_orders",
        payload: { pair: "btc_jpy", order_ids: [2, 1] },
      });
      expect(batch.json()).toEqual({ success: 0, data: { code: 50009 } });
      expect(store.state().orders.map((o) => o.status)).toEqual(["REJECTED", "UNFILLED"]);
    });

    // fill と同じく /_control/ の中に閉じる。互換ルートの仕様に混ざらない。
    it("非ループバックは 403、control 無効時は 404 で、どちらも状態を変えない", async () => {
      const { fastify, store } = await setup(undefined, { token: "secret" });
      const before = JSON.stringify(store.state());
      const forbidden = await fastify.inject({
        method: "POST",
        url: "/_control/orders/1/reject",
        remoteAddress: "10.0.0.8",
      });
      expect(forbidden.statusCode).toBe(403);
      expect(JSON.stringify(store.state())).toBe(before);

      const { fastify: disabled, store: disabledStore } = await setup(undefined, {
        controlEnabled: false,
      });
      const notFound = await disabled.inject({ method: "POST", url: "/_control/orders/1/reject" });
      expect(notFound.statusCode).toBe(404);
      expect(disabledStore.state().orders[0]?.status).toBe("UNFILLED");
    });
  });

  it("ticks matching orders from a synthetic price", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "btc_jpy", price: 4_900_000 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { filled: unknown[] };
    expect(body.filled).toHaveLength(1);
    expect(activeOrders(store.state())).toHaveLength(0);
  });

  // 互換ルートと同じ pairAssets で弾く。状態ファイル由来の文字種が不正なペアを
  // runTick へ渡すと applyFill が失敗して tick ごと断られるので、ここで 400 にする。
  it.each([["../../admin_jpy"], ["btc?a=1_jpy"], ["btc#frag_jpy"], ["btc_jpy_x"], [""]])(
    "rejects a malformed pair without filling: %s",
    async (pair) => {
      const { fastify, store } = await setup();
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/tick",
        payload: { pair, price: 4_900_000 },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "INVALID_PAIR" });
      expect(activeOrders(store.state())).toHaveLength(1);
    },
  );

  // 状態ファイルから読んだ不正なペアの注文へ tick しても 500 にはならない。
  it("returns 400 instead of 500 for an order carrying a malformed pair", async () => {
    const { fastify, store } = await setup(
      buildState({
        balances: { jpy: 10_000_000, btc: 1 },
        orders: [buildOrder({ id: "1", pair: "../../admin_jpy", side: "sell", price: 5_000_000 })],
      }),
    );
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "../../admin_jpy", price: 6_000_000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_PAIR" });
    expect(activeOrders(store.state())).toHaveLength(1);
  });

  it("rejects an invalid candle without filling", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: {
        pair: "btc_jpy",
        candle: { open: 1, high: Number.POSITIVE_INFINITY, low: 1, close: 1 },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_CANDLE" });
    expect(activeOrders(store.state())).toHaveLength(1);
  });

  it("rejects a candle with non-finite volume", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "btc_jpy", candle: { open: 1, high: 1, low: 1, close: 1, vol: "invalid" } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_CANDLE" });
    expect(activeOrders(store.state())).toHaveLength(1);
  });

  it.each([
    ["price が true", { price: true }],
    ["price が 16 進表記", { price: "0x3e8" }],
    ["price が空文字", { price: "" }],
    ["足の値が真偽値", { candle: { open: true, high: true, low: true, close: true } }],
    ["足の値が配列", { candle: { open: [1], high: [1], low: [1], close: [1] } }],
    ["足の vol が空文字", { candle: { open: 1, high: 1, low: 1, close: 1, vol: "" } }],
    [
      "足の timestamp が 16 進表記",
      { candle: { open: 1, high: 1, low: 1, close: 1, timestamp: "0x1" } },
    ],
  ])("tick は数値として読めない %s を受け付けず、状態を変えない", async (_label, payload) => {
    const { fastify, store } = await setup();
    const before = JSON.stringify(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "btc_jpy", ...payload },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_CANDLE" });
    expect(JSON.stringify(store.state())).toBe(before);
  });

  it("tick は 10 進表記の文字列の足を数値として読む", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: {
        pair: "btc_jpy",
        candle: { open: "5000000", high: "5000000", low: "4900000", close: "4950000", vol: "1.5" },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(store.state().trades).toHaveLength(1);
  });

  /**
   * 足の価格は倍精度に直さず、10 進のまま指値と比べる。倍精度では 999999999999999.01 が
   * 999999999999999 になり、指値ちょうどまで下がったとみなして買いを約定させていた。
   */
  it.each([
    ["price", { price: "999999999999999.01" }],
    [
      "candle",
      {
        candle: {
          open: "999999999999999.01",
          high: "999999999999999.01",
          low: "999999999999999.01",
          close: "999999999999999.01",
        },
      },
    ],
  ])("tick は指値をわずかに上回る文字列の %s で買いを約定させない", async (_label, payload) => {
    const state = buildState({
      balances: { jpy: "1001200000000000" },
      orders: [buildOrder({ side: "buy", price: "999999999999999", startAmount: 1 })],
      nextOrderSeq: 2,
    });
    const { fastify, store } = await setup(state);
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "btc_jpy", ...payload },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().filled).toEqual([]);
    expect(store.state().orders[0]?.status).toBe("UNFILLED");

    const touched = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "btc_jpy", price: "999999999999999" },
    });
    expect(touched.json().filled).toHaveLength(1);
  });

  // Date の表現範囲を超える timestamp は有限でも足として使えない。runTick の
  // new Date(nowMs).toISOString() が RangeError になり 500 を返していた経路。
  it.each([[1e20], [8.64e15], [-1e20]])(
    "rejects a candle timestamp outside the Date range without filling: %s",
    async (timestamp) => {
      const { fastify, store } = await setup();
      const before = JSON.stringify(store.state());
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/tick",
        payload: { pair: "btc_jpy", candle: { open: 1, high: 1, low: 1, close: 1, timestamp } },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "INVALID_CANDLE" });
      expect(JSON.stringify(store.state())).toBe(before);
    },
  );

  // ---- control の時計（lastTickAt）が実時間から無制限に離れないこと ----
  //
  // 進む経路は 2 つ（足の timestamp と tick ごとの 60 秒の単調前進）で、上限
  // （MAX_CLOCK_AHEAD_MS = 24 時間）は両方に効く。片方だけではもう片方から進む。

  // (b) 単調前進。1 tick 60 秒なので 1440 回で上限に届く。それを越える回数を回しても
  // 時計は上限の内側に留まり、越える tick は 400 で断られる（状態は変えない）。
  it("keeps lastTickAt within the cap however many times tick repeats", async () => {
    const { fastify, store } = await setup(buildState());
    const ticks = 1600;
    let refused = 0;
    let lastRefusal: unknown = null;
    for (let i = 0; i < ticks; i++) {
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/tick",
        payload: { pair: "btc_jpy", price: 1000 },
      });
      if (res.statusCode !== 200) {
        refused += 1;
        lastRefusal = res.json();
        expect(res.statusCode).toBe(400);
      }
    }
    // 1440 回分は今までどおり通り、残りが断られる。
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(ticks);
    expect(lastRefusal).toMatchObject({ error: "CLOCK_TOO_FAR_AHEAD" });
    const ahead = Date.parse(store.state().lastTickAt) - Date.now();
    expect(ahead).toBeLessThanOrEqual(MAX_CLOCK_AHEAD_MS);
  });

  // 断られた tick は状態を変えない（時計も注文も動かない）。
  it("leaves state untouched when a tick is refused at the cap", async () => {
    const { fastify, store } = await setup(
      buildState({ lastTickAt: new Date(Date.now() + MAX_CLOCK_AHEAD_MS).toISOString() }),
    );
    const before = JSON.stringify(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "btc_jpy", price: 1000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "CLOCK_TOO_FAR_AHEAD" });
    expect(JSON.stringify(store.state())).toBe(before);
  });

  // 状態ファイル由来の `lastTickAt` が日付として読めなくても、tick は 500 にならない。
  // 改訂前は `NaN` が足の既定の `timestamp` と tick の後の時計に流れ、`toISOString()` が投げていた
  // （実時刻モードは読めない `lastTickAt` でも起動する。仮想時計は起動時に断る）。
  it.each([
    ["price だけ", { price: 4_999_000 }],
    ["timestamp の無い足", { candle: { open: 1, high: 1, low: 1, close: 1 } }],
  ])("ticks from real time when lastTickAt is unparseable: %s", async (_label, payload) => {
    const { fastify, store } = await setup(
      buildState({
        lastTickAt: "not-a-date",
        balances: { jpy: 10_000_000 },
        orders: [buildOrder({ id: "1", price: 5_000_000, startAmount: 0.001 })],
      }),
    );
    const before = Date.now();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "btc_jpy", ...payload },
    });
    const after = Date.now();
    expect(res.statusCode).toBe(200);
    expect((res.json() as { filled: unknown[] }).filled).toHaveLength(1);
    // 前進の下限（`lastTickAt + 60 秒`）を置けないので、時計は実時刻になる。
    const clock = Date.parse(store.state().lastTickAt);
    expect(clock).toBeGreaterThanOrEqual(before);
    expect(clock).toBeLessThanOrEqual(after);
  });

  // (a) 足の timestamp。Date の表現範囲には収まるが実時間から遠すぎる値は、
  // 上の Date 範囲の検査（INVALID_CANDLE）とは別の CANDLE_TOO_FAR_AHEAD で断る。
  it.each([[4e12], [1e15]])(
    "rejects a candle timestamp too far ahead of real time without touching state: %s",
    async (timestamp) => {
      const { fastify, store } = await setup();
      const before = JSON.stringify(store.state());
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/tick",
        payload: { pair: "btc_jpy", candle: { open: 1, high: 1, low: 1, close: 1, timestamp } },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "CANDLE_TOO_FAR_AHEAD" });
      expect(JSON.stringify(store.state())).toBe(before);
    },
  );

  // 上限の内側なら先の足も今までどおり通る（境界の直下）。
  it("still accepts a candle just inside the cap", async () => {
    const { fastify, store } = await setup(buildState());
    const timestamp = Date.now() + MAX_CLOCK_AHEAD_MS - 60_000;
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "btc_jpy", candle: { open: 1, high: 1, low: 1, close: 1, timestamp } },
    });
    expect(res.statusCode).toBe(200);
    expect(Date.parse(store.state().lastTickAt)).toBe(timestamp);
  });

  /**
   * 上限（実時刻 + 24 時間）の**ちょうど**を踏む。
   *
   * 上の 3 件はいずれも境界から 60 秒離れている（`lastTickAt` を上限に置いて 60 秒の
   * 前進で越える形、`+ MAX_CLOCK_AHEAD_MS - 60_000`、`+ MAX_CLOCK_AHEAD_MS + 60_000`）。
   * そのため `nowMs > maxMs` / `candle.timestamp > maxMs` / `ms > maxMs` の 3 箇所を
   * すべて `>=` に変えても 1 件も落ちない（実測）。README と対応表が「24 時間まで」と
   * 明記している挙動なので、その "まで" が inclusive か exclusive かは契約である。
   *
   * `maxMs` はハンドラ内の `Date.now()` から作るので、実時刻のままでは 1 ミリ秒を
   * 狙えない。**`Date` だけを固定して踏む**——`toFake` を絞らずに `useFakeTimers()` と
   * すると下の 3 件が揃って失敗し、このファイルの実行が 1.5 秒から 16.5 秒へ伸びる
   * （タイマまで偽物になって fastify 内部の待ちが進まず、テストのタイムアウトに
   * 当たる。実測）。
   */
  describe("上限ちょうどの境界", () => {
    const FIXED = Date.parse("2026-06-01T00:00:00.000Z");
    const maxMs = FIXED + MAX_CLOCK_AHEAD_MS;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(FIXED);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("tick: 60 秒の前進が上限ちょうどに着くなら通し、1 ミリ秒超えたら断る", async () => {
      // `nowMs = max(realNow, lastMs + 60_000)` なので、`lastTickAt` を「上限 − 60 秒」に
      // 置くと前進後がちょうど上限になる。
      const tickFrom = async (lastTickAtMs: number) => {
        const { fastify, store } = await setup(
          buildState({ lastTickAt: new Date(lastTickAtMs).toISOString() }),
        );
        const before = JSON.stringify(store.state());
        const res = await fastify.inject({
          method: "POST",
          url: "/_control/tick",
          payload: { pair: "btc_jpy", price: 1000 },
        });
        return { res, store, before };
      };

      const exact = await tickFrom(maxMs - 60_000);
      expect(exact.res.statusCode).toBe(200);
      expect(Date.parse(exact.store.state().lastTickAt)).toBe(maxMs);

      const over = await tickFrom(maxMs - 60_000 + 1);
      expect(over.res.statusCode).toBe(400);
      expect(over.res.json()).toMatchObject({ error: "CLOCK_TOO_FAR_AHEAD" });
      expect(JSON.stringify(over.store.state())).toBe(over.before);
    });

    it("tick: 足の timestamp が上限ちょうどなら通し、1 ミリ秒超えたら断る", async () => {
      const tickWithTimestamp = async (timestamp: number) => {
        const { fastify, store } = await setup(buildState());
        const before = JSON.stringify(store.state());
        const res = await fastify.inject({
          method: "POST",
          url: "/_control/tick",
          payload: { pair: "btc_jpy", candle: { open: 1, high: 1, low: 1, close: 1, timestamp } },
        });
        return { res, store, before };
      };

      const exact = await tickWithTimestamp(maxMs);
      expect(exact.res.statusCode).toBe(200);
      expect(Date.parse(exact.store.state().lastTickAt)).toBe(maxMs);

      const over = await tickWithTimestamp(maxMs + 1);
      expect(over.res.statusCode).toBe(400);
      expect(over.res.json()).toMatchObject({ error: "CANDLE_TOO_FAR_AHEAD" });
      expect(JSON.stringify(over.store.state())).toBe(over.before);
    });

    it("clock: 上限ちょうどへは動かせて、1 ミリ秒超えたら断る", async () => {
      const setClock = async (lastTickAt: number) => {
        const { fastify, store } = await setup(buildState());
        const before = JSON.stringify(store.state());
        const res = await fastify.inject({
          method: "POST",
          url: "/_control/clock",
          payload: { lastTickAt },
        });
        return { res, store, before };
      };

      const exact = await setClock(maxMs);
      expect(exact.res.statusCode).toBe(200);
      expect(Date.parse(exact.store.state().lastTickAt)).toBe(maxMs);

      const over = await setClock(maxMs + 1);
      expect(over.res.statusCode).toBe(400);
      expect(over.res.json()).toMatchObject({ error: "CLOCK_TOO_FAR_AHEAD" });
      expect(JSON.stringify(over.store.state())).toBe(over.before);
    });
  });

  // 過去の足を流し直す用途は塞がない。上限は先の側だけに効く。
  it("still accepts a past timestamp and fills from it", async () => {
    const { fastify, store } = await setup();
    const timestamp = Date.now() - 60 * 60 * 1000;
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: {
        pair: "btc_jpy",
        candle: { open: 4_900_000, high: 4_900_000, low: 4_900_000, close: 4_900_000, timestamp },
      },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { filled: unknown[] }).filled).toHaveLength(1);
    expect(activeOrders(store.state())).toHaveLength(0);
  });

  // (b) の意図: 足は 1 分足なので、同じ実時刻に 2 本注入されても別の窓に落ちなければ
  // ならない。上限を入れても、上限に当たらない限りこの 60 秒の前進は変わらない。
  it("keeps two candles injected at the same wall clock in separate windows", async () => {
    const { fastify, store } = await setup(
      buildState({
        balances: { jpy: 10_000_000 },
        orders: [
          buildOrder({ id: "1", price: 5_000_000, startAmount: 0.001 }),
          buildOrder({ id: "2", price: 4_000_000, startAmount: 0.001 }),
        ],
      }),
    );
    const tick = (price: number) =>
      fastify.inject({
        method: "POST",
        url: "/_control/tick",
        payload: { pair: "btc_jpy", price },
      });
    // 1 本目は注文 1 だけ、2 本目は注文 2 だけに当たる価格を選ぶ。
    const first = (await tick(4_500_000)).json() as { filled: unknown[]; lastTickAt: string };
    const second = (await tick(3_500_000)).json() as { filled: unknown[]; lastTickAt: string };
    expect(first.filled).toHaveLength(1);
    expect(second.filled).toHaveLength(1);
    // 2 本目の窓は 1 本目より必ず 60 秒以上先にある（同じ窓には落ちない）。
    expect(Date.parse(second.lastTickAt) - Date.parse(first.lastTickAt)).toBeGreaterThanOrEqual(
      60_000,
    );
    const [t1, t2] = store.state().trades;
    expect(Date.parse(t2!.executedAt) - Date.parse(t1!.executedAt)).toBeGreaterThanOrEqual(60_000);
  });

  // ---- POST /_control/clock: 時計だけを戻す口 ----

  // 上限に当たった後の復旧。reset と違って注文・約定・残高は残る。
  it("rewinds the clock without dropping orders, trades or balances", async () => {
    // 約定済みの注文 2 とその trade を仕込む（buildState の trades は既定で空なので、
    // 仕込まないと「約定記録が残る」ことを検査できない）。
    const trade = buildTrade({ tradeId: "1", orderId: "2" });
    const { fastify, store } = await setup(
      buildState({
        lastTickAt: new Date(Date.now() + MAX_CLOCK_AHEAD_MS).toISOString(),
        balances: { jpy: 9_000_000, btc: 0.5 },
        orders: [
          buildOrder({ id: "1", price: 5_000_000, startAmount: 0.001 }),
          buildOrder({
            id: "2",
            price: 5_000_000,
            startAmount: 0.001,
            status: "FULLY_FILLED",
            executedAmount: 0.001,
            executedNotional: 5_000,
          }),
        ],
        trades: [trade],
        nextOrderSeq: 3,
        nextTradeSeq: 2,
      }),
    );
    const res = await fastify.inject({ method: "POST", url: "/_control/clock" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { lastTickAt: string; previousLastTickAt: string };
    expect(Math.abs(Date.parse(body.lastTickAt) - Date.now())).toBeLessThan(60_000);
    expect(body.previousLastTickAt).not.toBe(body.lastTickAt);
    expect(store.state().balances).toEqual({ jpy: "9000000", btc: "0.5" });
    expect(store.state().trades).toEqual([trade]);
    expect(activeOrders(store.state())).toHaveLength(1);
    // 戻した後は tick が通る。
    const after = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "btc_jpy", price: 1000 },
    });
    expect(after.statusCode).toBe(200);
  });

  it.each([
    ["2026-01-01T00:00:00.000Z" as unknown, Date.parse("2026-01-01T00:00:00.000Z")],
    [Date.parse("2026-01-01T00:00:00.000Z") as unknown, Date.parse("2026-01-01T00:00:00.000Z")],
    ["2026-01-01T09:00:00+09:00" as unknown, Date.parse("2026-01-01T00:00:00.000Z")],
    ["2026-01-01T00:00Z" as unknown, Date.parse("2026-01-01T00:00:00.000Z")],
    ["+002026-01-01T00:00:00.000Z" as unknown, Date.parse("2026-01-01T00:00:00.000Z")],
    ["2024-02-29T00:00:00.000Z" as unknown, Date.UTC(2024, 1, 29)],
  ])("accepts an ISO string or epoch ms for lastTickAt: %s", async (lastTickAt, expected) => {
    const { fastify, store } = await setup(buildState());
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/clock",
      payload: { lastTickAt },
    });
    expect(res.statusCode).toBe(200);
    expect(Date.parse(store.state().lastTickAt)).toBe(expected);
  });

  // 時計を戻す口も、時計を上限より先へは動かせない。
  it("refuses to set the clock past the cap and leaves state untouched", async () => {
    const { fastify, store } = await setup(buildState());
    const before = JSON.stringify(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/clock",
      payload: { lastTickAt: Date.now() + MAX_CLOCK_AHEAD_MS + 60_000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "CLOCK_TOO_FAR_AHEAD" });
    expect(JSON.stringify(store.state())).toBe(before);
  });

  it.each([["not a date"], [Number.NaN], [1e20], [{ ms: 1 }], [null]])(
    "rejects a malformed lastTickAt without touching state: %s",
    async (lastTickAt) => {
      const { fastify, store } = await setup(buildState());
      const before = JSON.stringify(store.state());
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/clock",
        payload: { lastTickAt },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "INVALID_CLOCK" });
      expect(JSON.stringify(store.state())).toBe(before);
    },
  );

  // Date.parse はタイムゾーンの無い日時をサーバのローカル時刻で読み、存在しない日付を翌月へ繰り越す。
  it.each([
    ["2026-01-01T00:00:00"],
    ["2026-01-01T00:00:00.000"],
    ["2026-01-01"],
    ["Jan 1 2026"],
    ["2026-01-01 00:00:00Z"],
    ["2026-01-01T00:00:00+0900"],
    ["2026-02-30T00:00:00.000Z"],
    ["2026-02-29T00:00:00.000Z"],
    ["2026-04-31T00:00:00.000Z"],
    ["2026-13-01T00:00:00.000Z"],
  ])(
    "タイムゾーンの無い日時、存在しない日付、ISO 形式でない文字列は 400 INVALID_CLOCK: %s",
    async (lastTickAt) => {
      const { fastify, store } = await setup(buildState());
      const before = JSON.stringify(store.state());
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/clock",
        payload: { lastTickAt },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "INVALID_CLOCK" });
      expect(JSON.stringify(store.state())).toBe(before);
    },
  );

  // 本文そのものが壊れている場合（配列・null・数値・文字列）は「本文なし」と区別して
  // 断る。`asRecord() ?? {}` だと現在時刻への巻き戻しが黙って走ってしまう。
  it.each([["[]"], ["null"], ['"s"'], ["123"]])(
    "rejects a malformed request body without touching state: %s",
    async (payload) => {
      const { fastify, store } = await setup(
        buildState({ lastTickAt: "2026-01-01T00:00:00.000Z" }),
      );
      const before = JSON.stringify(store.state());
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/clock",
        headers: { "content-type": "application/json" },
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "INVALID_CLOCK" });
      expect(JSON.stringify(store.state())).toBe(before);
    },
  );

  // 時計を戻す口は /_control/ の中に閉じる。非ループバックからの境界は他の口と同じで、
  // control 無効時はルート自体が登録されない（= 互換ルートの仕様に混ざらない）。
  it("keeps the clock route inside the /_control boundary", async () => {
    const { fastify } = await setup(undefined, { token: "secret" });
    const forbidden = await fastify.inject({
      method: "POST",
      url: "/_control/clock",
      remoteAddress: "10.0.0.8",
    });
    expect(forbidden.statusCode).toBe(403);
    const { fastify: disabled } = await setup(buildState(), { controlEnabled: false });
    const notFound = await disabled.inject({ method: "POST", url: "/_control/clock" });
    expect(notFound.statusCode).toBe(404);
  });

  // 資産キーは互換ルートが作るペアのセグメントと同じ文字種だけ通す。通してしまうと
  // GET /v1/user/assets の asset にそのまま現れ、状態ファイルにも残る。
  it.each([
    ['{"balances":{"":1}}'],
    ['{"balances":{"BTC":1}}'],
    ['{"balances":{"btc jpy":1}}'],
    ['{"balances":{"btc\\n2026-01-01 INFO injected":1}}'],
    ['{"balances":{"../../etc/passwd":1}}'],
  ])("rejects a malformed asset key without touching state: %s", async (payload) => {
    const { fastify, store } = await setup();
    const before = JSON.stringify(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/reset",
      headers: { "content-type": "application/json" },
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_BALANCES" });
    expect(JSON.stringify(store.state())).toBe(before);
  });

  // __proto__ はルートへ届く前に Fastify の JSON パーサが本文ごと弾く。
  it("rejects a body carrying a __proto__ key before the route sees it", async () => {
    const { fastify, store } = await setup();
    const before = JSON.stringify(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/reset",
      headers: { "content-type": "application/json" },
      payload: '{"balances":{"__proto__":1}}',
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(store.state())).toBe(before);
    expect(Object.getPrototypeOf(store.state().balances)).toBe(Object.prototype);
  });

  /**
   * `reset` の **0 は妥当な値**なので通す。ここだけ他の 0 境界と向きが逆である。
   *
   * 既存の「resets state」は `initialJpy: 50_000` / `balances: { jpy: 50_000, btc: 1 }`
   * しか渡していないので、`initialJpy < 0` を `<= 0` に、`balances` の値の
   * `amount < 0` を `<= 0` に変えても 1 件も落ちない（実測）。**残高 0 の口座から
   * 始めるシナリオが黙って断られるようになる**——発注が残高不足で弾かれることを
   * 確かめる筋では普通に使う値である。
   */
  it("reset は initialJpy 0 と残高 0 を受け付ける", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/reset",
      payload: { initialJpy: 0, balances: { jpy: 0, btc: 0 } },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { initialJpy: string; balances: Record<string, string> };
    expect(body.initialJpy).toBe("0");
    expect(body.balances).toEqual({ jpy: "0", btc: "0" });
    // 応答だけでなく、書き込まれた状態も 0 になっていること。
    expect(store.state().initialJpy).toBe("0");
    expect(store.state().balances).toEqual({ jpy: "0", btc: "0" });
  });

  it.each([
    ["initialJpy が負", { initialJpy: -1 }],
    ["balances の値が負", { balances: { jpy: -1 } }],
  ])("reset は %s を断り、状態を変えない", async (_label, payload) => {
    const { fastify, store } = await setup();
    const before = JSON.stringify(store.state());

    const res = await fastify.inject({ method: "POST", url: "/_control/reset", payload });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_BALANCES" });
    expect(JSON.stringify(store.state())).toBe(before);
  });

  it("resets state", async () => {
    const { fastify } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/reset",
      payload: { initialJpy: 50_000, balances: { jpy: 50_000, btc: 1 } },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      orders: unknown[];
      balances: { jpy: string; btc: string };
      initialJpy: string;
    };
    expect(body.orders).toEqual([]);
    expect(body.balances).toEqual({ jpy: "50000", btc: "1" });
    expect(body.initialJpy).toBe("50000");
  });

  it("reset は 10 進表記の文字列を受け付け、末尾の 0 を除いて持つ", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/reset",
      payload: { initialJpy: "123.45", balances: { jpy: "123.450000", btc: "0.0000000001" } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      version: 4,
      initialJpy: "123.45",
      balances: { jpy: "123.45", btc: "0.0000000001" },
    });
    expect(store.state().balances).toEqual({ jpy: "123.45", btc: "0.0000000001" });
  });

  // 倍精度で送った 0.1 + 0.2 は 0.30000000000000004 になる。残高の桁の格子点へ寄せる。
  it("reset は倍精度の誤差を残高の桁へ寄せる", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/reset",
      payload: { balances: { jpy: 0, btc: 0.1 + 0.2 } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(store.state().balances).toEqual({ jpy: "0", btc: "0.3" });
  });

  it.each([
    ["jpy が小数 9 桁", { balances: { jpy: "0.123456789" } }],
    ["btc が小数 11 桁", { balances: { btc: "0.12345678901" } }],
    ["initialJpy が小数 9 桁", { initialJpy: 0.123456789 }],
    ["最小単位に満たない 0 でない値", { balances: { btc: "0.00000000001" } }],
    // 文字列は倍精度を通らないので寄せない。数値なら寄せる許容幅の内の値も受け付けない。
    ["許容幅の内で桁から外れた文字列", { balances: { btc: "0.30000000000000004" } }],
    ["許容幅の内で桁から外れた jpy の文字列", { balances: { jpy: "10000000.000000001" } }],
  ])("reset は残高の桁に収まらない値（%s）を 400 にし、状態を変えない", async (_l, payload) => {
    const { fastify, store } = await setup();
    const before = JSON.stringify(store.state());
    const res = await fastify.inject({ method: "POST", url: "/_control/reset", payload });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_BALANCES" });
    expect(JSON.stringify(store.state())).toBe(before);
  });
});

/**
 * private stream の保留・再送の口。WebSocket を通した見え方は
 * `tests/routes/private-stream.test.ts`、溜め方そのものは `tests/stream/hub.test.ts` が見る。
 * ここでは HTTP の形（本文・ステータス・検証）を、hub に直接足した購読者で確かめる。
 */
/**
 * 同じ PC のブラウザで開いた外部のページは、TCP の接続元がループバックになる。接続元だけで
 * 通すと、ページから `/_control/` を操作できる。`Origin` と `Host` で見分ける
 * （`docs/fidelity.md` の「control のアクセス境界」節）。
 */
describe("/_control/ と、ブラウザから届くリクエスト", () => {
  const FOREIGN = "http://attacker.invalid";

  async function withControl(
    token: string | undefined,
    run: (ctx: Awaited<ReturnType<typeof buildControl>>) => Promise<void>,
  ) {
    const ctx = await buildControl(undefined, { token });
    try {
      await run(ctx);
    } finally {
      await ctx.fastify.close();
    }
  }

  it("外部のページからの本文なしの POST /_control/reset は 403 で、状態を変えない", async () => {
    await withControl(undefined, async ({ fastify, store }) => {
      const before = store.state();
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/reset",
        headers: { origin: FOREIGN },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "FORBIDDEN" });
      expect(store.state()).toBe(before);
    });
  });

  it.each([
    ["POST", "/_control/reset"],
    ["POST", "/_control/tick"],
    ["POST", "/_control/clock"],
    ["POST", "/_control/orders/1/fill"],
    ["POST", "/_control/orders/1/reject"],
    ["POST", "/_control/stream/hold"],
    ["POST", "/_control/stream/release"],
    ["POST", "/_control/stream/disconnect"],
    ["POST", "/_control/stream/refuse"],
    ["POST", "/_control/stream/accept"],
    ["POST", "/_control/faults"],
    ["GET", "/_control/state"],
    ["GET", "/_control/stream/held"],
    ["GET", "/_control/faults"],
  ] as const)("外部のページからの %s %s は 403", async (method, url) => {
    await withControl(undefined, async ({ fastify, store }) => {
      const before = store.state();
      const res = await fastify.inject({ method, url, headers: { origin: FOREIGN } });
      expect(res.statusCode).toBe(403);
      expect(store.state()).toBe(before);
    });
  });

  it.each(["null", "", "http://localhost.attacker.invalid", `http://localhost:3000, ${FOREIGN}`])(
    "外部のページと読めない Origin（%s）は 403",
    async (origin) => {
      await withControl(undefined, async ({ fastify }) => {
        const res = await fastify.inject({
          method: "GET",
          url: "/_control/state",
          headers: { origin },
        });
        expect(res.statusCode).toBe(403);
      });
    },
  );

  it.each(["http://localhost:3000", "http://127.0.0.1:5173", "http://[::1]:8080"])(
    "手元のページ（Origin: %s）からは、トークンなしで通る",
    async (origin) => {
      await withControl(undefined, async ({ fastify }) => {
        const res = await fastify.inject({
          method: "GET",
          url: "/_control/state",
          headers: { origin },
        });
        expect(res.statusCode).toBe(200);
      });
    },
  );

  // DNS リバインディングでは、外部のドメイン名が 127.0.0.1 に解決される。ページから見て同じ
  // オリジンになるので GET に Origin は付かないが、Host は外部のドメイン名のままになる。
  it.each(["attacker.invalid", "attacker.invalid:14000", "localhost.attacker.invalid:14000"])(
    "Host がループバックでない（%s）リクエストは、接続元がループバックでも 403",
    async (host) => {
      await withControl(undefined, async ({ fastify, store }) => {
        const before = store.state();
        const read = await fastify.inject({
          method: "GET",
          url: "/_control/state",
          headers: { host },
        });
        expect(read.statusCode).toBe(403);
        const write = await fastify.inject({
          method: "POST",
          url: "/_control/reset",
          headers: { host },
        });
        expect(write.statusCode).toBe(403);
        expect(store.state()).toBe(before);
      });
    },
  );

  it.each(["localhost:14000", "127.0.0.1:14000", "[::1]:14000"])(
    "Host がループバック（%s）なら、トークンなしで通る",
    async (host) => {
      await withControl(undefined, async ({ fastify }) => {
        const res = await fastify.inject({
          method: "GET",
          url: "/_control/state",
          headers: { host },
        });
        expect(res.statusCode).toBe(200);
      });
    },
  );

  // トークンは外部のページには付けられない（独自ヘッダは事前確認が要り、OPTIONS には応答しない）。
  // 別のホスト名で公開しているサーバをトークンで操作する使い方は、今までどおり通す。
  it("トークンが合っていれば、Origin と Host は見ない", async () => {
    await withControl("secret", async ({ fastify }) => {
      const res = await fastify.inject({
        method: "GET",
        url: "/_control/state",
        headers: { origin: FOREIGN, host: "mock.example:14000", "x-control-token": "secret" },
      });
      expect(res.statusCode).toBe(200);
      const wrong = await fastify.inject({
        method: "GET",
        url: "/_control/state",
        headers: { origin: FOREIGN, "x-control-token": "wrong!" },
      });
      expect(wrong.statusCode).toBe(403);
    });
  });

  it("事前確認の OPTIONS には応答しない（独自ヘッダと JSON の本文をブラウザから送れない）", async () => {
    await withControl(undefined, async ({ fastify }) => {
      const res = await fastify.inject({
        method: "OPTIONS",
        url: "/_control/reset",
        headers: {
          origin: FOREIGN,
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      });
      expect(res.statusCode).toBe(404);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    });
  });
});

describe("POST /_control/reset の本文の形", () => {
  // 作り直した状態は v4 で作ったものなので、移行前の version の規則で読む理由が無くなる。
  it("移行の来歴（migratedFrom）を消す", async () => {
    const { fastify, store } = await buildControl(buildState({ migratedFrom: 3 }));
    try {
      const res = await fastify.inject({ method: "POST", url: "/_control/reset" });
      expect(res.statusCode).toBe(200);
      expect(store.state()).not.toHaveProperty("migratedFrom");
    } finally {
      await fastify.close();
    }
  });

  it.each([
    ["text/plain の文字列", "text/plain", "reset=1"],
    ["JSON の配列", "application/json", "[]"],
    ["JSON の null", "application/json", "null"],
    ["JSON の文字列", "application/json", '"x"'],
  ])("%s は 400 INVALID_BALANCES で、状態を変えない", async (_name, contentType, payload) => {
    const { fastify, store } = await buildControl();
    try {
      const before = store.state();
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/reset",
        headers: { "content-type": contentType },
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "INVALID_BALANCES" });
      expect(store.state()).toBe(before);
    } finally {
      await fastify.close();
    }
  });

  it("本文なしと {} は、今までどおり既定の状態に初期化する", async () => {
    const { fastify, store } = await buildControl();
    try {
      for (const payload of [undefined, {}]) {
        const res = await fastify.inject({ method: "POST", url: "/_control/reset", payload });
        expect(res.statusCode).toBe(200);
        expect(store.state().orders).toEqual([]);
      }
    } finally {
      await fastify.close();
    }
  });
});

describe("POST /_control/orders/:order_id/fill の本文の形", () => {
  // 形の違う本文を「本文なし」と同じに扱うと、`amount` を指定したつもりのリクエストが
  // 残量すべての約定になる。
  it.each([
    ["text/plain の文字列", "text/plain", "amount=0.0005"],
    ["JSON の配列", "application/json", "[]"],
    ["JSON の null", "application/json", "null"],
    ["JSON の文字列", "application/json", '"x"'],
  ])("%s は 400 INVALID_BODY で、約定させない", async (_name, contentType, payload) => {
    const { fastify, store } = await buildControl();
    try {
      const before = store.state();
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/orders/1/fill",
        headers: { "content-type": contentType },
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "INVALID_BODY" });
      expect(store.state()).toBe(before);
    } finally {
      await fastify.close();
    }
  });

  it("存在しない注文は、本文の形より先に 404 を返す", async () => {
    const { fastify } = await buildControl();
    try {
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/orders/999/fill",
        headers: { "content-type": "application/json" },
        payload: "[]",
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "ORDER_NOT_FOUND" });
    } finally {
      await fastify.close();
    }
  });

  it("本文なしと {} は、残量すべてを指値で約定させる", async () => {
    for (const payload of [undefined, {}]) {
      const { fastify, store } = await buildControl();
      try {
        const res = await fastify.inject({
          method: "POST",
          url: "/_control/orders/1/fill",
          payload,
        });
        expect(res.statusCode).toBe(200);
        expect(store.state().orders[0]?.status).toBe("FULLY_FILLED");
      } finally {
        await fastify.close();
      }
    }
  });
});

describe("POST /_control/tick の candle.timestamp", () => {
  // `Number(null)` は 0 なので、そのまま読むと 1970 年の足になり、どの注文にも当たらない。
  it("null は省略と同じに扱い、既定の時刻の足として約定させる", async () => {
    const { fastify, store } = await buildControl();
    try {
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/tick",
        payload: {
          pair: "btc_jpy",
          candle: {
            open: 4_900_000,
            high: 4_900_000,
            low: 4_900_000,
            close: 4_900_000,
            timestamp: null,
          },
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().filled).toHaveLength(1);
      expect(store.state().orders[0]?.status).toBe("FULLY_FILLED");
    } finally {
      await fastify.close();
    }
  });
});

describe("/_control/stream", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  const LIMIT_BUY = {
    pair: "btc_jpy",
    side: "buy",
    type: "limit",
    price: 5_000_000,
    amount: 0.001,
  } as const;

  async function setup(opts: Parameters<typeof buildControl>[1] = {}) {
    const r = await buildControl(buildState({ balances: { jpy: 10_000_000 } }), opts);
    cleanups.push(async () => {
      await r.fastify.close();
    });
    const sent: PrivateStreamMessage[] = [];
    r.fastify.privateStream.addClient({
      send: (text) => sent.push(JSON.parse(text)),
      close: () => {},
    });
    const order = () =>
      r.fastify.inject({ method: "POST", url: "/v1/user/spot/order", payload: LIMIT_BUY });
    const held = async () =>
      (await r.fastify.inject({ method: "GET", url: "/_control/stream/held" })).json();
    return { ...r, sent, order, held };
  }

  it("hold の後の変化は届かず、held に番号付きで溜まり、release で届く", async () => {
    const { fastify, sent, order, held } = await setup();
    const hold = await fastify.inject({ method: "POST", url: "/_control/stream/hold" });
    expect(hold.statusCode).toBe(200);
    expect(hold.json()).toEqual({
      holding: true,
      held: 0,
      limit: DEFAULT_HOLD_LIMIT,
      overflowed: false,
      dropped: 0,
    });

    await order();
    expect(sent).toEqual([]);
    const body = await held();
    expect(body).toMatchObject({ holding: true, held: 2, overflowed: false, dropped: 0 });
    expect(body.messages.map((m: { seq: number }) => m.seq)).toEqual([1, 2]);
    expect(
      body.messages.map((m: { frame: PrivateStreamMessage }) => m.frame.message.method),
    ).toEqual(["spot_order_new", "asset_update"]);

    const release = await fastify.inject({
      method: "POST",
      url: "/_control/stream/release",
      payload: { order: [2, 1, 2] },
    });
    expect(release.statusCode).toBe(200);
    expect(release.json()).toEqual({ sent: 3, omitted: [], clients: 1 });
    expect(sent.map((m) => m.message.method)).toEqual([
      "asset_update",
      "spot_order_new",
      "asset_update",
    ]);
    expect(await held()).toEqual({
      holding: false,
      held: 0,
      limit: DEFAULT_HOLD_LIMIT,
      overflowed: false,
      dropped: 0,
      accepting: true,
      messages: [],
    });
  });

  it("本文を省略した release と {} の release は溜めた順にすべて送る", async () => {
    const { fastify, sent, order } = await setup();
    for (const payload of [undefined, {}]) {
      sent.splice(0);
      await fastify.inject({ method: "POST", url: "/_control/stream/hold" });
      await order();
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/stream/release",
        payload,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ sent: 2, omitted: [], clients: 1 });
      expect(sent.map((m) => m.message.method)).toEqual(["spot_order_new", "asset_update"]);
    }
  });

  it("送るものがあるのに接続が 0 本の release は 409 NO_STREAM_CLIENTS で断り、保留も溜めたものも残す", async () => {
    // 購読者を足さない（setup() は 1 人足すので使わない）。
    const r = await buildControl(buildState({ balances: { jpy: 10_000_000 } }));
    cleanups.push(async () => {
      await r.fastify.close();
    });
    await r.fastify.inject({ method: "POST", url: "/_control/stream/hold" });
    await r.fastify.inject({ method: "POST", url: "/v1/user/spot/order", payload: LIMIT_BUY });
    const held = () => r.fastify.inject({ method: "GET", url: "/_control/stream/held" });
    const before = (await held()).json();

    const res = await r.fastify.inject({ method: "POST", url: "/_control/stream/release" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "NO_STREAM_CLIENTS", held: 2 });
    expect((await held()).json()).toEqual(before);

    // 捨てたいときは空の order。送るものが 0 通なので接続が無くても通る。
    const discard = await r.fastify.inject({
      method: "POST",
      url: "/_control/stream/release",
      payload: { order: [] },
    });
    expect(discard.statusCode).toBe(200);
    expect(discard.json()).toEqual({ sent: 0, omitted: [1, 2], clients: 0 });
    expect((await held()).json()).toMatchObject({ holding: false, held: 0 });
  });

  it("保留していないときの release は 409 NOT_HOLDING", async () => {
    const { fastify } = await setup();
    const res = await fastify.inject({ method: "POST", url: "/_control/stream/release" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "NOT_HOLDING" });
  });

  it.each([
    { name: "配列の本文", payload: [1] },
    { name: "order が文字列", payload: { order: "1" } },
    { name: "order に文字列の番号", payload: { order: ["1"] } },
    { name: "order が null", payload: { order: null } },
    { name: "0 番", payload: { order: [0] } },
    { name: "溜めた数を超える番号", payload: { order: [3] } },
    { name: "整数でない番号", payload: { order: [1.5] } },
  ])("$name の release は 400 で断り、保留も溜めたものも残す", async ({ payload }) => {
    const { fastify, sent, order, held } = await setup();
    await fastify.inject({ method: "POST", url: "/_control/stream/hold" });
    await order();
    const before = await held();

    const res = await fastify.inject({ method: "POST", url: "/_control/stream/release", payload });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: "INVALID_RELEASE_ORDER",
      held: 2,
      limit: DEFAULT_HOLD_LIMIT,
    });
    expect(sent).toEqual([]);
    expect(await held()).toEqual(before);
  });

  it("上限に達したら溜めずに印と落とした通数を残し、release を 409 で断る。状態を変える要求は断らない", async () => {
    const { fastify, store, sent, order, held } = await setup({ streamHoldLimit: 3 });
    await fastify.inject({ method: "POST", url: "/_control/stream/hold" });
    await order(); // 2 通
    const second = await order(); // 2 通。入りきらない
    // 発注そのものは通り、状態にも現れる。
    expect(second.json().success).toBe(1);
    expect(store.state().orders).toHaveLength(2);
    const fill = await fastify.inject({ method: "POST", url: "/_control/orders/1/fill" });
    expect(fill.statusCode).toBe(200);

    const body = await held();
    expect(body).toMatchObject({ holding: true, held: 2, limit: 3, overflowed: true });
    expect(body.dropped).toBeGreaterThan(2);
    expect(body.messages).toHaveLength(2);

    const release = await fastify.inject({ method: "POST", url: "/_control/stream/release" });
    expect(release.statusCode).toBe(409);
    expect(release.json()).toEqual({
      error: "STREAM_HOLD_OVERFLOWED",
      limit: 3,
      dropped: body.dropped,
    });
    expect(sent).toEqual([]);

    // 抜け出すのは reset。溜めたものを捨て、保留も解く。
    const reset = await fastify.inject({ method: "POST", url: "/_control/reset", payload: {} });
    expect(reset.statusCode).toBe(200);
    expect(await held()).toMatchObject({ holding: false, held: 0, overflowed: false, dropped: 0 });
  });

  it("reset は溜めたものを捨て、保留を解く", async () => {
    const { fastify, order, held } = await setup();
    await fastify.inject({ method: "POST", url: "/_control/stream/hold" });
    await order();
    await fastify.inject({ method: "POST", url: "/_control/reset", payload: {} });
    expect(await held()).toMatchObject({ holding: false, held: 0, messages: [] });
    const res = await fastify.inject({ method: "POST", url: "/_control/stream/release" });
    expect(res.json()).toEqual({ error: "NOT_HOLDING" });
  });

  it("保留は PaperState にも GET /_control/state にも現れない", async () => {
    const { fastify, store } = await setup();
    const before = store.state();
    await fastify.inject({ method: "POST", url: "/_control/stream/hold" });
    expect(store.state()).toBe(before);
    const state = await fastify.inject({ method: "GET", url: "/_control/state" });
    expect(Object.keys(state.json()).sort()).toEqual(
      [...Object.keys(before), "persist", "candles"].sort(),
    );
  });

  it.each([
    { method: "POST", url: "/_control/stream/hold" },
    { method: "GET", url: "/_control/stream/held" },
    { method: "POST", url: "/_control/stream/release" },
  ] as const)(
    "非ループバックからの $method $url はトークンが無ければ 403",
    async ({ method, url }) => {
      const { fastify } = await setup({ token: "secret" });
      const res = await fastify.inject({ method, url, remoteAddress: "10.0.0.8" });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "FORBIDDEN" });
      expect(fastify.privateStream.holdStatus().holding).toBe(false);
    },
  );

  it("control を無効にすると 3 つとも 404", async () => {
    const { fastify } = await setup({ controlEnabled: false });
    for (const [method, url] of [
      ["POST", "/_control/stream/hold"],
      ["GET", "/_control/stream/held"],
      ["POST", "/_control/stream/release"],
    ] as const) {
      const res = await fastify.inject({ method, url });
      expect(res.statusCode).toBe(404);
    }
  });

  describe("切断（disconnect / refuse / accept）", () => {
    it("disconnect は接続をすべて閉じて閉じた数を返し、0 本でも 200。保留と溜めたものは残す", async () => {
      const { fastify, order, held } = await setup();
      // setup() が足した購読者に 1 人足して 2 人にする。
      const closed: Array<[number, string]> = [];
      fastify.privateStream.addClient({
        send: () => {},
        close: (code, reason) => closed.push([code, reason]),
      });
      await fastify.inject({ method: "POST", url: "/_control/stream/hold" });
      await order();

      const res = await fastify.inject({ method: "POST", url: "/_control/stream/disconnect" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ closed: 2 });
      expect(closed).toEqual([[1001, "disconnected by /_control/stream/disconnect"]]);
      expect(await held()).toMatchObject({ holding: true, held: 2, accepting: true });

      const none = await fastify.inject({ method: "POST", url: "/_control/stream/disconnect" });
      expect(none.statusCode).toBe(200);
      expect(none.json()).toEqual({ closed: 0 });
    });

    it("refuse と accept は何度呼んでも同じ応答で、held の accepting に出る", async () => {
      const { fastify, held } = await setup();
      expect(await held()).toMatchObject({ holding: false, accepting: true });
      for (let i = 0; i < 2; i++) {
        const res = await fastify.inject({ method: "POST", url: "/_control/stream/refuse" });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ accepting: false });
      }
      expect(await held()).toMatchObject({ accepting: false });
      // 受け付けないのは新しい接続だけ。今の接続（setup() が足した購読者）は残る。
      expect(fastify.privateStream.clientCount()).toBe(1);
      for (let i = 0; i < 2; i++) {
        const res = await fastify.inject({ method: "POST", url: "/_control/stream/accept" });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ accepting: true });
      }
      expect(await held()).toMatchObject({ accepting: true });
    });

    it("受け付けるかどうかは PaperState にも GET /_control/state にも現れず、reset で受け付ける状態に戻る", async () => {
      const { fastify, store, held } = await setup();
      const before = store.state();
      await fastify.inject({ method: "POST", url: "/_control/stream/refuse" });
      expect(store.state()).toBe(before);
      const state = await fastify.inject({ method: "GET", url: "/_control/state" });
      expect(Object.keys(state.json()).sort()).toEqual(
        [...Object.keys(before), "persist", "candles"].sort(),
      );
      await fastify.inject({ method: "POST", url: "/_control/reset", payload: {} });
      expect(await held()).toMatchObject({ accepting: true });
    });

    it.each([
      { method: "POST", url: "/_control/stream/disconnect" },
      { method: "POST", url: "/_control/stream/refuse" },
      { method: "POST", url: "/_control/stream/accept" },
    ] as const)(
      "非ループバックからの $method $url はトークンが無ければ 403 で、接続も受け付けるかどうかも変えない",
      async ({ method, url }) => {
        const { fastify } = await setup({ token: "secret" });
        // accept が 403 で何も変えないことを見るため、先に受け付けない状態にしておく。
        const refusing = url.endsWith("/accept");
        if (refusing) fastify.privateStream.refuse();
        const res = await fastify.inject({ method, url, remoteAddress: "10.0.0.8" });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual({ error: "FORBIDDEN" });
        expect(fastify.privateStream.clientCount()).toBe(1);
        expect(fastify.privateStream.isAccepting()).toBe(!refusing);
      },
    );

    it("control を無効にすると 3 つとも 404 で、接続は受け付けたまま", async () => {
      const { fastify } = await setup({ controlEnabled: false });
      for (const url of [
        "/_control/stream/disconnect",
        "/_control/stream/refuse",
        "/_control/stream/accept",
      ]) {
        const res = await fastify.inject({ method: "POST", url });
        expect(res.statusCode).toBe(404);
      }
      expect(fastify.privateStream.clientCount()).toBe(1);
      expect(fastify.privateStream.isAccepting()).toBe(true);
    });
  });
});

/**
 * `applyFill` が失敗しても 500 にしない。かつては throw していたので、`runTick` を通る
 * 経路（`POST /_control/tick` と market モードの `SessionStore.tick()`）が
 * 封筒でない 500 を返していた。`/_control/` は 400、互換ルートは封筒を保つ。
 */
describe("runTick が約定を適用できないとき", () => {
  const SATURATED = Number.MAX_SAFE_INTEGER + 1;

  const stateWithSaturatedTradeSeq = () =>
    buildState({
      balances: { jpy: 10_000_000 },
      orders: [buildOrder({ id: "1", price: 5_000_000, startAmount: 0.001 })],
      nextTradeSeq: SATURATED,
    });

  it("POST /_control/tick は 500 ではなく 400 で断り、状態を変えない", async () => {
    const { fastify, store } = await buildControl(stateWithSaturatedTradeSeq());
    const before = store.state();
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/tick",
      payload: { pair: "btc_jpy", price: 4_000_000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "applyFill: TRADE_SEQ_EXHAUSTED" });
    expect(store.state()).toBe(before);
    await fastify.close();
  });

  it("market モードの互換ルートは封筒を保つ（読み取りは通る）", async () => {
    const candles = {
      btc_jpy: [
        {
          open: "4000000",
          high: "4000000",
          low: "4000000",
          close: "4000000",
          vol: 0,
          timestamp: Date.now() - 60_000,
        },
      ],
    };
    const store = new SessionStore(stateWithSaturatedTradeSeq(), {
      path: null,
      fillMode: "market",
      fetchCandles: async (pair) => ({
        success: true,
        data: pair === "btc_jpy" ? candles.btc_jpy : [],
      }),
    });
    const fastify = await buildServer({ store, logger: false, controlEnabled: false });

    const get = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
    });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toMatchObject({ success: 1 });

    // 劣化中も通す読み取り経路（注文状態の照合の主経路）も落ちない。
    const info = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload: { pair: "btc_jpy", order_ids: [1] },
    });
    expect(info.statusCode).toBe(200);
    expect(info.json()).toMatchObject({ success: 1 });

    const assets = await fastify.inject({ method: "GET", url: "/v1/user/assets" });
    expect(assets.statusCode).toBe(200);
    expect(assets.json()).toMatchObject({ success: 1 });
    await fastify.close();
  });
});

/**
 * `POST /_control/clock` の `{ advanceMs }`（いまの `lastTickAt` から N ミリ秒進める）。
 * 仮想時計のために足した指定だが、実時刻モードでも受ける（`docs/fidelity.md` の「control の時計」節）。
 * 上限はそのモードの規則（実時刻 + 24 時間）に、「1 回で 24 時間まで」を重ねたもの。
 */
describe("POST /_control/clock の advanceMs（実時刻モード）", () => {
  const FIXED = Date.parse("2026-06-01T00:00:00.000Z");
  const HOUR = 60 * 60 * 1000;
  const iso = (ms: number) => new Date(ms).toISOString();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(FIXED);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function advance(lastTickAtMs: number, advanceMs: unknown) {
    const { fastify, store } = await buildControl(buildState({ lastTickAt: iso(lastTickAtMs) }));
    const before = JSON.stringify(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/clock",
      payload: { advanceMs },
    });
    await fastify.close();
    return { res, store, before };
  }

  it("いまの lastTickAt から進め、updatedAt は実時刻", async () => {
    const { res, store } = await advance(FIXED - HOUR, 1_234);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      lastTickAt: iso(FIXED - HOUR + 1_234),
      previousLastTickAt: iso(FIXED - HOUR),
    });
    expect(store.state().lastTickAt).toBe(iso(FIXED - HOUR + 1_234));
    expect(store.state().updatedAt).toBe(iso(FIXED));
  });

  it("1 回で 24 時間まで。時計が過去にあっても 24 時間を超えては進めない", async () => {
    const from = FIXED - 72 * HOUR;
    const exact = await advance(from, MAX_CLOCK_AHEAD_MS);
    expect(exact.res.statusCode).toBe(200);
    expect(exact.store.state().lastTickAt).toBe(iso(from + MAX_CLOCK_AHEAD_MS));

    const over = await advance(from, MAX_CLOCK_AHEAD_MS + 1);
    expect(over.res.statusCode).toBe(400);
    expect(over.res.json()).toEqual({
      error: "CLOCK_TOO_FAR_AHEAD",
      maxLastTickAt: iso(from + MAX_CLOCK_AHEAD_MS),
    });
    expect(JSON.stringify(over.store.state())).toBe(over.before);
  });

  it("時計が実時刻より先にあるときは、実時刻 + 24 時間が上限のまま", async () => {
    const from = FIXED + HOUR;
    const exact = await advance(from, MAX_CLOCK_AHEAD_MS - HOUR);
    expect(exact.res.statusCode).toBe(200);
    expect(exact.store.state().lastTickAt).toBe(iso(FIXED + MAX_CLOCK_AHEAD_MS));

    const over = await advance(from, MAX_CLOCK_AHEAD_MS - HOUR + 1);
    expect(over.res.statusCode).toBe(400);
    expect(over.res.json()).toEqual({
      error: "CLOCK_TOO_FAR_AHEAD",
      maxLastTickAt: iso(FIXED + MAX_CLOCK_AHEAD_MS),
    });
    expect(JSON.stringify(over.store.state())).toBe(over.before);
  });

  it.each([[0], [-1], [1.5], ["1000"], [null], [Number.MAX_SAFE_INTEGER + 1], [true]])(
    "正の整数でない advanceMs は 400 INVALID_CLOCK で、状態を変えない: %s",
    async (advanceMs) => {
      const { res, store, before } = await advance(FIXED, advanceMs);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "INVALID_CLOCK" });
      expect(JSON.stringify(store.state())).toBe(before);
    },
  );

  it("lastTickAt と advanceMs を両方渡すと 400 INVALID_CLOCK", async () => {
    const { fastify, store } = await buildControl(buildState());
    const before = JSON.stringify(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/clock",
      payload: { lastTickAt: FIXED, advanceMs: 1 },
    });
    await fastify.close();
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_CLOCK" });
    expect(JSON.stringify(store.state())).toBe(before);
  });

  // 状態ファイル由来の lastTickAt が解釈できないと、進める起点が無い。500 にせず 400 で断る。
  it("lastTickAt が解釈できない状態では 400 INVALID_CLOCK", async () => {
    const { fastify, store } = await buildControl(buildState({ lastTickAt: "not-a-date" }));
    const res = await fastify.inject({
      method: "POST",
      url: "/_control/clock",
      payload: { advanceMs: 1 },
    });
    await fastify.close();
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "INVALID_CLOCK" });
    expect(store.state().lastTickAt).toBe("not-a-date");
  });
});

/**
 * 仮想時計（`BITBANK_MOCK_CLOCK=virtual`）での `/_control/` の時計の規則
 * （`docs/fidelity.md` の「仮想時計」節）。
 *
 * 時計は `lastTickAt` そのもので、`/_control/clock` と `/_control/tick` でしか動かない。
 * **実時刻から十分に離した時刻（2020 年）から始める**——実時刻の上限や実時刻の記録が混ざれば、
 * 必ず食い違って落ちる。
 */
describe("仮想時計の /_control/", () => {
  const V0 = Date.parse("2020-02-03T04:05:06.789Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  async function setup(overrides: Parameters<typeof buildState>[0] = {}) {
    const r = await buildControl(
      buildState({
        lastTickAt: iso(V0),
        orders: [],
        ...overrides,
      }),
      { clockMode: "virtual" },
    );
    cleanups.push(async () => {
      await r.fastify.close();
    });
    const clock = (payload?: unknown) =>
      r.fastify.inject({ method: "POST", url: "/_control/clock", payload: payload as object });
    const tick = (payload: unknown) =>
      r.fastify.inject({ method: "POST", url: "/_control/tick", payload: payload as object });
    return { ...r, clock, tick };
  }

  it("GET /_control/state に clock.mode を添える（実時刻モードには付けない）", async () => {
    const { fastify, store } = await setup();
    const res = await fastify.inject({ method: "GET", url: "/_control/state" });
    expect(res.json()).toEqual({
      ...store.state(),
      persist: store.persistHealth(),
      candles: store.candlesHealth(),
      clock: { mode: "virtual" },
    });
    const { fastify: real } = await buildControl(buildState());
    cleanups.push(async () => {
      await real.close();
    });
    expect(
      (await real.inject({ method: "GET", url: "/_control/state" })).json(),
    ).not.toHaveProperty("clock");
  });

  it("advanceMs はいまの仮想時刻からミリ秒単位で進め、updatedAt だけは実時刻", async () => {
    const { clock, store } = await setup();
    const before = Date.now();
    const res = await clock({ advanceMs: 1 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ lastTickAt: iso(V0 + 1), previousLastTickAt: iso(V0) });
    expect(store.now()).toBe(V0 + 1);
    expect(Date.parse(store.state().updatedAt)).toBeGreaterThanOrEqual(before);
  });

  // 「現在時刻へ戻す」は仮想時計では意味が無い。黙って実時刻へ飛ぶと以後の記録が実時刻になる。
  it.each([[undefined], [{}]])(
    "本文の省略と {} は 400 CLOCK_TARGET_REQUIRED で、状態を変えない: %s",
    async (payload) => {
      const { clock, store } = await setup();
      const before = JSON.stringify(store.state());
      const res = await clock(payload);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "CLOCK_TARGET_REQUIRED" });
      expect(JSON.stringify(store.state())).toBe(before);
    },
  );

  // 実時刻から 24 時間の上限は外し、1 回で進める幅を 24 時間までにする。
  it("1 回に 24 時間を超えて進める指定は断り、24 時間ずつ 2 回なら 48 時間先まで進む", async () => {
    const { clock, store } = await setup();
    const tooFar = await clock({ advanceMs: MAX_CLOCK_AHEAD_MS + 1 });
    expect(tooFar.statusCode).toBe(400);
    expect(tooFar.json()).toEqual({
      error: "CLOCK_TOO_FAR_AHEAD",
      maxLastTickAt: iso(V0 + MAX_CLOCK_AHEAD_MS),
    });
    const tooFarAbsolute = await clock({ lastTickAt: V0 + MAX_CLOCK_AHEAD_MS + 1 });
    expect(tooFarAbsolute.statusCode).toBe(400);
    expect(tooFarAbsolute.json()).toMatchObject({ error: "CLOCK_TOO_FAR_AHEAD" });
    expect(store.now()).toBe(V0);

    expect((await clock({ advanceMs: MAX_CLOCK_AHEAD_MS })).statusCode).toBe(200);
    expect((await clock({ lastTickAt: iso(V0 + 2 * MAX_CLOCK_AHEAD_MS) })).statusCode).toBe(200);
    expect(store.now()).toBe(V0 + 2 * MAX_CLOCK_AHEAD_MS);
  });

  // 実時刻より 24 時間以上先へも進める（実時刻の上限が効いていない）。
  it("実時刻 + 24 時間より先へ進められ、その先でも tick が通る", async () => {
    const future = Date.now() + 3 * MAX_CLOCK_AHEAD_MS;
    const { clock, tick, store } = await setup({ lastTickAt: iso(future) });
    expect((await clock({ advanceMs: MAX_CLOCK_AHEAD_MS })).statusCode).toBe(200);
    const res = await tick({ pair: "btc_jpy", price: 1_000 });
    expect(res.statusCode).toBe(200);
    expect(store.now()).toBe(future + MAX_CLOCK_AHEAD_MS + 60_000);
  });

  /**
   * 既存の記録（注文の orderedAt / canceledAt と trade の executedAt）より前へは
   * 戻せない。記録より後であれば、いまの時刻より前へも戻せる。
   */
  describe("巻き戻し", () => {
    const R = V0 + 10_000;
    const records = () =>
      setup({
        lastTickAt: iso(V0 + 60_000),
        balances: { jpy: 10_000_000, btc: 0.001 },
        orders: [
          buildOrder({ id: "1", orderedAt: iso(V0), updatedAt: iso(V0) }),
          buildOrder({
            id: "2",
            status: "FULLY_FILLED",
            executedAmount: 0.001,
            executedNotional: 5_000,
            orderedAt: iso(V0),
            // updatedAt は記録に含めない。ここを下限にしないことも見る。
            updatedAt: iso(V0 + 50_000),
          }),
        ],
        trades: [buildTrade({ tradeId: "1", orderId: "2", price: 5_000_000, executedAt: iso(R) })],
      });

    it("記録より前は 400 CLOCK_BEFORE_RECORDS で断り、状態を変えない", async () => {
      const { clock, store } = await records();
      const before = JSON.stringify(store.state());
      const res = await clock({ lastTickAt: R - 1 });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "CLOCK_BEFORE_RECORDS", minLastTickAt: iso(R) });
      expect(JSON.stringify(store.state())).toBe(before);
    });

    it("記録ちょうどと、記録より後（いまより前）へは戻せる", async () => {
      const { clock, store } = await records();
      expect((await clock({ lastTickAt: iso(R + 1) })).statusCode).toBe(200);
      expect(store.now()).toBe(R + 1);
      expect((await clock({ lastTickAt: R })).statusCode).toBe(200);
      expect(store.now()).toBe(R);
    });

    it("取消の時刻も記録に数える", async () => {
      const C = V0 + 20_000;
      const { clock } = await setup({
        lastTickAt: iso(V0 + 60_000),
        orders: [
          buildOrder({
            id: "1",
            status: "CANCELED_UNFILLED",
            orderedAt: iso(V0),
            canceledAt: iso(C),
          }),
        ],
      });
      expect((await clock({ lastTickAt: C - 1 })).json()).toEqual({
        error: "CLOCK_BEFORE_RECORDS",
        minLastTickAt: iso(C),
      });
      expect((await clock({ lastTickAt: C })).statusCode).toBe(200);
    });

    // 実時刻モードで作った状態ファイルは、tick の約定が時計より最大 1 分先に記録されている。
    // その時計から少しだけ進めても記録より前なので、同じく断る（記録以後へ置き直させる）。
    it("時計が記録より前にある状態では、advanceMs でも記録より前には置けない", async () => {
      const { clock } = await setup({
        lastTickAt: iso(R - 60_000),
        orders: [buildOrder({ id: "1", orderedAt: iso(V0) })],
        trades: [buildTrade({ tradeId: "1", orderId: "1", executedAt: iso(R) })],
      });
      expect((await clock({ advanceMs: 1 })).json()).toEqual({
        error: "CLOCK_BEFORE_RECORDS",
        minLastTickAt: iso(R),
      });
      expect((await clock({ advanceMs: 60_000 })).statusCode).toBe(200);
    });
  });

  /**
   * tick は「いまの時刻から始まる 1 分足が閉じて、その終わりに約定し、時計もそこへ進む」
   * （`docs/fidelity.md` の「仮想時計」節）。約定が時計より先に残らない。
   */
  describe("tick", () => {
    const withOrder = () =>
      setup({
        balances: { jpy: 10_000_000 },
        orders: [buildOrder({ id: "1", price: 5_000_000, orderedAt: iso(V0), updatedAt: iso(V0) })],
      });

    it("足の既定の timestamp はいまの時刻で、約定時刻と tick の後の時計が一致する", async () => {
      const { tick, store } = await withOrder();
      const res = await tick({ pair: "btc_jpy", price: 4_900_000 });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { filled: Array<{ executed_at: number }>; lastTickAt: string };
      // いまの時刻に出した注文（orderedAt == V0）にも当たる。
      expect(body.filled.map((t) => t.executed_at)).toEqual([V0 + 60_000]);
      expect(body.lastTickAt).toBe(iso(V0 + 60_000));
      expect(store.now()).toBe(V0 + 60_000);
    });

    it("約定の無い tick も 60 秒進む", async () => {
      const { tick, store } = await withOrder();
      const res = await tick({ pair: "btc_jpy", price: 6_000_000 });
      expect(res.json()).toEqual({ filled: [], lastTickAt: iso(V0 + 60_000) });
      expect(store.now()).toBe(V0 + 60_000);
    });

    it("足の timestamp を渡すと、その 1 分後に約定して時計もそこへ進む", async () => {
      const { tick, store } = await withOrder();
      const ts = V0 + 5 * 60_000 + 7;
      const res = await tick({
        pair: "btc_jpy",
        candle: {
          open: 4_900_000,
          high: 4_900_000,
          low: 4_900_000,
          close: 4_900_000,
          timestamp: ts,
        },
      });
      expect(res.statusCode).toBe(200);
      expect(store.state().trades.map((t) => t.executedAt)).toEqual([iso(ts + 60_000)]);
      expect(store.now()).toBe(ts + 60_000);
    });

    it("いまの時刻より前の足は 400 CANDLE_BEFORE_CLOCK で断り、状態を変えない", async () => {
      const { tick, store } = await withOrder();
      const before = JSON.stringify(store.state());
      const res = await tick({
        pair: "btc_jpy",
        candle: { open: 1, high: 1, low: 1, close: 1, timestamp: V0 - 1 },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "CANDLE_BEFORE_CLOCK", minTimestamp: V0 });
      expect(JSON.stringify(store.state())).toBe(before);
    });

    it("tick の後の時計がいまの時刻 + 24 時間ちょうどなら通し、1 ミリ秒超えたら断る", async () => {
      const edge = V0 + MAX_CLOCK_AHEAD_MS - 60_000;
      const candleAt = (timestamp: number) => ({
        pair: "btc_jpy",
        candle: { open: 1, high: 1, low: 1, close: 1, timestamp },
      });

      const over = await withOrder();
      const before = JSON.stringify(over.store.state());
      const refused = await over.tick(candleAt(edge + 1));
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toEqual({ error: "CANDLE_TOO_FAR_AHEAD", maxTimestamp: edge });
      expect(JSON.stringify(over.store.state())).toBe(before);

      const exact = await withOrder();
      expect((await exact.tick(candleAt(edge))).statusCode).toBe(200);
      expect(exact.store.now()).toBe(V0 + MAX_CLOCK_AHEAD_MS);
    });

    it("何度 tick しても、約定時刻が時計より先に残らない", async () => {
      const { tick, store, fastify } = await setup({ balances: { jpy: 100_000_000 } });
      for (let i = 0; i < 5; i++) {
        const placed = await fastify.inject({
          method: "POST",
          url: "/v1/user/spot/order",
          payload: { pair: "btc_jpy", side: "buy", type: "limit", price: 5_000_000, amount: 0.001 },
        });
        expect(placed.json().data.ordered_at).toBe(store.now());
        expect((await tick({ pair: "btc_jpy", price: 4_900_000 })).statusCode).toBe(200);
        const clockMs = store.now();
        for (const t of store.state().trades) {
          expect(Date.parse(t.executedAt)).toBeLessThanOrEqual(clockMs);
        }
      }
      expect(store.state().trades).toHaveLength(5);
    });
  });

  // reset は状態を作り直す（`freshState()`）ので、時計は実時刻に戻る。
  it("reset で時計は実時刻に戻り、以後の記録も実時刻から始まる", async () => {
    const { clock, fastify, store } = await setup();
    await clock({ advanceMs: MAX_CLOCK_AHEAD_MS });
    const before = Date.now();
    expect((await fastify.inject({ method: "POST", url: "/_control/reset" })).statusCode).toBe(200);
    const after = Date.now();
    expect(store.now()).toBeGreaterThanOrEqual(before);
    expect(store.now()).toBeLessThanOrEqual(after);
    const placed = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", side: "buy", type: "limit", price: 5_000_000, amount: 0.001 },
    });
    expect(placed.json().data.ordered_at).toBe(store.now());
    expect(store.clockMode).toBe("virtual");
  });
});

/**
 * `/_control/faults`（REST の障害注入）の口の形。故障が当たったときの互換ルートの振る舞いは
 * `tests/server/faults.test.ts` が見る。
 */
// 残高の上限は `src/engine/transitions.ts` の `MAX_QUANTITY`（1e15）。値を直に書くのは、定数を
// 変えたときに `docs/fidelity.md` との食い違いをここで見つけるため。
describe("/_control/ の数量・価格・残高の上限", () => {
  it.each([
    ["initialJpy", { initialJpy: 2e15 }],
    ["balances", { balances: { jpy: 0, btc: 2e15 } }],
    ["balances（レビューで見つかった値）", { balances: { jpy: 0, btc: 1e200 } }],
    // 上限は寄せる前の値で見る。寄せた後で見ると、どちらも上限ちょうどに寄って通る。
    ["initialJpy（上限をわずかに超える数値）", { initialJpy: 1_000_000_000_000_000.4 }],
    ["balances（上限をわずかに超える文字列）", { balances: { jpy: "1000000000000000.000000004" } }],
  ])(
    "reset の %s が上限を超えると 400 INVALID_BALANCES で、状態を変えない",
    async (_name, payload) => {
      const { fastify, store } = await buildControl();
      try {
        const before = store.state();
        const res = await fastify.inject({ method: "POST", url: "/_control/reset", payload });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error: "INVALID_BALANCES" });
        expect(store.state()).toBe(before);
      } finally {
        await fastify.close();
      }
    },
  );

  it("reset は上限ちょうどの残高を受け付ける", async () => {
    const { fastify, store } = await buildControl();
    try {
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/reset",
        payload: { initialJpy: 1e15, balances: { jpy: 1e15 } },
      });
      expect(res.statusCode).toBe(200);
      expect(store.state().balances).toEqual({ jpy: "1000000000000000" });
    } finally {
      await fastify.close();
    }
  });

  it("fill の代金が上限を超えると 400 INVALID_PRICE で、残高は有限のまま", async () => {
    const { fastify, store } = await buildControl(
      buildState({
        balances: { jpy: 0, btc: 1e8 },
        orders: [buildOrder({ side: "sell", price: 1, startAmount: 1e8 })],
      }),
    );
    try {
      const before = store.state();
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/orders/1/fill",
        payload: { price: 100_000_000 },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "INVALID_PRICE" });
      expect(store.state()).toBe(before);
    } finally {
      await fastify.close();
    }
  });
});

describe("/_control/faults", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  async function setup(opts?: Parameters<typeof buildControl>[1]) {
    const r = await buildControl(undefined, opts);
    cleanups.push(async () => {
      await r.fastify.close();
    });
    const post = (payload: unknown) =>
      r.fastify.inject({
        method: "POST",
        url: "/_control/faults",
        payload: payload as Record<string, unknown>,
      });
    const list = async () =>
      (await r.fastify.inject({ method: "GET", url: "/_control/faults" })).json();
    return { ...r, post, list };
  }

  it("登録すると登録した 1 件を返し、一覧に登録した順で並ぶ", async () => {
    const { post, list } = await setup();
    const first = await post({
      method: "POST",
      path: "/v1/user/spot/order",
      kind: "rate_limit",
      count: 2,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({
      fault: {
        id: 1,
        method: "POST",
        path: "/v1/user/spot/order",
        kind: "rate_limit",
        status: 429,
        count: 2,
        remaining: 2,
        hits: 0,
      },
    });
    const second = await post({
      method: "GET",
      path: "/v1/user/assets",
      kind: "server_error",
      status: 503,
    });
    expect(second.json().fault).toMatchObject({ id: 2, status: 503, count: 1 });
    expect((await list()).faults.map((f: { id: number }) => f.id)).toEqual([1, 2]);
  });

  it("形が違えば 400 INVALID_FAULT、当てられない（メソッド, パス）なら 400 INVALID_FAULT_TARGET", async () => {
    const { fastify, post, list } = await setup();
    const bad = await post({ method: "POST", path: "/v1/user/spot/order", kind: "timeout" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: "INVALID_FAULT" });
    const empty = await fastify.inject({ method: "POST", url: "/_control/faults" });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toEqual({ error: "INVALID_FAULT" });

    const target = await post({ method: "POST", path: "/_control/reset", kind: "rate_limit" });
    expect(target.statusCode).toBe(400);
    const body = target.json() as { error: string; targets: string[] };
    expect(body.error).toBe("INVALID_FAULT_TARGET");
    // 当てられるのは互換ルート（GET /v1/user/subscribe を含む）だけ。
    expect(body.targets).toContain("POST /v1/user/spot/order");
    expect(body.targets).toContain("GET /v1/user/subscribe");
    expect(body.targets.every((k) => / \/v1\/user\//.test(k))).toBe(true);
    expect((await list()).faults).toEqual([]);
  });

  it("DELETE /_control/faults/:id で 1 件、DELETE /_control/faults ですべて取り消す", async () => {
    const { fastify, post, list } = await setup();
    for (let i = 0; i < 3; i++) {
      await post({ method: "GET", path: "/v1/user/assets", kind: "no_response" });
    }
    const one = await fastify.inject({ method: "DELETE", url: "/_control/faults/2" });
    expect(one.statusCode).toBe(200);
    expect(one.json().fault).toMatchObject({ id: 2, kind: "no_response", status: null });
    expect((await list()).faults.map((f: { id: number }) => f.id)).toEqual([1, 3]);

    for (const id of ["2", "0", "abc", "1.0", "99999999999999999999"]) {
      const missing = await fastify.inject({ method: "DELETE", url: `/_control/faults/${id}` });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: "FAULT_NOT_FOUND" });
    }

    const all = await fastify.inject({ method: "DELETE", url: "/_control/faults" });
    expect(all.json()).toEqual({ removed: 2 });
    expect((await list()).faults).toEqual([]);
  });

  it.each([
    ["POST", "/_control/faults"],
    ["GET", "/_control/faults"],
    ["DELETE", "/_control/faults"],
    ["DELETE", "/_control/faults/1"],
  ] as const)("非ループバックからの %s %s はトークンが無ければ 403", async (method, url) => {
    const { fastify } = await setup();
    const res = await fastify.inject({ method, url, remoteAddress: "10.0.0.8" });
    expect(res.statusCode).toBe(403);
  });

  it("control 無効時は 404", async () => {
    const { fastify } = await setup({ controlEnabled: false });
    const res = await fastify.inject({ method: "GET", url: "/_control/faults" });
    expect(res.statusCode).toBe(404);
  });
});

// `/_control/tick` の pair はペア名の形だけを見る。互換ルートと違ってペア一覧とは照合しない
// （`docs/fidelity.md` の「control の fill / tick 検証」節と「ペア一覧との照合」節）。
describe("POST /_control/tick のペアの検査", () => {
  it("一覧に無いペアでも、形が合っていれば受け付けて時計を進める", async () => {
    const { fastify, store } = await buildControl();
    try {
      const before = store.state().lastTickAt;
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/tick",
        payload: { pair: "xxx_yyy", price: 100 },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ filled: [] });
      expect(store.state().lastTickAt).not.toBe(before);
    } finally {
      await fastify.close();
    }
  });

  it("形が合わないペアは 400 INVALID_PAIR", async () => {
    const { fastify, store } = await buildControl();
    try {
      const before = store.state();
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/tick",
        payload: { pair: "btc/jpy", price: 100 },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "INVALID_PAIR" });
      expect(store.state()).toEqual(before);
    } finally {
      await fastify.close();
    }
  });
});

// 記録より前へ戻せないのは仮想時計だけで、実時刻モードには下限が無い
// （`docs/fidelity.md` の「control の時計」節と「仮想時計」節）。
describe("POST /_control/clock の巻き戻し（実時刻モード）", () => {
  it("注文の時刻より前へも戻せる", async () => {
    const { fastify, store } = await buildControl(
      buildState({
        orders: [buildOrder({ orderedAt: "2026-01-01T00:00:00.000Z" })],
        lastTickAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    try {
      const res = await fastify.inject({
        method: "POST",
        url: "/_control/clock",
        payload: { lastTickAt: "2025-01-01T00:00:00.000Z" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        lastTickAt: "2025-01-01T00:00:00.000Z",
        previousLastTickAt: "2026-01-01T00:00:00.000Z",
      });
      expect(store.state().lastTickAt).toBe("2025-01-01T00:00:00.000Z");
    } finally {
      await fastify.close();
    }
  });
});
