import { describe, expect, it } from "vitest";
import { fillOrder } from "../../src/engine/transitions.ts";
import { MAX_CANCEL_ORDER_IDS } from "../../src/routes/cancel-order.ts";
import { buildOrder, buildState, candle, dec } from "../engine/helpers.ts";
import { setupBuildTestServer } from "./helpers.ts";
import {
  IMPLEMENTED_ORDER_TYPES,
  OFFICIAL_FETCH_ORDER_STATUSES,
  orderShape,
  UNIMPLEMENTED_ORDER_FIELDS,
} from "./official-fields.ts";

type OrderBody = {
  order_id: number;
  status: string;
  executed_amount: string;
  remaining_amount: string;
  average_price: string;
  ordered_at: number;
  user_cancelable: boolean;
  expire_at: null;
  post_only?: boolean;
  price?: string;
  canceled_at?: number;
  start_amount: string;
};

type Envelope<T> = { success: number; data: T };

describe("GET /v1/user/spot/order", () => {
  const build = setupBuildTestServer();

  it("returns an unfilled limit order with stable ordered_at", async () => {
    const orderedAt = "2026-01-01T00:00:00.000Z";
    const { fastify } = await build(
      buildState({
        orders: [buildOrder({ id: "1", orderedAt })],
      }),
    );
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Envelope<OrderBody>;
    expect(body.success).toBe(1);
    expect(body.data.status).toBe("UNFILLED");
    expect(body.data.executed_amount).toBe("0.0000");
    expect(body.data.remaining_amount).toBe("0.0010");
    expect(body.data.average_price).toBe("0");
    expect(body.data.ordered_at).toBe(Date.parse(orderedAt));
    expect(body.data.user_cancelable).toBe(true);
    expect(body.data.post_only).toBe(false);
    expect(body.data.expire_at).toBeNull();
    expect(body.data.canceled_at).toBeUndefined();
  });

  it("returns a filled limit order without changing ordered_at", async () => {
    const now = Date.now();
    const orderedAt = new Date(now - 120_000).toISOString();
    const t0 = Date.parse(orderedAt);
    const { fastify } = await build(
      buildState({
        balances: { jpy: 10_000_000 },
        lastTickAt: orderedAt,
        orders: [buildOrder({ id: "1", orderedAt, price: 5_000_000, startAmount: 0.001 })],
      }),
      { btc_jpy: [candle(now - 60_000, 4_990_000, 5_010_000, 4_980_000, 5_000_000)] },
    );
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
    });
    const body = res.json() as Envelope<OrderBody>;
    expect(body.success).toBe(1);
    expect(body.data.status).toBe("FULLY_FILLED");
    expect(body.data.executed_amount).toBe("0.0010");
    expect(body.data.remaining_amount).toBe("0.0000");
    expect(body.data.average_price).toBe("5000000");
    expect(body.data.ordered_at).toBe(t0);
    expect(body.data.user_cancelable).toBe(false);
    expect(Number(body.data.executed_amount) * Number(body.data.average_price)).toBe(5000);
  });

  it("returns a canceled limit order with canceled_at", async () => {
    const { fastify } = await build(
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
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
    });
    const body = res.json() as Envelope<OrderBody>;
    expect(body.success).toBe(1);
    expect(body.data.status).toBe("CANCELED_UNFILLED");
    expect(body.data.canceled_at).toBe(Date.parse("2026-01-01T00:01:00.000Z"));
    expect(body.data.user_cancelable).toBe(false);
    expect(body.data.executed_amount).toBe("0.0000");
    expect(body.data.average_price).toBe("0");
  });

  it("returns a market order without a price field", async () => {
    const now = Date.now();
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }), {
      btc_jpy: [candle(now - 60_000, 4_990_000, 5_010_000, 4_980_000, 5_000_000)],
    });
    const placed = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", side: "buy", type: "market" },
    });
    const placedBody = placed.json() as Envelope<OrderBody>;
    expect(placedBody.data.status).toBe("FULLY_FILLED");
    expect(placedBody.data.price).toBeUndefined();

    const res = await fastify.inject({
      method: "GET",
      url: `/v1/user/spot/order?pair=btc_jpy&order_id=${placedBody.data.order_id}`,
    });
    const body = res.json() as Envelope<OrderBody>;
    expect(body.success).toBe(1);
    expect(body.data.status).toBe("FULLY_FILLED");
    expect(body.data.price).toBeUndefined();
    expect(body.data.post_only).toBeUndefined();
    expect(body.data.average_price).toBe("5000000");
    expect(body.data.ordered_at).toBe(placedBody.data.ordered_at);
  });

  it("formats 0.1+0.2 amounts to pair digits", async () => {
    // 数値で送る。文字列の "0.30000000000000004" は桁から外れるので受け付けない。
    const amount = 0.1 + 0.2;
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const placed = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount, price: "1000000", side: "buy", type: "limit" },
    });
    const placedBody = placed.json() as Envelope<OrderBody>;
    expect(placed.statusCode).toBe(200);
    const res = await fastify.inject({
      method: "GET",
      url: `/v1/user/spot/order?pair=btc_jpy&order_id=${placedBody.data.order_id}`,
    });
    const body = res.json() as Envelope<OrderBody>;
    expect(body.data.start_amount).toMatch(/^\d+\.\d{4}$/);
    expect(body.data.remaining_amount).toBe("0.3000");
    expect(body.data.executed_amount).toBe("0.0000");
  });

  /**
   * 状態ファイルが成行の注文に価格を持たせていても、`price` は出さない（`docs/fidelity.md` の
   * 「注文の固定フィールド」節: `price` は type = limit のときだけ）。互換ルートは成行に
   * 価格を記録しないので、上の発注経由のテストでは「type を見ずに価格の有無だけで出す」変異が
   * 生き残った（ミューテーションテスト）。
   */
  it("omits price for a market order even when the record carries one", async () => {
    const { fastify } = await build(
      buildState({
        orders: [
          buildOrder({
            id: "1",
            type: "market",
            price: 5_000_000,
            status: "FULLY_FILLED",
            executedAmount: 0.001,
            executedNotional: 5000,
          }),
        ],
      }),
    );
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
    });
    const body = res.json() as Envelope<OrderBody>;
    expect(body.data.price).toBeUndefined();
    expect(body.data.post_only).toBeUndefined();
    expect(body.data.average_price).toBe("5000000");
  });

  /**
   * 採番どおりの表記でない id（v1 / v2 の状態ファイルから移行して残った `"007"`）は、数値に
   * 直さず文字列のまま返す（`docs/fidelity.md` の「注文 ID」節）。数値にすると `7` になり、
   * 利用側が次にその値で照会すると別の id（`"7"`）を引きに行く。
   */
  it("returns a non-canonical numeric id as the original string", async () => {
    const { fastify } = await build(buildState({ orders: [buildOrder({ id: "007" })] }));
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=007",
    });
    const body = res.json() as { success: number; data: { order_id: unknown } };
    expect(body.success).toBe(1);
    expect(body.data.order_id).toBe("007");
  });

  it("returns 50009 for an unknown id", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=999",
    });
    const body = res.json() as Envelope<{ code: number }>;
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(50009);
  });

  it("returns 50009 when pair does not match", async () => {
    const { fastify } = await build(
      buildState({ orders: [buildOrder({ id: "1", pair: "btc_jpy" })] }),
    );
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=eth_jpy&order_id=1",
    });
    const body = res.json() as Envelope<{ code: number }>;
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(50009);
  });

  it("returns 30006 when order_id is missing", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Envelope<{ code: number }>;
    expect(body.data.code).toBe(30006);
  });
});

describe("POST /v1/user/spot/orders_info", () => {
  const build = setupBuildTestServer();

  it("returns found orders and omits missing ids", async () => {
    const { fastify } = await build(
      buildState({
        orders: [buildOrder({ id: "1" }), buildOrder({ id: "2", price: 5_100_000 })],
      }),
    );
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload: { pair: "btc_jpy", order_ids: [2, 999, 1] },
    });
    const body = res.json() as Envelope<{ orders: OrderBody[] }>;
    expect(body.success).toBe(1);
    expect(body.data.orders.map((o) => o.order_id)).toEqual([2, 1]);
  });

  it("returns the same snapshot on two consecutive calls after a fill", async () => {
    const now = Date.now();
    const orderedAt = new Date(now - 120_000).toISOString();
    const { fastify } = await build(
      buildState({
        balances: { jpy: 10_000_000 },
        lastTickAt: orderedAt,
        orders: [buildOrder({ id: "1", orderedAt, price: 5_000_000 })],
      }),
      { btc_jpy: [candle(now - 60_000, 4_990_000, 5_010_000, 4_980_000, 5_000_000)] },
    );
    const first = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload: { pair: "btc_jpy", order_ids: [1] },
    });
    const second = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload: { pair: "btc_jpy", order_ids: [1] },
    });
    expect(first.json()).toEqual(second.json());
    const body = first.json() as Envelope<{ orders: OrderBody[] }>;
    expect(body.data.orders[0]?.status).toBe("FULLY_FILLED");
    const snap = body.data.orders[0]!;
    expect(Number(snap.executed_amount) * Number(snap.average_price)).toBe(5000);
  });

  it("succeeds with an empty result when no ids match", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload: { pair: "btc_jpy", order_ids: [1, 2] },
    });
    const body = res.json() as Envelope<{ orders: unknown[] }>;
    expect(body.success).toBe(1);
    expect(body.data.orders).toEqual([]);
  });

  /**
   * **`orders_info` の `order_ids` には件数の上限が無い。**
   *
   * `cancel_orders` には公式の 30 件上限があり（`rest-api.md:548` "Up to 30 ids can be
   * specified"）、モックも `40015` で断る。一方 `orders_info`（Fetch multiple orders）の
   * パラメータ表には上限の記載が**無い**（`rest-api.md:600` / `rest-api_JP.md:608` は
   * どちらも `order ids` / 「注文ID」だけ）。
   *
   * **この非対称は公式の仕様なので、「揃っている方が自然だから」で上限を足さないこと。**
   * ここは回帰を固定するテストである（`docs/fidelity.md` の「一括取消の件数上限」節）。
   */
  it("`cancel_orders` の 30 件上限を持ち込まない（31 件でも受け付ける）", async () => {
    const ids = Array.from({ length: MAX_CANCEL_ORDER_IDS + 1 }, (_, i) => i + 1);
    const state = buildState({
      balances: { jpy: 10_000_000 },
      orders: ids.map((id) => buildOrder({ id: String(id) })),
    });
    const { fastify } = await build(state);
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload: { pair: "btc_jpy", order_ids: ids },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Envelope<{ orders: unknown[] }>;
    expect(body.success).toBe(1);
    expect(body.data.orders).toHaveLength(ids.length);
  });
});

/**
 * 平均約定価格の丸め（`docs/fidelity.md` の「平均約定価格の丸め」節: 約定代金 ÷ 約定量を
 * 価格桁へ四捨五入、未約定は `"0"`）。
 *
 * **期待値は手で書く。** 以前はここで `formatAveragePrice()` / `formatOrder()` を呼んで期待値を
 * 作っていたので、整形関数の丸めがずれても期待値が一緒にずれて通ってしまった。いまは状態を
 * `fillOrder()` で作り（入力側。約定の積み上げは実装どおり正確な 10 進で起きる）、
 * `GET /v1/user/spot/order` の応答を手で計算した文字列と比べる。
 */
describe("average_price rounding", () => {
  const build = setupBuildTestServer();

  /** 1 BTC の指値買い（既定は指値 101 円）に、`fills` の順で部分約定を当てた状態。 */
  function filledState(fills: Array<[price: number, amount: number]>, limit = 101) {
    let state = buildState({
      balances: { jpy: 10_000_000, btc: 0 },
      orders: [buildOrder({ id: "1", startAmount: 1, price: limit })],
    });
    fills.forEach(([price, amount], i) => {
      const r = fillOrder(state, "1", dec(price), dec(amount), `2026-01-01T00:0${i + 1}:00.000Z`);
      if (!r.success) throw new Error(r.error);
      state = r.data.state;
    });
    return state;
  }

  it.each([
    // (100 × 0.5 + 101 × 0.5) / 1.0 = 100.5 → ちょうど半分は大きい側へ。
    {
      fills: [
        [100, 0.5],
        [101, 0.5],
      ],
      executed: "1.0000",
      average: "101",
    },
    // 100.7 → 101、100.3 → 100（半分より上と下）。
    {
      fills: [
        [100, 0.3],
        [101, 0.7],
      ],
      executed: "1.0000",
      average: "101",
    },
    {
      fills: [
        [100, 0.7],
        [101, 0.3],
      ],
      executed: "1.0000",
      average: "100",
    },
    // 部分約定のまま: (100 × 0.2 + 101 × 0.1) / 0.3 = 100.333… → 100。
    {
      fills: [
        [100, 0.2],
        [101, 0.1],
      ],
      executed: "0.3000",
      average: "100",
    },
    // 約定が無ければ割らずに "0"。
    { fills: [], executed: "0.0000", average: "0" },
  ] as Array<{ fills: Array<[number, number]>; executed: string; average: string }>)(
    "約定 $fills → average_price $average",
    async ({ fills, executed, average }) => {
      const { fastify } = await build(filledState(fills));
      const res = await fastify.inject({
        method: "GET",
        url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
      });
      const body = res.json() as Envelope<OrderBody>;
      expect(body.data.executed_amount).toBe(executed);
      expect(body.data.average_price).toBe(average);
    },
  );

  /**
   * ちょうど半分を倍精度の割り算に任せない（同じ節）。`0.0023` を 1000 円と 1001 円で 1 本ずつ
   * 約定させると、10 進の平均は `1000.5` だが倍精度の割り算は `1000.4999999999999` になる。
   */
  it.each([
    {
      fills: [
        [1000, 0.0023],
        [1001, 0.0023],
      ],
      executed: "0.0046",
      average: "1001",
    },
    {
      fills: [
        [1001, 0.0007],
        [1002, 0.0007],
      ],
      executed: "0.0014",
      average: "1002",
    },
  ] as Array<{ fills: Array<[number, number]>; executed: string; average: string }>)(
    "ちょうど半分（約定 $fills）は大きい側の $average",
    async ({ fills, executed, average }) => {
      const { fastify } = await build(filledState(fills, 1002));
      const res = await fastify.inject({
        method: "GET",
        url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
      });
      const body = res.json() as Envelope<OrderBody>;
      expect(body.data.executed_amount).toBe(executed);
      expect(body.data.average_price).toBe(average);
    },
  );

  /**
   * 「ちょうど半分」とみなす幅は 0.25 価格単位で頭打ちにする（同じ節）。相対 `2^-46` のままだと、
   * 平均が `2^45` 価格単位（約 3.5e13）に届いたところで幅が 0.5 になり、**価格単位に乗った平均まで
   * 1 つ上へ切り上げていた**（`2^45` 円で 0.5 BTC → `"35184372088833"`）。状態は手で置く
   * （この価格ではロック額が残高の検査に掛かるので、全約定の売りにする）。
   */
  it.each([
    { notional: 2 ** 44, executed: 0.5, average: "35184372088832" },
    { notional: 2 ** 45, executed: 1, average: "35184372088832" },
    // 小数部 0.125 は半分から遠いので、頭打ちの幅（0.25）の外で切り捨てる。
    { notional: 2 ** 45 + 0.125, executed: 1, average: "35184372088832" },
    // 大きい側は変わらない。
    { notional: 2 ** 45 + 0.75, executed: 1, average: "35184372088833" },
  ])(
    "平均 $notional / $executed は $average（大きな価格）",
    async ({ notional, executed, average }) => {
      const { fastify } = await build(
        buildState({
          balances: { jpy: 0, btc: 0 },
          orders: [
            buildOrder({
              id: "1",
              side: "sell",
              price: 2 ** 45,
              startAmount: executed,
              executedAmount: executed,
              executedNotional: notional,
              status: "FULLY_FILLED",
            }),
          ],
        }),
      );
      const res = await fastify.inject({
        method: "GET",
        url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
      });
      const body = res.json() as Envelope<OrderBody>;
      expect(body.data.average_price).toBe(average);
    },
  );

  /**
   * `docs/fidelity.md` の同じ節が書く保証: 平均が価格単位に乗らないとき、
   * `executed_amount × average_price` と約定代金の差は `executed_amount × 価格単位 × 0.5` 以下
   * （半分の取り違えが起きる大きな注文を除く。同じ節）。
   * 約定代金は手で計算した値（100 × 0.5 + 101 × 0.5 = 100.5）と比べる。
   */
  it("keeps the product within half a price unit on partial fills", async () => {
    const { fastify } = await build(
      filledState([
        [100, 0.5],
        [101, 0.5],
      ]),
    );
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
    });
    const body = res.json() as Envelope<OrderBody>;
    const executed = Number(body.data.executed_amount);
    const product = executed * Number(body.data.average_price);
    expect(Math.abs(product - 100.5)).toBeLessThanOrEqual(executed * 1 * 0.5);
  });
});

describe("official field set", () => {
  const build = setupBuildTestServer();

  it("GET /v1/user/spot/order returns exactly the fields the official order response defines", async () => {
    // 未約定の指値: price と post_only が出る条件（type = limit）を満たす。
    const { fastify } = await build(buildState({ orders: [buildOrder({ id: "1" })] }));
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Envelope<Record<string, unknown>>;
    const s = orderShape(body.data, { type: "limit", canceled: false });
    expect(s.actual).toEqual(s.expected);
    expect(OFFICIAL_FETCH_ORDER_STATUSES).toContain(body.data.status);
    expect(IMPLEMENTED_ORDER_TYPES).toContain(body.data.type);
    for (const f of UNIMPLEMENTED_ORDER_FIELDS) expect(body.data).not.toHaveProperty(f);
  });

  it("GET /v1/user/spot/order omits price and post_only for a market order", async () => {
    // 公式の条件は type = limit。成行では両方とも出ない。
    const now = Date.now();
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }), {
      btc_jpy: [candle(now - 60_000, 4_990_000, 5_010_000, 4_980_000, 5_000_000)],
    });
    const placed = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", side: "buy", type: "market" },
    });
    const placedBody = placed.json() as Envelope<Record<string, unknown>>;
    const res = await fastify.inject({
      method: "GET",
      url: `/v1/user/spot/order?pair=btc_jpy&order_id=${placedBody.data.order_id}`,
    });
    const body = res.json() as Envelope<Record<string, unknown>>;
    const s = orderShape(body.data, { type: "market", canceled: false });
    expect(s.actual).toEqual(s.expected);
  });

  it("GET /v1/user/spot/order adds canceled_at only for a canceled order", async () => {
    const { fastify } = await build(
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
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
    });
    const body = res.json() as Envelope<Record<string, unknown>>;
    const s = orderShape(body.data, { type: "limit", canceled: true });
    expect(s.actual).toEqual(s.expected);
  });

  it("POST /v1/user/spot/orders_info wraps the same objects under `orders`", async () => {
    const { fastify } = await build(
      buildState({
        orders: [
          buildOrder({ id: "1" }),
          buildOrder({
            id: "2",
            status: "CANCELED_UNFILLED",
            canceledAt: "2026-01-01T00:01:00.000Z",
          }),
        ],
      }),
    );
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload: { pair: "btc_jpy", order_ids: [1, 2] },
    });
    const body = res.json() as Envelope<Record<string, unknown>>;
    // 公式の応答は data 直下に orders だけを持つ。
    expect(Object.keys(body.data)).toEqual(["orders"]);
    const orders = body.data.orders as Record<string, unknown>[];
    expect(orders).toHaveLength(2);
    const open = orderShape(orders[0]!, { type: "limit", canceled: false });
    expect(open.actual).toEqual(open.expected);
    const canceled = orderShape(orders[1]!, { type: "limit", canceled: true });
    expect(canceled.actual).toEqual(canceled.expected);
  });
});

describe("post_only の出現条件", () => {
  const build = setupBuildTestServer();

  it("keeps post_only for a limit order that has no price", async () => {
    // 公式は price を「type = limit または stop_limit のみ」、post_only を
    // 「type = limit のみ」と別条件で定める。price 欠落は API 経由では作れないが、
    // 永続化した state から復元しうるので、2 つの条件が独立であることを固定する。
    const { fastify } = await build(
      buildState({ orders: [buildOrder({ id: "1", type: "limit", price: null })] }),
    );
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=btc_jpy&order_id=1",
    });
    const body = res.json() as Envelope<Record<string, unknown>>;
    expect(body.data).not.toHaveProperty("price");
    expect(body.data.post_only).toBe(false);
  });
});

// 実 API の実測（2026-09-17、認証済みの口座）で決めたコード。`?pair=` を落とすと
// 30009（"Missing asset."）。
//
// **公式一覧に無いペアの 40017 も、いまは扱う。** かつてここには「本モックは文字種しか
// 見ない設計を明示的に選んでいる」と書いていたが、**実 API が `xxx_yyy` に 40017 を
// 返すという実測を受けて覆した**。一覧は `src/engine/pairs.ts` の `OFFICIAL_PAIRS` が
// 持ち、route 層の `isKnownPair()` が見る（`tests/routes/pair-whitelist.test.ts` が
// 4 経路まとめて検査する）。経緯は docs/fidelity.md の「ペア」節。
describe("ペアのコード", () => {
  const build = setupBuildTestServer();

  it("GET order: pair を落とすと 30009", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({ method: "GET", url: "/v1/user/spot/order?order_id=1" });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(30009);
  });

  it("orders_info: order_ids を落とすと 30007", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload: { pair: "btc_jpy" },
    });
    // 失敗でも HTTP は 200（実 API の実測。src/routes/envelope.ts の err の docstring）。
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.data.code).toBe(30007);
  });

  it("orders_info: pair を落とすと 30009", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload: { order_ids: [1] },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.data.code).toBe(30009);
  });
});

/**
 * 実 API が「読めない id」と「読めたが存在しない id」を分けていることを固定する。
 *
 * **根拠はすべて 2026-09-17 の実測**（認証済みの口座、読み取り経路のみ）。それまで
 * モックは前者を `50009` / `20003` に潰しており、`docs/fidelity.md` の
 * 「パラメータの型強制」節に未確定として残していた論点である。
 */
describe("不正な id の error code（実測に合わせた）", () => {
  const build = setupBuildTestServer();

  type Env = { success: number; data: { code?: number } };
  /** 封筒を 1 語にたたむ。成功なら `"success:1"`、失敗なら error code。 */
  const verdict = (e: Env) => (e.success === 1 ? "success:1" : e.data.code);

  /** `GET /v1/user/spot/order` を 1 本投げて、success か error code を返す。 */
  const get = async (url: string) => {
    const { fastify } = await build();
    return verdict((await fastify.inject({ method: "GET", url })).json() as Env);
  };

  /** `POST /v1/user/spot/orders_info` を 1 本投げて、success か error code を返す。 */
  const post = async (payload: Record<string, unknown>) => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload,
    });
    return verdict(res.json() as Env);
  };

  it("GET order: 読めない order_id は 40013（50009 ではない）", async () => {
    expect(await get("/v1/user/spot/order?pair=btc_jpy&order_id=true")).toBe(40013);
    expect(await get("/v1/user/spot/order?pair=btc_jpy&order_id=1.5")).toBe(40013);
    // 同名クエリが 2 本来ると値は配列になる。実 API はこれも 40013 を返す。
    expect(await get("/v1/user/spot/order?pair=btc_jpy&order_id=1&order_id=2")).toBe(40013);
  });

  it("GET order: 読めたが存在しない order_id は今までどおり 50009", async () => {
    expect(await get("/v1/user/spot/order?pair=btc_jpy&order_id=999999")).toBe(50009);
  });

  it("orders_info: order_ids が id の配列でなければ 40014", async () => {
    expect(await post({ pair: "btc_jpy", order_ids: "1" })).toBe(40014);
    expect(await post({ pair: "btc_jpy", order_ids: 1 })).toBe(40014);
    expect(await post({ pair: "btc_jpy", order_ids: [1.5] })).toBe(40014);
  });

  // 一番大きな差。以前は success: 1 と空の一覧を返しており、注文状態の照合の
  // 主経路で実 API と成否が逆になっていた。
  it("orders_info: 空配列は 40014（success: 1 ではない）", async () => {
    expect(await post({ pair: "btc_jpy", order_ids: [] })).toBe(40014);
  });

  // **実 API は `[true]` に 10001（System error）を返す**（実測）。モックは内部エラーを
  // 模す意味がないので 40014 に寄せる。docs/fidelity.md に差として記録してある。
  it("orders_info: order_ids:[true] は 40014（実 API の 10001 は再現しない）", async () => {
    expect(await post({ pair: "btc_jpy", order_ids: [true] })).toBe(40014);
  });

  it("orders_info: pair が文字列でなくても 40017（20003 ではない）", async () => {
    expect(await post({ pair: true, order_ids: [1] })).toBe(40017);
  });

  /**
   * `GET order` 側も同じ `40017` に揃えた（**改訂前は `20003`**）。
   *
   * この経路でスキーマが落とせるのは `pair` だけである——`order_id` は手前の
   * `isOrderIdValue()` が `40013` で、欠落は `isMissing()` が `3000x` で先に拾う。
   * 残るのは「あって文字列でない」`pair` だけなので、欠落（`30009`）と迷う余地が無い
   * （`docs/fidelity.md` の「エラーコード」節）。
   */
  it("GET order: pair が同名 2 本で配列になったら 40017（20003 ではない）", async () => {
    expect(await get("/v1/user/spot/order?pair=btc_jpy&pair=eth_jpy&order_id=1")).toBe(40017);
  });

  /**
   * ミューテーションテストで生き残った変異を殺すための 3 本（`src/routes/params.ts`）。
   *
   * - `isMissing()` の `v === null`: 外すと `null` が「欠落」でなく「不正な値」になり、
   *   `30007` / `30009` の代わりに `40014` / `40017` が返る。JSON の本文は `null` を運べる
   * - `isOrderIdValue()` の型の検査: 外すと `[[1]]` が `String([1]) = "1"` として読めてしまう
   * - `isOrderIdArray()` の `every`: `some` にすると、読める id が 1 つでもあれば通ってしまう
   */
  it("orders_info: null は欠落として 3000x、入れ子の配列と読めない id の混在は 40014", async () => {
    expect(await post({ pair: "btc_jpy", order_ids: null })).toBe(30007);
    expect(await post({ pair: null, order_ids: [1] })).toBe(30009);
    expect(await post({ pair: "btc_jpy", order_ids: [[1]] })).toBe(40014);
    expect(await post({ pair: "btc_jpy", order_ids: [1, "x"] })).toBe(40014);
  });

  /**
   * 本文そのものが object でない（配列）。どのフィールドの問題かを言えないので `20003`
   * （`docs/fidelity.md` の「エラーコード」節）。検査を外すと `null.order_ids` を読んで投げ、
   * 封筒でない 500 になる（ミューテーションテストで生き残っていた）。
   */
  it("orders_info: 本文が配列なら 20003", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/orders_info",
      payload: [{ pair: "btc_jpy", order_ids: [1] }],
    });
    expect(res.statusCode).toBe(200);
    expect(verdict(res.json() as Env)).toBe(20003);
  });

  // 欠落の 3000x を先に返す順序は実測済み。新しい検査で崩していないことを見る。
  it("欠落は今までどおり 3000x が先に出る", async () => {
    expect(await get("/v1/user/spot/order?pair=btc_jpy")).toBe(30006);
    expect(await get("/v1/user/spot/order?order_id=1")).toBe(30009);
    expect(await post({ pair: "btc_jpy" })).toBe(30007);
    expect(await post({ order_ids: [1] })).toBe(30009);
  });
});
