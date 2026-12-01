import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { OrderRecord, OrderStatus } from "../../src/engine/state.ts";
import { buildOrder, buildState } from "../engine/helpers.ts";
import { fcParams } from "../fc-params.ts";
import { setupBuildTestServer, withTestServer } from "./helpers.ts";
import {
  OFFICIAL_FETCH_ORDER_STATUSES,
  orderShape,
  UNIMPLEMENTED_ORDER_FIELDS,
} from "./official-fields.ts";

describe("GET /v1/user/spot/active_orders", () => {
  const build = setupBuildTestServer();

  it("returns open orders", async () => {
    const state = buildState({
      orders: [buildOrder({ id: "1" }), buildOrder({ id: "2", pair: "eth_jpy" })],
    });
    const { fastify } = await build(state);
    const res = await fastify.inject({ method: "GET", url: "/v1/user/spot/active_orders" });
    const body = res.json() as { success: number; data: { orders: unknown[] } };
    expect(body.success).toBe(1);
    expect(body.data.orders).toHaveLength(2);
  });

  it("filters by pair", async () => {
    const state = buildState({
      orders: [buildOrder({ id: "1" }), buildOrder({ id: "2", pair: "eth_jpy" })],
    });
    const { fastify } = await build(state);
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/active_orders?pair=eth_jpy",
    });
    const body = res.json() as { success: number; data: { orders: { pair: string }[] } };
    expect(body.data.orders).toHaveLength(1);
    expect(body.data.orders[0].pair).toBe("eth_jpy");
  });

  it("filters by from_id, since, and count", async () => {
    const state = buildState({
      orders: [
        buildOrder({ id: "1", orderedAt: "2026-01-01T00:00:00.000Z" }),
        buildOrder({ id: "2", price: 5_100_000, orderedAt: "2026-01-01T00:02:00.000Z" }),
        buildOrder({ id: "3", price: 5_200_000, orderedAt: "2026-01-01T00:03:00.000Z" }),
      ],
    });
    const { fastify } = await build(state);
    const res = await fastify.inject({
      method: "GET",
      url: `/v1/user/spot/active_orders?from_id=2&since=${Date.parse("2026-01-01T00:02:00.000Z")}&count=1`,
    });
    const body = res.json() as { data: { orders: { order_id: number }[] } };
    expect(body.data.orders).toHaveLength(1);
    expect(body.data.orders[0]?.order_id).toBe(2);
  });

  /**
   * `end_id` と `end` が**実際に絞り込むこと**を見る。
   *
   * 不正値を断る側（下の「空文字は…」以降）は経路ごとに厚く見ているので、テスト名の
   * 一覧では両方を見ているように読める。だが**絞り込みそのものは 1 件も見ていなかった**——
   * この 2 つの `filter` を no-op に差し替えても 444 件が 1 件も落ちない（実測）。
   *
   * 境界を含むかまで固定する。`docs/fidelity.md` の「active_orders の絞り込み」節が
   * `from_id`/`end_id` も `since`/`end` も inclusive と書いているので、端の 1 件が
   * 残ることを期待値に入れる（`toHaveLength` だけだと境界の扱いが変わっても通る）。
   */
  it("filters by end_id and end", async () => {
    const state = buildState({
      orders: [
        buildOrder({ id: "1", orderedAt: "2026-01-01T00:00:00.000Z" }),
        buildOrder({ id: "2", price: 5_100_000, orderedAt: "2026-01-01T00:02:00.000Z" }),
        buildOrder({ id: "3", price: 5_200_000, orderedAt: "2026-01-01T00:04:00.000Z" }),
      ],
    });
    const { fastify } = await build(state);

    const byId = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/active_orders?end_id=2",
    });
    const idBody = byId.json() as { data: { orders: { order_id: number }[] } };
    expect(idBody.data.orders.map((o) => o.order_id)).toEqual([1, 2]);

    // `end` は `ordered_at` のミリ秒。ちょうど境界の注文 2 が残る。
    const byTime = await fastify.inject({
      method: "GET",
      url: `/v1/user/spot/active_orders?end=${Date.parse("2026-01-01T00:02:00.000Z")}`,
    });
    const timeBody = byTime.json() as { data: { orders: { order_id: number }[] } };
    expect(timeBody.data.orders.map((o) => o.order_id)).toEqual([1, 2]);
  });
});

describe("GET /v1/user/spot/active_orders official field set", () => {
  const build = setupBuildTestServer();

  it("returns objects identical in shape to the official order response", async () => {
    // 公式は「Fetch order information のレスポンスオブジェクトのリスト」と定義する。
    // active_orders 専用の形は存在しないので、注文照会と同じ集合で固定する。
    const { fastify } = await build(buildState({ orders: [buildOrder({ id: "1" })] }));
    const res = await fastify.inject({ method: "GET", url: "/v1/user/spot/active_orders" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Record<string, unknown> };
    // 公式の応答は data 直下に orders だけを持つ。
    expect(Object.keys(body.data)).toEqual(["orders"]);
    const orders = body.data.orders as Record<string, unknown>[];
    expect(orders).toHaveLength(1);
    const s = orderShape(orders[0]!, { type: "limit", canceled: false });
    expect(s.actual).toEqual(s.expected);
    expect(OFFICIAL_FETCH_ORDER_STATUSES).toContain(orders[0]!.status);
    for (const f of UNIMPLEMENTED_ORDER_FIELDS) expect(orders[0]!).not.toHaveProperty(f);
    // アクティブな注文は取消済みではないので canceled_at は出ない。
    expect(orders[0]!).not.toHaveProperty("canceled_at");
  });
});

/**
 * 絞り込みパラメータの不正値。実 API を実測して固定した（2026-09-16、`btc_jpy`）。
 *
 * - `?count=` -> 40006 `"Invalid count."`
 * - `?end=`   -> 40007 `"Invalid end param."`
 *
 * 旧実装は `z.coerce.number()` が `""` を `0` にするため、`?end=` が
 * **`success: 1` のまま常に空配列**を返し、`?count=` は汎用の `20003` を返していた。
 */
describe("絞り込みパラメータの不正値（実 API 実測）", () => {
  const build = setupBuildTestServer();

  const stateWithTwoOrders = () =>
    buildState({ orders: [buildOrder({ id: "1" }), buildOrder({ id: "2" })] });

  it("空文字は「未指定」ではなくパラメータ固有のコードで断る", async () => {
    const { fastify } = await build(stateWithTwoOrders());
    const cases: Array<[string, number]> = [
      ["count=", 40006],
      ["end=", 40007],
      ["end_id=", 40008],
      ["from_id=", 40009],
      ["since=", 40022],
    ];
    for (const [query, code] of cases) {
      const res = await fastify.inject({
        method: "GET",
        url: `/v1/user/spot/active_orders?${query}`,
      });
      expect(res.statusCode, query).toBe(200);
      expect(res.json(), query).toEqual({ success: 0, data: { code } });
    }
  });

  /**
   * 同名のクエリが 2 本来ると値は配列になる。**要素数を数えて先頭を採ったりせず**、
   * 空文字や空白と同じくパラメータ固有のコードで断る（`docs/fidelity.md` の
   * 「同じ名前で複数来る値」節）。**実 API がどう扱うかは未実測**なので、ここで
   * 固定しているのはモックの挙動であって本物との一致ではない。
   *
   * スキーマ側の判定は `tests/schemas/requests.test.ts` が見る。ここで見るのは
   * それが wire 上どの code になるかである。
   */
  it("同名のクエリが 2 本来ても数値へ強制せず、固有のコードで断る", async () => {
    const { fastify } = await build(stateWithTwoOrders());
    const cases: Array<[string, number]> = [
      ["count=1&count=2", 40006],
      ["end=1&end=2", 40007],
      ["end_id=1&end_id=2", 40008],
      ["from_id=1&from_id=2", 40009],
      ["since=1&since=2", 40022],
    ];
    for (const [query, code] of cases) {
      const res = await fastify.inject({
        method: "GET",
        url: `/v1/user/spot/active_orders?${query}`,
      });
      expect(res.statusCode, query).toBe(200);
      expect(res.json(), query).toEqual({ success: 0, data: { code } });
    }
  });

  /**
   * 空白だけの値も空文字と同じ扱いにする。`Number()` は前後の空白を読み飛ばすので
   * `" "` / `"\t"` / `"\n"` / `"\u00a0"` はいずれも `0` になり、空文字と同じ抜け方をする。
   * 旧実装では `?end=%20` が **`success: 1` のまま 0 件**を返していた
   * （`count` だけは `0` が `positive()` に落ちて偶然 `40006` になっていた）。
   */
  it("空白だけの値も空文字と同じコードで断る", async () => {
    const { fastify } = await build(stateWithTwoOrders());
    const cases: Array<[string, number]> = [
      ["end=%20", 40007],
      ["end=%09", 40007],
      ["end=%0a", 40007],
      ["end=%C2%A0", 40007],
      ["since=%20", 40022],
      ["from_id=%20", 40009],
      ["end_id=%20", 40008],
      ["count=%20", 40006],
    ];
    for (const [query, code] of cases) {
      const res = await fastify.inject({
        method: "GET",
        url: `/v1/user/spot/active_orders?${query}`,
      });
      expect(res.statusCode, query).toBe(200);
      expect(res.json(), query).toEqual({ success: 0, data: { code } });
    }
  });

  // 同名クエリが 2 本来ると値は配列になる。要素数を数えずに数値へ強制しない。
  it("同名クエリが 2 本来たら数値へ強制せず断る", async () => {
    const { fastify } = await build(stateWithTwoOrders());
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/active_orders?end=1&end=2",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: 0, data: { code: 40007 } });
  });

  it("数値として読めない値も同じコードで断る", async () => {
    const { fastify } = await build(stateWithTwoOrders());
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/active_orders?count=abc",
    });
    expect(res.json()).toEqual({ success: 0, data: { code: 40006 } });
  });

  it("指定が無いときは今までどおり全件を返す", async () => {
    const { fastify } = await build(stateWithTwoOrders());
    const res = await fastify.inject({ method: "GET", url: "/v1/user/spot/active_orders" });
    const body = res.json() as { success: number; data: { orders: unknown[] } };
    expect(body.success).toBe(1);
    expect(body.data.orders).toHaveLength(2);
  });

  it("複数が不正なときは count / from_id / end_id / since / end の順で先に当たったもの", async () => {
    const { fastify } = await build(stateWithTwoOrders());
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/active_orders?end=&count=",
    });
    expect(res.json()).toEqual({ success: 0, data: { code: 40006 } });
  });

  it("絞り込み以外の不正値は従来どおり 20003", async () => {
    const { fastify } = await build(stateWithTwoOrders());
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/active_orders?pair=a&pair=b",
    });
    expect(res.json()).toEqual({ success: 0, data: { code: 20003 } });
  });
});

/**
 * 数字列として読めない id（v1 / v2 の状態ファイルから移行して残った文字列の id）は、
 * `from_id` / `end_id` を指定したときに結果から外れる（`docs/fidelity.md` の
 * 「active_orders の絞り込み」節）。下のプロパティテストもこれを見るが、入力が乱数なので
 * ミューテーションテストの回によって殺せたり殺せなかったりした。決定的な例で固定する。
 * 外す判定を落とすと、読めない id が `null` として比べられ、`null >= 0` が真になって残る。
 */
describe("active_orders の from_id / end_id と数字列でない id", () => {
  const build = setupBuildTestServer();

  it.each([
    ["from_id=0", ["1"]],
    ["end_id=99", ["1"]],
    ["", ["legacy-a", "1"]],
  ])("%s", async (query, want) => {
    const { fastify } = await build(
      buildState({
        orders: [buildOrder({ id: "legacy-a" }), buildOrder({ id: "1" })],
        nextOrderSeq: 2,
      }),
    );
    const res = await fastify.inject({
      method: "GET",
      url: `/v1/user/spot/active_orders?${query}`,
    });
    const body = res.json() as { data: { orders: { order_id: unknown }[] } };
    expect(body.data.orders.map((o) => String(o.order_id))).toEqual(want);
  });
});

/**
 * 絞り込みを、**テスト側の素朴な参照実装**（配列の filter と slice）とランダムなデータで比べる。
 *
 * 参照実装は `docs/fidelity.md` の「active_orders の絞り込み」節をそのまま書き下したもので、
 * `src/routes/active-orders.ts` の関数は使わない。
 *
 * - 未約定（`UNFILLED` / `PARTIALLY_FILLED`）だけを、**生成順のまま**返す（時刻では並べ替えない）
 * - `pair` は一致、`from_id` / `end_id` は id の数値で、`since` / `end` は `ordered_at` の
 *   ミリ秒で、**どれも境界を含む**
 * - `from_id` / `end_id` を指定したときは、id を 10 進の数字列として読めない注文
 *   （移行で残った文字列の id）は外れる。`"007"` は 7 として比べる
 * - `count` は絞った後の先頭から。**上限は無い**（`trade_history` と違う）
 *
 * データは境界に当たりやすいよう、時刻と id を狭い範囲から取り、同じ時刻の注文を作る。
 * 生成順と時刻の順も揃えない（実時刻モードで時計を戻せば起きる）。
 */
describe("active_orders の絞り込みは参照実装と一致する", () => {
  const BASE = Date.parse("2026-01-01T00:00:00.000Z");
  const PAIRS = ["btc_jpy", "xrp_jpy"] as const;
  const STATUSES: OrderStatus[] = [
    "UNFILLED",
    "PARTIALLY_FILLED",
    "FULLY_FILLED",
    "CANCELED_UNFILLED",
    "CANCELED_PARTIALLY_FILLED",
    "REJECTED",
  ];

  const orderArb = fc.record({
    pair: fc.constantFrom(...PAIRS),
    status: fc.constantFrom(...STATUSES),
    at: fc.integer({ min: 0, max: 8 }),
    // ほとんどは採番どおりの id。ときどき移行で残る形（先頭 0・数字でない）を混ぜる。
    idForm: fc.constantFrom("seq", "seq", "seq", "seq", "padded", "text"),
  });

  /** 数字だけの id を数値として読む（読めなければ null）。参照実装側の独立な判定。 */
  const numericId = (id: string) => (/^[0-9]+$/.test(id) ? Number(id) : null);

  const queryArb = fc.record(
    {
      pair: fc.constantFrom(...PAIRS),
      count: fc.integer({ min: 1, max: 30 }),
      from_id: fc.integer({ min: 0, max: 22 }),
      end_id: fc.integer({ min: 0, max: 22 }),
      since: fc.integer({ min: -1, max: 9 }),
      end: fc.integer({ min: -1, max: 9 }),
    },
    { requiredKeys: [] },
  );

  it("pair / count / from_id / end_id / since / end の組み合わせ", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(orderArb, { maxLength: 20 }),
        fc.array(queryArb, { minLength: 1, maxLength: 8 }),
        async (specs, queries) => {
          const orders: OrderRecord[] = specs.map((o, i) => {
            const seq = i + 1;
            const id =
              o.idForm === "padded"
                ? `00${seq}`
                : o.idForm === "text"
                  ? `legacy-${seq}`
                  : String(seq);
            const partial = o.status.includes("PARTIALLY");
            return buildOrder({
              id,
              pair: o.pair,
              status: o.status,
              executedAmount: partial ? 0.0004 : o.status === "FULLY_FILLED" ? 0.001 : 0,
              executedNotional: partial ? 2000 : o.status === "FULLY_FILLED" ? 5000 : 0,
              orderedAt: new Date(BASE + o.at * 1000).toISOString(),
            });
          });
          await withTestServer(
            buildState({ orders, nextOrderSeq: orders.length + 1 }),
            {},
            {},
            async ({ fastify }) => {
              for (const q of queries) {
                const params = new URLSearchParams();
                if (q.pair !== undefined) params.set("pair", q.pair);
                if (q.count !== undefined) params.set("count", String(q.count));
                if (q.from_id !== undefined) params.set("from_id", String(q.from_id));
                if (q.end_id !== undefined) params.set("end_id", String(q.end_id));
                // 時刻は秒の格子に載せた値と、その 1 ミリ秒前後を混ぜる（境界を含むかを見る）。
                const ms = (k: number) => BASE + k * 1000;
                if (q.since !== undefined)
                  params.set("since", String(ms(q.since) + (q.since % 3) - 1));
                if (q.end !== undefined) params.set("end", String(ms(q.end) + (q.end % 3) - 1));

                let expected = orders.filter(
                  (o) => o.status === "UNFILLED" || o.status === "PARTIALLY_FILLED",
                );
                if (q.pair !== undefined) expected = expected.filter((o) => o.pair === q.pair);
                const fromId = params.get("from_id");
                const endId = params.get("end_id");
                const since = params.get("since");
                const end = params.get("end");
                if (fromId !== null) {
                  expected = expected.filter((o) => {
                    const n = numericId(o.id);
                    return n !== null && n >= Number(fromId);
                  });
                }
                if (endId !== null) {
                  expected = expected.filter((o) => {
                    const n = numericId(o.id);
                    return n !== null && n <= Number(endId);
                  });
                }
                if (since !== null) {
                  expected = expected.filter((o) => Date.parse(o.orderedAt) >= Number(since));
                }
                if (end !== null) {
                  expected = expected.filter((o) => Date.parse(o.orderedAt) <= Number(end));
                }
                if (q.count !== undefined) expected = expected.slice(0, q.count);

                const res = await fastify.inject({
                  method: "GET",
                  url: `/v1/user/spot/active_orders?${params}`,
                });
                const body = res.json() as {
                  success: number;
                  data: { orders: { order_id: unknown }[] };
                };
                expect(body.success, params.toString()).toBe(1);
                // 数値の id は number、読めない id は文字列のまま返る（`toIdOut`）。
                expect(
                  body.data.orders.map((o) => String(o.order_id)),
                  params.toString(),
                ).toEqual(
                  expected.map((o) => (/^[1-9][0-9]*$/.test(o.id) ? String(Number(o.id)) : o.id)),
                );
              }
            },
          );
        },
      ),
      fcParams(60),
    );
  }, 60_000);
});

/**
 * `count` は正の整数なら大きさを問わない（`docs/fidelity.md` の「active_orders の絞り込み」節:
 * 上限は無い）。整数でない・0・負は `40006`。
 *
 * zod 4 の `.int()` は安全な整数の範囲（`Number.MAX_SAFE_INTEGER` 以下）も同時に求めるので、
 * そのまま使うと大きな `count` が `40006` で断られるようになる（zod 3 の `.int()` は整数で
 * あることだけを見ていた）。依存の更新で挙動が変わらないことを固定する。
 */
describe("active_orders の count の範囲", () => {
  const build = setupBuildTestServer();

  it.each([
    ["100000000000000000000", 1],
    ["9007199254740993", 1],
    ["1", 1],
    ["1.5", 0],
    ["0", 0],
    ["-1", 0],
  ])("count=%s → success %s", async (count, success) => {
    const { fastify } = await build(buildState({ orders: [buildOrder({ id: "1" })] }));
    const res = await fastify.inject({
      method: "GET",
      url: `/v1/user/spot/active_orders?count=${count}`,
    });
    const body = res.json() as { success: number; data: { orders?: unknown[]; code?: number } };
    expect(body.success).toBe(success);
    if (success === 1) expect(body.data.orders).toHaveLength(1);
    else expect(body.data.code).toBe(40006);
  });
});
