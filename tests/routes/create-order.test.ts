import { describe, expect, it } from "vitest";
import { OFFICIAL_PAIRS } from "../../src/engine/pairs.ts";
import { activeOrders } from "../../src/engine/state.ts";
import { MAX_ACTIVE_ORDERS } from "../../src/routes/create-order.ts";
import { buildServer } from "../../src/server/http.ts";
import { SessionStore } from "../../src/store/session.ts";
import { buildOrder, buildState, candle } from "../engine/helpers.ts";
import { setupBuildTestServer } from "./helpers.ts";
import {
  OFFICIAL_CREATE_ORDER_STATUSES,
  orderShape,
  UNIMPLEMENTED_ORDER_FIELDS,
} from "./official-fields.ts";

describe("POST /v1/user/spot/order", () => {
  const build = setupBuildTestServer();

  it("creates a limit buy and adds to open orders", async () => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", price: "5000000", side: "buy", type: "limit" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { order_id: number; status: string } };
    expect(body.success).toBe(1);
    expect(body.data.status).toBe("UNFILLED");
    expect(activeOrders(store.state())).toHaveLength(1);
  });

  it("rejects limit buy when funds insufficient", async () => {
    const { fastify } = await build(buildState({ balances: { jpy: 100 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", price: "5000000", side: "buy", type: "limit" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(60001);
  });

  it("注文 id を配り切った状態では 70001 を返し、注文を作らない", async () => {
    const { fastify, store } = await build(
      buildState({ balances: { jpy: 10_000_000 }, nextOrderSeq: Number.MAX_SAFE_INTEGER + 1 }),
    );
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", price: "5000000", side: "buy", type: "limit" },
    });
    expect(res.json()).toEqual({ success: 0, data: { code: 70001 } });
    expect(store.state().orders).toHaveLength(0);
  });

  // `constructor_jpy` は公式一覧に無いので、残高を見る前にペアの検査で 40017 になる。
  //
  // かつてここは 60001（残高不足）を期待していた。`constructor` を base に持つペアでは
  // availableOf が NaN を返し、`NaN < amount` が false になるため残高ゼロの売りが受理されて
  // いた、という回帰の番人だったためである。**その回帰自体は engine 側で押さえている**
  // （`tests/engine/state.test.ts` の computeLocked / availableOf、`invariants.test.ts`、
  // `persist.test.ts`、`transitions.test.ts`）。いずれも state を直接組むのでこの経路の
  // 検査を通らず、状態ファイル由来の `constructor_jpy` という本来の侵入口を塞ぎ続ける。
  // ここで見るのは「ペアの検査が残高の検査より先に効くこと」だけにする。
  it("rejects a pair outside the official list before checking the balance", async () => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 1_000_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: {
        pair: "constructor_jpy",
        amount: "999",
        price: "100",
        side: "sell",
        type: "limit",
      },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(40017);
    expect(activeOrders(store.state())).toHaveLength(0);
  });

  it("fills market buy at latest candle close", async () => {
    const now = Date.now();
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000 } }), {
      btc_jpy: [candle(now - 60_000, 4_990_000, 5_010_000, 4_980_000, 5_000_000)],
    });
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", side: "buy", type: "market" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      success: number;
      data: { status: string; price?: string; average_price: string };
    };
    expect(body.success).toBe(1);
    expect(body.data.status).toBe("FULLY_FILLED");
    expect(body.data.price).toBeUndefined();
    expect(Number(body.data.average_price)).toBe(5_000_000);
    expect(store.state().balances.btc).toBe("0.001");
    expect(store.state().trades).toHaveLength(1);
  });

  // pair の欠落は 30009（"Missing asset."）。GET order / orders_info と揃える。
  // この経路も 2026-09-17 に実 API で実測済み（pair が無いと取引できる先が無いので
  // 注文は成立しない）。空白だけの値は下の別テストで 40017 を見る。
  it.each([[undefined], [""]])("returns 30009 when pair is missing: %p", async (pair) => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: {
        ...(pair === undefined ? {} : { pair }),
        amount: "0.001",
        price: "5000000",
        side: "buy",
        type: "limit",
      },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(30009);
  });

  // 空白だけの `pair` は「欠落」ではなく「不正な値」。`isMissing()` が trim しないので
  // `pairAssets()` まで進んで 40017 になる。**実 API も 40017 を返すことを実測した**
  // （2026-09-17）。偶然そうなっていたのではなく一致している、という記録。
  it("returns 40017 when pair is whitespace only", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "   ", amount: "0.001", price: "5000000", side: "buy", type: "limit" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(40017);
  });

  it("rejects invalid pair", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc", amount: "0.001", price: "5000000", side: "buy", type: "limit" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(40017);
  });

  it("does not tick existing orders when the pair is malformed", async () => {
    const t0 = Date.parse("2026-01-01T00:00:00.000Z");
    const { fastify, store } = await build(
      buildState({
        balances: { jpy: 10_000 },
        lastTickAt: new Date(t0).toISOString(),
        orders: [buildOrder({ id: "1", side: "buy", price: 100, startAmount: 1 })],
      }),
      { btc_jpy: [candle(t0 + 60_000, 110, 110, 50, 105)] },
    );
    const before = structuredClone(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc", amount: "0.001", price: "5000000", side: "buy", type: "limit" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(40017);
    expect(store.state()).toEqual(before);
    expect(activeOrders(store.state())).toHaveLength(1);
  });

  // 記号入りのペアは pairAssets が弾く。既存の分岐（create-order.ts の
  // `if (!pairAssets(pair)) return err(ErrorCode.INVALID_ASSET)`）がそのまま 40017 を返す。
  it.each([["../../admin_jpy"], ["btc?a=1_jpy"], ["btc#frag_jpy"]])(
    "rejects a pair with URL metacharacters: %s",
    async (pair) => {
      const { fastify } = await build();
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/user/spot/order",
        payload: { pair, amount: "0.001", price: "5000000", side: "buy", type: "limit" },
      });
      const body = res.json() as { success: number; data: { code: number } };
      expect(body.success).toBe(0);
      expect(body.data.code).toBe(40017);
    },
  );

  // 記号入りのペアで発注しても、外向きの足取得が 1 回も起きないこと。
  // market は getLatestPrice を呼ぶ前に弾く必要がある。
  it.each([["../../admin_jpy"], ["btc?a=1_jpy"], ["btc#frag_jpy"]])(
    "never fetches candles for a pair with URL metacharacters: %s",
    async (pair) => {
      const pairs: string[] = [];
      const state = buildState({ balances: { jpy: 10_000_000 } });
      const store = new SessionStore(state, {
        path: null,
        fillMode: "market",
        fetchCandles: async (p) => {
          pairs.push(p);
          return { success: true, data: [] };
        },
      });
      const fastify = await buildServer({ store, logger: false, controlEnabled: false });
      try {
        for (const type of ["limit", "market"] as const) {
          const res = await fastify.inject({
            method: "POST",
            url: "/v1/user/spot/order",
            payload: {
              pair,
              amount: "0.001",
              side: "buy",
              type,
              ...(type === "limit" ? { price: "5000000" } : {}),
            },
          });
          const body = res.json() as { success: number; data: { code: number } };
          expect(body.data.code).toBe(40017);
        }
        expect(pairs).toEqual([]);
      } finally {
        await fastify.close();
      }
    },
  );

  // ホワイトリストにしたことの証明。文字種は正しいが公式一覧に無いペアは 40017 で断り、
  // 注文を作らない。**この経路の 40017 は実測ではなく外挿**（照会 4 経路で `xxx_yyy` が
  // 40017 だったことから。発注は実弾になるので実 API では測れない）。
  // 根拠と留保は `docs/fidelity.md` の「ペア」節にある。
  it("rejects a well-formed pair that is not in the official pair list", async () => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "foo_jpy", amount: "0.001", price: "5000000", side: "buy", type: "limit" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(40017);
    expect(activeOrders(store.state())).toHaveLength(0);
  });

  // 一覧にあるペアは通る（上の拒否が「全部断っている」わけではないことの対照）。
  // **発注停止のペアは対照に使えない**——`70017` で断るようになったので、ここは
  // 停止していないペアだけを並べる（停止ペアの側は下の「発注停止のペア」の describe が見る）。
  it("accepts pairs in the official list that are not order-suspended", async () => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000, btc: 100 } }));
    for (const pair of ["xrp_jpy", "ltc_jpy"]) {
      // 価格は既定桁（btc_jpy の 0 桁）に合わせる。未登録ペアの桁を仮置きする決定は
      // 今回変えていないので、`xrp_jpy` の価格も整数でないと `40020` で弾かれる。
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/user/spot/order",
        payload: { pair, amount: "1", price: "1", side: "buy", type: "limit" },
      });
      expect((res.json() as { success: number }).success).toBe(1);
    }
    expect(activeOrders(store.state()).map((o) => o.pair)).toEqual(["xrp_jpy", "ltc_jpy"]);
  });

  it("rejects a malformed pair on market before looking up a price", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc", amount: "0.001", side: "buy", type: "market" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(40017);
  });

  // スキーマ（`amount` の `refine((n) => n > 0)`）で落ちる経路。**落ちたのが `amount` である
  // ことは zod の issue から分かる**ので、汎用の `20003` ではなく `40001` を返す
  // （`docs/fidelity.md` の「エラーコード」節。改訂前は `20003`）。
  it("rejects a negative amount with 40001", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "-1", side: "buy", type: "limit", price: "5000000" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(40001);
  });

  it("returns 30001 when amount is missing", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", price: "5000000", side: "buy", type: "limit" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.data.code).toBe(30001);
  });

  it("returns 30013 when side is missing", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", price: "5000000", type: "limit" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.data.code).toBe(30013);
  });

  it("returns 30015 when type is missing", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", price: "5000000", side: "buy" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.data.code).toBe(30015);
  });

  it("returns 30012 when limit price is missing", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", side: "buy", type: "limit" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.data.code).toBe(30012);
  });

  /**
   * 桁溢れの 2 つを**同じ形で**見る。
   *
   * 改訂前は数量が `60004`、価格が `20003` と 2 つのコードに割れていた。同じ「桁が合わない」
   * 失敗なので、それぞれのフィールドの不正値コードへ寄せた（数量 `40001` / 価格 `40020`）。
   * **`60004` の公式の意味は最小数量割れ**で桁溢れではないため、番号は空けてある
   * （`docs/fidelity.md` の「エラーコード」節）。
   */
  it("returns 40001 when amount exceeds pair digits", async () => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.00001", price: "5000000", side: "buy", type: "limit" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(40001);
    expect(store.state().orders).toEqual([]);
  });

  it("returns 40020 when price exceeds pair digits", async () => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      // btc_jpy の価格桁は 0。小数を持つ価格は桁に乗らない。
      payload: { pair: "btc_jpy", amount: "0.001", price: "5000000.5", side: "buy", type: "limit" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(40020);
    expect(store.state().orders).toEqual([]);
  });

  /**
   * 非正の `price` / `amount` を断ることを wire の応答で固定する。
   *
   * **`price` を守っているのは `placeOrder` の `refPrice <= 0` 1 行だけである。**
   * `src/schemas/requests.ts` は `amount` に `refine((n) => n > 0)` を持つのに
   * `price` には持たないので（`price: bodyDecimal.optional()`）、0 はスキーマを素通りする。
   * その 1 行を `< 0` に変えると**価格 0 の注文が `success: 1` で通り、ロック額も 0 になる**
   * ——それでも 458 件が 1 件も落ちなかった（隔離コピーで実測）。
   *
   * 欠落（`30012` / `30001`）とは別のコードになることも併せて見る。0 を「未指定」と
   * 同じ扱いに寄せると、利用側はこの 2 つを区別できなくなる。
   *
   * **`price` と `amount` でコードが分かれる**のがこの改訂の要点で、改訂前は 4 件とも
   * `20003` だった。`price` の非正値は engine の `INVALID_PRICE` / `LIMIT_PRICE_REQUIRED`
   * を通って `40020` に、`amount` の非正値はスキーマの `refine` で落ちて `40001` になる。
   */
  it.each([
    ["price が 0", { price: 0 }, 40020],
    ["price が負", { price: -1 }, 40020],
    ["amount が 0", { amount: 0 }, 40001],
    ["amount が負", { amount: -0.001 }, 40001],
  ])("%s なら %d で断り、注文を作らない", async (_label, override, code) => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: {
        pair: "btc_jpy",
        amount: 0.001,
        price: 5_000_000,
        side: "buy",
        type: "limit",
        ...override,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(code);
    // 応答だけでなく状態も見る。断ったのに注文が残っていたら意味がない。
    expect(store.state().orders).toEqual([]);
  });

  it("0 と欠落は別のコードで断る（40020 / 40001 と 30012 / 30001）", async () => {
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const post = async (payload: Record<string, unknown>) => {
      const res = await fastify.inject({ method: "POST", url: "/v1/user/spot/order", payload });
      return (res.json() as { data: { code: number } }).data.code;
    };
    const base = { pair: "btc_jpy", side: "buy", type: "limit" };

    expect(await post({ ...base, amount: 0.001, price: 0 })).toBe(40020);
    expect(await post({ ...base, amount: 0.001 })).toBe(30012);
    expect(await post({ ...base, amount: 0, price: 5_000_000 })).toBe(40001);
    expect(await post({ ...base, price: 5_000_000 })).toBe(30001);
  });

  it("market の 0 数量も 40001 で断る（価格は市場から取る経路）", async () => {
    // market は `price` を送らず `marketPrice` を使うので、`amount` 側だけが残る。
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000 } }), {
      btc_jpy: [
        candle(Date.parse("2026-01-01T00:01:00.000Z"), 5_000_000, 5_000_000, 5_000_000, 5_000_000),
      ],
    });
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: 0, side: "buy", type: "market" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(40001);
    expect(store.state().orders).toEqual([]);
  });
});

/**
 * **不正値のフィールドごとに公式のコードを返す**ことを wire の応答で固定する。
 *
 * 改訂前はこの群がすべて汎用の `20003`（数量の桁溢れだけ `60004`）に潰れており、
 * 利用側はコードから「どのフィールドが悪いのか」を読み取れなかった。公式 `errors.md`
 * （コミット `0badd680`）には該当する番号が揃っている——`40001` "Invalid order quantity."、
 * `40020` "Invalid order price."、`40021` "Invalid order side."、`40024` "Invalid order type."。
 *
 * **実 API がこれらを返すことは実測していない**（発注は実弾になる）。意味から選んだ推測で、
 * 改訂前の `20003` / `60004` も実測ではなかった（`docs/fidelity.md` の「エラーコード」節）。
 */
describe("発注パラメータの不正値は公式のコードで断る", () => {
  const build = setupBuildTestServer();

  /** 1 本投げて error code を返す。成功したら `"success:1"` を返して取り違えを防ぐ。 */
  const post = async (payload: Record<string, unknown>) => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000, btc: 1 } }));
    const res = await fastify.inject({ method: "POST", url: "/v1/user/spot/order", payload });
    const body = res.json() as { success: number; data: { code?: number } };
    // 断ったときは状態を変えない。コードだけ見て「断った」と思い込まないための対照。
    if (body.success === 0) expect(store.state().orders).toEqual([]);
    return body.success === 1 ? "success:1" : body.data.code;
  };

  const base = { pair: "btc_jpy", amount: "0.001", price: "5000000", side: "buy", type: "limit" };

  // 上限は `src/engine/transitions.ts` の `MAX_QUANTITY`（1e15）。値を直に書くのは、定数を
  // 変えたときに `docs/fidelity.md` の「数量・価格の精度」節との食い違いをここで見つけるため。
  it("数量・価格・代金が上限（1e15）を超える注文は 40001 / 40020", async () => {
    expect(await post({ ...base, amount: "2e15" })).toBe(40001);
    expect(await post({ ...base, price: "2e15" })).toBe(40020);
    expect(await post({ ...base, amount: "100000000", price: "100000000" })).toBe(40001);
    // レビューで見つかった入力。有限の数量と価格から代金が Infinity になっていた。
    expect(await post({ ...base, side: "sell", amount: "1e200", price: "1e200" })).toBe(40001);
  });

  it("side が buy / sell のどちらでもなければ 40021", async () => {
    expect(await post({ ...base, side: "long" })).toBe(40021);
    expect(await post({ ...base, side: 1 })).toBe(40021);
  });

  it("type が limit / market のどちらでもなければ 40024", async () => {
    expect(await post({ ...base, type: "stop_limit" })).toBe(40024);
    expect(await post({ ...base, type: true })).toBe(40024);
  });

  it("amount が数値として読めなければ 40001", async () => {
    expect(await post({ ...base, amount: "abc" })).toBe(40001);
    expect(await post({ ...base, amount: {} })).toBe(40001);
  });

  it("price が数値として読めなければ 40020", async () => {
    expect(await post({ ...base, price: "abc" })).toBe(40020);
    expect(await post({ ...base, price: {} })).toBe(40020);
  });

  // `Number()` なら数として読める値（`true` → 1、`"0x10"` → 16、`[0.5]` → 0.5）。改訂前は
  // どれも `success: 1` で注文になっていた（`docs/fidelity.md` の「パラメータの型強制」節）。
  it.each([
    ["真偽値", true],
    ["16 進の文字列", "0x10"],
    ["要素 1 つの配列", ["0.001"]],
  ])("amount / price が %s なら 40001 / 40020", async (_label, v) => {
    expect(await post({ ...base, side: "sell", amount: v })).toBe(40001);
    expect(await post({ ...base, price: v })).toBe(40020);
  });

  // 0 でないのに最小単位へ丸めると 0 になる値。`> 0` の検査も桁の検査の許容幅も通るので、
  // 改訂前は数量 `"0.0000"`・価格 `"0"` の注文になっていた。
  it("最小単位に満たない amount / price は 40001 / 40020", async () => {
    expect(await post({ ...base, amount: "5e-13" })).toBe(40001);
    expect(await post({ ...base, amount: "0.00000000000005" })).toBe(40001);
    expect(await post({ ...base, price: "5e-9" })).toBe(40020);
  });

  // 許容幅の内で桁から外れた値（倍精度の誤差など）は、最も近い格子点へ寄せて注文に記録する。
  it("数値で送られ、桁から許容幅の内で外れた amount / price は、最も近い格子点へ寄せる", async () => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: {
        pair: "btc_jpy",
        amount: 0.1 + 0.2,
        price: 49.999999999,
        side: "buy",
        type: "limit",
      },
    });
    expect(res.json()).toMatchObject({
      success: 1,
      data: { start_amount: "0.3000", price: "50" },
    });
    expect(store.state().orders[0]).toMatchObject({ startAmount: "0.3", price: "50" });
  });

  /** 文字列は倍精度を通らないので寄せない。許容幅の内でも、桁から外れていれば受け付けない。 */
  it.each([
    ["amount", { amount: "0.30000000000000004", price: "50" }, 40001],
    ["amount（大きな値）", { amount: "1000000000000.00001", price: "1" }, 40001],
    ["price", { amount: "0.3", price: "49.999999999" }, 40020],
  ])("桁から外れた文字列の %s は受け付けない", async (_label, payload, code) => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", side: "buy", type: "limit", ...payload },
    });
    expect(res.json()).toEqual({ success: 0, data: { code } });
    expect(store.state().orders).toEqual([]);
  });

  /** 上限は寄せる前の値で見る。寄せた後で見ると、上限をわずかに超える数値が上限に寄って通る。 */
  it.each([
    ["amount", { amount: 1_000_000_000_000_000.4, price: "1" }, 40001],
    ["price", { amount: "0.0001", price: 1_000_000_000_000_000.4 }, 40020],
    ["price（文字列）", { amount: "0.0001", price: "1000000000000000.49" }, 40020],
  ])("上限をわずかに超える %s は受け付けない", async (_label, payload, code) => {
    const { fastify, store } = await build(
      buildState({ balances: { jpy: "1000000000000000", btc: "1000000000000000" } }),
    );
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", side: "sell", type: "limit", ...payload },
    });
    expect(res.json()).toEqual({ success: 0, data: { code } });
    expect(store.state().orders).toEqual([]);
  });

  it("成行に添えた price: null / 空文字は無視して約定させる", async () => {
    for (const price of [null, ""]) {
      const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }), {
        btc_jpy: [candle(Date.now() - 60_000, 4_990_000, 5_010_000, 4_980_000, 5_000_000)],
      });
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/user/spot/order",
        payload: { pair: "btc_jpy", amount: "0.001", side: "buy", type: "market", price },
      });
      expect(res.json()).toMatchObject({ success: 1, data: { status: "FULLY_FILLED" } });
    }
  });

  // 価格の桁を検査するのは指値だけである。成行の `price` は発注に使わないので、桁が合わなくても通す
  // （`docs/fidelity.md` の「数量・価格の精度」節）。
  it("成行に添えた price は、桁が合わなくても無視して約定させる", async () => {
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }), {
      btc_jpy: [candle(Date.now() - 60_000, 4_990_000, 5_010_000, 4_980_000, 5_000_000)],
    });
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", side: "buy", type: "market", price: "1.5" },
    });
    expect(res.json()).toMatchObject({
      success: 1,
      data: { status: "FULLY_FILLED", average_price: "5000000" },
    });
    // 同じ値でも、指値なら桁が合わないので 40020 になる。
    expect(await post({ ...base, price: "1.5" })).toBe(40020);
  });

  // 0 以下の `price` も、成行では発注に使わないので通す。数値として読めない値だけは、
  // 種別に関係なく本文の検証で 40020 になる。
  it("成行に添えた price は、0 以下でも無視して約定させる。数値でなければ 40020", async () => {
    for (const price of ["0", "-1"]) {
      const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }), {
        btc_jpy: [candle(Date.now() - 60_000, 4_990_000, 5_010_000, 4_980_000, 5_000_000)],
      });
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/user/spot/order",
        payload: { pair: "btc_jpy", amount: "0.001", side: "buy", type: "market", price },
      });
      expect(res.json()).toMatchObject({
        success: 1,
        data: { status: "FULLY_FILLED", average_price: "5000000" },
      });
      // 同じ値でも、指値なら 40020 になる。
      expect(await post({ ...base, price })).toBe(40020);
    }
    expect(await post({ ...base, type: "market", price: "abc" })).toBe(40020);
  });

  // 価格の上限も同じで、検査するのは指値だけである。成行は約定に使う終値のほうを検査する。
  it("成行に添えた price は、上限を超えていても無視して約定させる", async () => {
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }), {
      btc_jpy: [candle(Date.now() - 60_000, 4_990_000, 5_010_000, 4_980_000, 5_000_000)],
    });
    const overLimit = "1000000000000001";
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", side: "buy", type: "market", price: overLimit },
    });
    expect(res.json()).toMatchObject({
      success: 1,
      data: { status: "FULLY_FILLED", average_price: "5000000" },
    });
    // 同じ値でも、指値なら上限を超えるので 40020 になる。
    expect(await post({ ...base, price: overLimit })).toBe(40020);
  });

  // `pair` がスキーマで落ちる経路は「あって文字列でない」だけである（欠落は上流の
  // `missingCreateOrderCode()` が `30009` で先に拾う）。だから `40017` に寄せられる。
  it("pair が文字列でなければ 40017", async () => {
    expect(await post({ ...base, pair: true })).toBe(40017);
    expect(await post({ ...base, pair: ["btc_jpy"] })).toBe(40017);
  });

  /**
   * **複数のフィールドが同時に落ちたときの優先順**を固定する。
   *
   * 並びは同じ経路の欠落検査（`missingCreateOrderCode()`）と同じ
   * `pair` → `amount` → `side` → `type` → `price` で、`src/routes/params.ts` の
   * `CREATE_ORDER_PARAM_ORDER` が唯一の出典である。**実 API の優先順は未実測**なので、
   * 利用側はこの選択に依存しないこと。ここで固定するのは「欠落と不正値で並びが食い違わない」
   * という設計判断のほうである。
   */
  it("同時に落ちたときは pair → amount → side → type → price の順", async () => {
    expect(await post({ ...base, pair: true, amount: "x", side: "x", type: "x", price: "x" })).toBe(
      40017,
    );
    expect(await post({ ...base, amount: "x", side: "x", type: "x", price: "x" })).toBe(40001);
    expect(await post({ ...base, side: "x", type: "x", price: "x" })).toBe(40021);
    expect(await post({ ...base, type: "x", price: "x" })).toBe(40024);
    expect(await post({ ...base, price: "x" })).toBe(40020);
  });

  // 欠落の `3000x` は不正値より先に出る。**実測されているのは欠落そのものに返るコード**で
  // （`pair` の欠落 → `30009` を 3 経路で確認。`docs/fidelity.md` の「エラーコード」節）、
  // **欠落と不正値が同時にあるときどちらが勝つかは実測していない**。ここで固定するのは
  // モックの設計判断——欠落の検査をスキーマ検証より前に置く——であって、実 API の
  // 優先順の再現ではない。今回の改訂でその判断を崩していないことを見る。
  it("欠落は今までどおり 3000x が先に出る", async () => {
    expect(await post({ ...base, pair: undefined, side: "x" })).toBe(30009);
    expect(await post({ ...base, amount: undefined, side: "x" })).toBe(30001);
    expect(await post({ ...base, side: undefined, type: "x" })).toBe(30013);
    expect(await post({ ...base, type: undefined })).toBe(30015);
    expect(await post({ ...base, price: undefined })).toBe(30012);
  });

  // フィールドの順（pair → amount → …）が効くのは同じ段階の中だけで、段階をまたぐと
  // 前の段階のコードが先に返る（`docs/fidelity.md` の「エラーコード」節の段階の一覧）。
  // 段階は 欠落 → 型や範囲の不正 → 存在しないペア → 桁あふれ の順。
  it("段階が違えば、フィールドの順より段階の順が先に効く", async () => {
    // pair は文字列でない（型の不正）が、amount の欠落のほうが前の段階。
    expect(await post({ ...base, pair: true, amount: undefined })).toBe(30001);
    // pair は一覧に無い（存在しないペア）が、amount の型の不正のほうが前の段階。
    expect(await post({ ...base, pair: "xxx_yyy", amount: false })).toBe(40001);
    // amount は桁あふれだが、side が選択肢に無い（範囲の不正）ほうが前の段階。
    expect(await post({ ...base, amount: "0.00001", side: "wrong" })).toBe(40021);
  });

  // 本文そのものが object でないときは、どのフィールドの問題かを言えない。
  // **`20003` 据え置き**（`docs/fidelity.md` の「エラーコード」節）。
  it("本文が object でなければ 20003 に落ちる", async () => {
    const { fastify } = await build();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: [1, 2, 3],
    });
    expect(res.json()).toEqual({ success: 0, data: { code: 20003 } });
  });
});

describe("POST /v1/user/spot/order official field set", () => {
  const build = setupBuildTestServer();

  it("returns exactly the fields the official create-order response defines (limit)", async () => {
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", price: "5000000", side: "buy", type: "limit" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Record<string, unknown> };
    const s = orderShape(body.data, { type: "limit", canceled: false });
    expect(s.actual).toEqual(s.expected);
    expect(OFFICIAL_CREATE_ORDER_STATUSES).toContain(body.data.status);
    for (const f of UNIMPLEMENTED_ORDER_FIELDS) expect(body.data).not.toHaveProperty(f);
  });

  it("returns exactly the fields the official create-order response defines (market)", async () => {
    const now = Date.now();
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }), {
      btc_jpy: [candle(now - 60_000, 4_990_000, 5_010_000, 4_980_000, 5_000_000)],
    });
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", side: "buy", type: "market" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Record<string, unknown> };
    const s = orderShape(body.data, { type: "market", canceled: false });
    expect(s.actual).toEqual(s.expected);
    expect(OFFICIAL_CREATE_ORDER_STATUSES).toContain(body.data.status);
    for (const f of UNIMPLEMENTED_ORDER_FIELDS) expect(body.data).not.toHaveProperty(f);
  });
});

/**
 * 発注停止のペア（公式 `pairs.md` の "Order suspended flag (delisted)" が `true` の 18 ペア）
 * への新規発注を `70017` で断る（`docs/fidelity.md` の「ペア」節）。
 *
 * **fail-closed であることが要点。** 停止ペアへ実際に発注したとき実 API が何を返すかは
 * 実測していないが、成功させると本番で成立しない注文について利用側が「成功する」という
 * 契約を学習してしまう。だから発注を受け付けない。
 *
 * **断るのは新規発注だけ。** 照会は `tests/routes/pair-whitelist.test.ts`、既存注文の取消は
 * `tests/routes/cancel-order.test.ts` が、停止ペアでも通ることを固定している。公式が
 * `stop_order` と `stop_order_and_cancel` を書き分けているためで（`rest-api.md:1696-1697`）、
 * **この非対称を「揃っている方が自然だから」で崩さないこと。**
 */
describe("発注停止のペア", () => {
  const build = setupBuildTestServer();

  /** 停止ペアと非停止ペアを表から導く。手で書くと表を直したときに食い違う。 */
  const suspended = OFFICIAL_PAIRS.filter((p) => p.orderSuspended).map((p) => p.pair);
  const allowed = OFFICIAL_PAIRS.filter((p) => !p.orderSuspended).map((p) => p.pair);

  it("導出が空振りしていない（18 ペアが停止、残りは発注できる）", () => {
    expect(suspended).toHaveLength(18);
    expect(allowed).toHaveLength(OFFICIAL_PAIRS.length - 18);
    // `btc_jpy` は停止側に入らない（入ったら基本のシナリオが丸ごと止まる）。
    expect(suspended).not.toContain("btc_jpy");
  });

  it("停止ペアへの指値は 70017 で断り、状態を変えない", async () => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000, btc: 100 } }));
    const before = structuredClone(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "xrp_btc", amount: "1", price: "1", side: "sell", type: "limit" },
    });
    // 互換ルートなので HTTP は 200 + 封筒（`src/routes/envelope.ts` の `err`）。
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(70017);
    expect(store.state()).toEqual(before);
    expect(activeOrders(store.state())).toHaveLength(0);
  });

  /**
   * 成行でも断る。**価格を引きに行く前**に断ることを、足を 1 本も渡さないことで示す
   * （引きに行っていれば `getLatestPrice()` が `null` を返して `70001` になる）。
   */
  it("停止ペアへの成行も 70017 で断る（価格を引く前）", async () => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000, btc: 100 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "xrp_btc", amount: "1", side: "sell", type: "market" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(70017);
    expect(activeOrders(store.state())).toHaveLength(0);
  });

  it.each(suspended)("%s は発注できない", async (pair) => {
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000, btc: 100 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair, amount: "1", price: "1", side: "buy", type: "limit" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(70017);
  });

  /**
   * 断る側だけ見ていると「全部断っている」実装でも通る。非停止ペアが通ることを併せて見る。
   *
   * 数量・価格は既定桁（`btc_jpy` の数量 4 桁・価格 0 桁）に合わせる。61 ペアの桁を
   * 仮置きする決定は今回変えていない（`docs/fidelity.md` の「数量・価格の精度」節）。
   */
  it.each(allowed)("%s は従来どおり発注できる", async (pair) => {
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000, btc: 100 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair, amount: "1", price: "1", side: "buy", type: "limit" },
    });
    expect((res.json() as { success: number }).success).toBe(1);
  });

  /**
   * **停止ペアの active な注文を持つ state を壊さない。** この規則より前に書かれた状態
   * ファイルには停止ペアの注文が残り得る。発注時の検査であって状態の妥当性検査ではない
   * ので、読み込みも照会も通る（取り除く手段は `cancel-order.test.ts` が見る）。
   */
  it("停止ペアの active な注文を持つ state を読み込める", async () => {
    const state = buildState({
      balances: { jpy: 1_000_000, btc: 100 },
      orders: [buildOrder({ id: "7", pair: "xrp_btc", side: "buy", price: 1, startAmount: 1 })],
    });
    const { fastify, store } = await build(state);
    expect(activeOrders(store.state()).map((o) => o.id)).toEqual(["7"]);
    const res = await fastify.inject({
      method: "GET",
      url: "/v1/user/spot/order?pair=xrp_btc&order_id=7",
    });
    const body = res.json() as { success: number; data: { status: string } };
    expect(body.success).toBe(1);
    expect(body.data.status).toBe("UNFILLED");
  });
});

/**
 * 同時に持てる未約定注文の本数の上限（`docs/fidelity.md` の「同時未約定注文の上限」節）。
 *
 * 上限の値 30 は公式のエラー定義が文言に持つ（`errors.md:202` "Too many Simultaneous orders,
 * current limit is 30."）。**適用条件は公式ドキュメントから読み取れない**——この番号は
 * `errors.md` にしか無く、`rest-api.md` の Create new order には出てこない。**数える単位を
 * 口座全体にしたのは推測である。**
 *
 * **境界の両側を見る。** 30 本ちょうどが置けることを見ないと、「全部断る」実装でも
 * `60011` のテストだけは通ってしまう（`cancel_orders` の `40015` と同じ理由）。
 *
 * **`cancel_orders` の 30 件上限（`40015`）とは別の制限。** 同じ 30 だが数える対象が違い、
 * あちらは `tests/routes/cancel-order.test.ts` が固定している。
 */
describe("同時未約定注文の上限", () => {
  const build = setupBuildTestServer();

  /** 上限を数えるぶんの残高を持つ状態。1 本 0.001 btc × 5,000,000 円 ≒ 5,006 円のロック。 */
  const richState = () => buildState({ balances: { jpy: 10_000_000, btc: 100 } });

  const place = (fastify: Awaited<ReturnType<typeof build>>["fastify"], price = 5_000_000) =>
    fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: {
        pair: "btc_jpy",
        amount: "0.001",
        price: String(price),
        side: "buy",
        type: "limit",
      },
    });

  const codeOf = (res: Awaited<ReturnType<typeof place>>) =>
    (res.json() as { success: number; data: { code?: number } }).data.code;

  it("上限の値は公式のエラー定義どおり 30 本である", () => {
    expect(MAX_ACTIVE_ORDERS).toBe(30);
  });

  it(`${MAX_ACTIVE_ORDERS} 本ちょうどは置ける`, async () => {
    const { fastify, store } = await build(richState(), {}, { fillMode: "manual" });
    for (let i = 0; i < MAX_ACTIVE_ORDERS; i++) {
      const res = await place(fastify);
      expect((res.json() as { success: number }).success).toBe(1);
    }
    expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS);
  });

  it(`${MAX_ACTIVE_ORDERS + 1} 本目は 60011 で断り、状態を一切変えない`, async () => {
    const { fastify, store } = await build(richState(), {}, { fillMode: "manual" });
    for (let i = 0; i < MAX_ACTIVE_ORDERS; i++) await place(fastify);
    // 「注文が増えていない」だけでなく「状態が一切変わらない」ことを見る。判定は
    // `store.tick()` より前にあるので、採番（`nextOrderSeq`）も `updatedAt` も動かない。
    const before = structuredClone(store.state());
    const res = await place(fastify);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(60011);
    expect(store.state()).toEqual(before);
    expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS);
    expect(store.state().orders).toHaveLength(MAX_ACTIVE_ORDERS);
  });

  it("1 本取り消して 29 本にすると、また置ける", async () => {
    const { fastify, store } = await build(richState(), {}, { fillMode: "manual" });
    for (let i = 0; i < MAX_ACTIVE_ORDERS; i++) await place(fastify);
    expect(codeOf(await place(fastify))).toBe(60011);

    const canceled = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/cancel_order",
      payload: { pair: "btc_jpy", order_id: 1 },
    });
    expect((canceled.json() as { success: number }).success).toBe(1);
    // 終端（`CANCELED_UNFILLED`）は `STATUS_KIND` の `"terminal"` なので数に入らない。
    expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS - 1);
    expect(store.state().orders).toHaveLength(MAX_ACTIVE_ORDERS);

    expect((await place(fastify)).json()).toMatchObject({ success: 1 });
    expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS);
  });

  /**
   * **部分約定した注文は数に入る。** `PARTIALLY_FILLED` は `STATUS_KIND` の `"active"` で、
   * `activeOrders()` が返す。数え方を `activeOrders()` に寄せたことの要点がここで、
   * 「未約定 = `UNFILLED` だけ」と読み替えた実装ならこのテストが落ちる。
   *
   * 部分約定は `/_control/orders/:id/fill` で起こす（残量の一部だけを約定させる）。
   * state を手で組むと trade 記録と `executedAmount` の整合（不変量 5）を自分で保つ必要があり、
   * 実際の遷移を通したほうが確かである。
   */
  it("部分約定した注文も数に入る", async () => {
    const { fastify, store } = await build(
      richState(),
      {},
      {
        fillMode: "manual",
        controlEnabled: true,
      },
    );
    for (let i = 0; i < MAX_ACTIVE_ORDERS; i++) await place(fastify);

    const filled = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: { amount: 0.0005 },
    });
    expect(filled.statusCode).toBe(200);
    const target = store.state().orders.find((o) => o.id === "1");
    expect(target?.status).toBe("PARTIALLY_FILLED");
    expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS);

    expect(codeOf(await place(fastify))).toBe(60011);

    // 残量まで約定させて終端（`FULLY_FILLED`）にすると枠が空く。
    const rest = await fastify.inject({
      method: "POST",
      url: "/_control/orders/1/fill",
      payload: {},
    });
    expect(rest.statusCode).toBe(200);
    expect(store.state().orders.find((o) => o.id === "1")?.status).toBe("FULLY_FILLED");
    expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS - 1);
    expect((await place(fastify)).json()).toMatchObject({ success: 1 });
  });

  /**
   * **`INACTIVE` は数に入らない**（`STATUS_KIND` の `"pending"`）。本モックに `INACTIVE` へ
   * 到達する経路は無いので、状態を直接組んで固定する。ここを `"active"` 側に読み替えた
   * 実装はこのテストで落ちる。
   */
  it("INACTIVE の注文は数に入らない", async () => {
    const orders = Array.from({ length: MAX_ACTIVE_ORDERS }, (_, i) =>
      buildOrder({ id: String(i + 1), status: "INACTIVE" }),
    );
    const { fastify, store } = await build(
      buildState({ balances: { jpy: 10_000_000 }, orders }),
      {},
      { fillMode: "manual" },
    );
    expect(activeOrders(store.state())).toHaveLength(0);
    expect((await place(fastify)).json()).toMatchObject({ success: 1 });
  });

  /**
   * **単位は口座全体で、ペアで分けない**（推測。`docs/fidelity.md` の
   * 「同時未約定注文の上限」節）。公式の文言が "Simultaneous orders" でペアに言及しないうえ、
   * 口座全体の方が制限が強く fail-closed 側に倒れる。
   *
   * **`btc_jpy` の指値だけを使う範囲ではこの区別は付かない**——付かないからこそ、
   * どちらを選んだかをテストで固定しておく。
   */
  it("別のペアの未約定注文も同じ 1 本として数える", async () => {
    const { fastify, store } = await build(
      buildState({ balances: { jpy: 10_000_000, btc: 100 } }),
      {},
      { fillMode: "manual" },
    );
    for (let i = 0; i < MAX_ACTIVE_ORDERS; i++) {
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/user/spot/order",
        payload: { pair: "xrp_jpy", amount: "1", price: "1", side: "buy", type: "limit" },
      });
      expect((res.json() as { success: number }).success).toBe(1);
    }
    expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS);
    // `btc_jpy` は 1 本も無いが、口座全体で 30 本あるので断る。
    expect(codeOf(await place(fastify))).toBe(60011);
  });

  /**
   * **成行の新規発注も検査を通る。** その場で全量約定して active には残らないが、
   * 受ける時点では 1 本の新規注文である。実 API が成行を数から除くかは分からない
   * （`docs/fidelity.md` の「同時未約定注文の上限」節）。
   */
  it("上限に達していると成行も 60011 で断る", async () => {
    const orders = Array.from({ length: MAX_ACTIVE_ORDERS }, (_, i) =>
      buildOrder({ id: String(i + 1), price: 5_000_000, startAmount: 0.001 }),
    );
    const { fastify, store } = await build(
      buildState({ balances: { jpy: 10_000_000 }, orders }),
      {
        btc_jpy: [
          candle(
            Date.parse("2026-01-01T00:01:00.000Z"),
            5_000_000,
            5_000_000,
            5_000_000,
            5_000_000,
          ),
        ],
      },
      { fillMode: "manual" },
    );
    const before = structuredClone(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", side: "buy", type: "market" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(60011);
    expect(store.state()).toEqual(before);
    expect(store.state().trades).toHaveLength(0);
  });

  /**
   * **断ったとき market モードの約定も進まない。** 判定を `store.tick()` より前に置いた
   * 理由そのものを固定する。
   *
   * 上の「状態を一切変えない」テストは `fillMode: "manual"` なので、**判定を `tick()` の
   * 後ろへ動かしても通ってしまう**（manual の `tick()` は何もしない）。ここは market モードで
   * **指値に当たる足を渡す**ので、判定が `tick()` の後ろにあれば 30 本が約定して状態が動く。
   *
   * `cancel_orders` の件数上限（`40015`）のテストも足を渡していないので、この性質を
   * 押さえているのはここだけである。
   */
  it("断るとき market モードの約定も進めない（判定が tick より前）", async () => {
    const t0 = Date.now() - 120_000;
    const orders = Array.from({ length: MAX_ACTIVE_ORDERS }, (_, i) =>
      buildOrder({
        id: String(i + 1),
        price: 5_000_000,
        startAmount: 0.001,
        orderedAt: new Date(t0).toISOString(),
        updatedAt: new Date(t0).toISOString(),
      }),
    );
    const { fastify, store } = await build(
      buildState({
        balances: { jpy: 10_000_000 },
        lastTickAt: new Date(t0).toISOString(),
        orders,
      }),
      // 安値が指値を下回るので、tick が走れば 30 本とも買いに当たる。
      { btc_jpy: [candle(t0 + 60_000, 5_000_000, 5_000_000, 4_900_000, 4_950_000)] },
      // fillMode は既定の "market"（渡さない）。
    );
    const before = structuredClone(store.state());
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "btc_jpy", amount: "0.001", price: "5000000", side: "buy", type: "limit" },
    });
    const body = res.json() as { success: number; data: { code: number } };
    expect(body.success).toBe(0);
    expect(body.data.code).toBe(60011);
    // 1 本も約定していない（`tick()` へ到達していない）。
    expect(store.state()).toEqual(before);
    expect(store.state().trades).toHaveLength(0);
    expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS);
  });

  /**
   * **並行要求でも上限を超えない**。
   *
   * 上限の判定は 1 段目を `store.tick()` より前に置いている。**その `await` をまたいで
   * 並行要求が割り込むと、2 本とも 1 段目を通ってしまう。** 実測すると、29 本の状態へ
   * 4 本同時に投げて **33 本**になった（`fillMode: "market"` で足取得を遅らせた隔離コピー）。
   * だから `placeOrder()` の直前に 2 段目を置いた。`SessionStore.commit()` は `replace()` を
   * **同期に**実行してから `persist()` を待つので、数え直しから `commit()` の呼び出しまでに
   * `await` を挟まない限り他の要求は割り込めない。
   *
   * **窓を広げるために足取得を遅らせる。** 既定の速い store では 4 本投げても割り込みが
   * 起きず、2 段目を外しても通ってしまう（実測した）。`fetchCandles` を 20ms 待たせると
   * `tick()` の `await` が実際に待つので、2 段目を外せばこのテストが落ちる。
   */
  it("並行要求でも上限を超えない（tick の await をまたいでも）", async () => {
    const orders = Array.from({ length: MAX_ACTIVE_ORDERS - 1 }, (_, i) =>
      buildOrder({ id: String(i + 1), price: 5_000_000, startAmount: 0.001 }),
    );
    const store = new SessionStore(buildState({ balances: { jpy: 10_000_000 }, orders }), {
      path: null,
      fillMode: "market",
      fetchCandles: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { success: true, data: [] };
      },
    });
    const fastify = await buildServer({ store, logger: false, controlEnabled: false });
    try {
      const responses = await Promise.all(
        Array.from({ length: 4 }, () =>
          fastify.inject({
            method: "POST",
            url: "/v1/user/spot/order",
            payload: {
              pair: "btc_jpy",
              amount: "0.001",
              price: "5000000",
              side: "buy",
              type: "limit",
            },
          }),
        ),
      );
      const bodies = responses.map((r) => r.json() as { success: number; data: { code?: number } });
      // 空いている枠は 1 つなので、通るのは 1 本だけ。残りは 60011。
      expect(bodies.filter((b) => b.success === 1)).toHaveLength(1);
      for (const b of bodies.filter((x) => x.success === 0)) {
        expect(b.data.code).toBe(60011);
      }
      expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS);
    } finally {
      await fastify.close();
    }
  });

  /**
   * **上限は発注だけの検査で、状態の妥当性検査ではない。** この規則より前に書かれた状態
   * ファイルには 31 本以上の未約定注文が残り得る。読み込みも照会も取消も通す
   * （`docs/fidelity.md` の「同時未約定注文の上限」節。停止ペアの注文を消せるようにして
   * あるのと同じ理由で、取り除く手段を塞がない）。
   */
  it("31 本の未約定注文を持つ state を読み込め、取消もできる", async () => {
    const orders = Array.from({ length: MAX_ACTIVE_ORDERS + 1 }, (_, i) =>
      buildOrder({ id: String(i + 1), price: 5_000_000, startAmount: 0.001 }),
    );
    const { fastify, store } = await build(
      buildState({ balances: { jpy: 10_000_000 }, orders }),
      {},
      { fillMode: "manual" },
    );
    expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS + 1);
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/cancel_order",
      payload: { pair: "btc_jpy", order_id: 31 },
    });
    expect((res.json() as { success: number }).success).toBe(1);
    expect(activeOrders(store.state())).toHaveLength(MAX_ACTIVE_ORDERS);
  });
});

/**
 * 数量の格子（4 桁）に載った大きな数量を、桁溢れとして断らない（`docs/fidelity.md` の
 * 「数量・価格の精度」節）。
 *
 * スケール後が `2^26` を超える数量（4 桁なら `6710.8864` 以上）では、倍精度の 1 ulp が
 * 桁の判定の絶対値の幅 `1e-8` を上回る。`9988.8399 × 1e4` は `99888399.00000001` になり、
 * 改訂前はこれを `40001` で断っていた。xrp_jpy も同じ 4 桁を仮置きするので、1 万 XRP ほどの
 * 普通の数量で起きた。5 桁目を持つ数量は、同じ大きさでも従来どおり `40001`。
 */
describe("大きな数量の桁の判定", () => {
  const build = setupBuildTestServer();

  it.each([
    ["9988.8399", 1],
    ["12345.6789", 1],
    ["9988.83995", 0],
  ])("xrp_jpy の売り %s → success %s", async (amount, success) => {
    const { fastify } = await build(buildState({ balances: { jpy: 0, xrp: 20_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { pair: "xrp_jpy", side: "sell", type: "limit", amount, price: "100" },
    });
    const body = res.json() as { success: number; data: Record<string, unknown> };
    expect(body.success, JSON.stringify(body)).toBe(success);
    if (success === 1) expect(body.data.start_amount).toBe(amount);
    else expect(body.data.code).toBe(40001);
  });
});

/**
 * 信用取引（position_side）、Post Only（post_only: true）、逆指値（trigger_price）は実装していない。
 * 黙って落とすと、信用の注文が現物として通る。コードの選び方は docs/fidelity.md の「発注で受け付けない項目」節。
 */
describe("実装していない項目の指定はエラーにする", () => {
  const build = setupBuildTestServer();

  /** 1 件送ってコードを返す。通ったら "success:1" を返す。エラーのときは注文が増えていないことも見る。 */
  const post = async (payload: Record<string, unknown>) => {
    const { fastify, store } = await build(buildState({ balances: { jpy: 10_000_000, btc: 1 } }), {
      btc_jpy: [candle(Date.now() - 60_000, 5_000_000, 5_000_000, 5_000_000, 5_000_000)],
    });
    const res = await fastify.inject({ method: "POST", url: "/v1/user/spot/order", payload });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: number; data: { code?: number; post_only?: boolean } };
    if (body.success === 0) {
      expect(Object.keys(body.data)).toEqual(["code"]);
      expect(store.state().orders).toEqual([]);
    }
    return body.success === 1 ? "success:1" : body.data.code;
  };

  const limit = { pair: "btc_jpy", amount: "0.001", price: "5000000", side: "buy", type: "limit" };
  const market = { pair: "btc_jpy", amount: "0.001", side: "buy", type: "market" };

  it.each([["long"], ["short"], ["bogus"], [" "], [false], [0], [{}]])(
    "position_side: %j は 40164",
    async (v) => {
      expect(await post({ ...limit, position_side: v })).toBe(40164);
      expect(await post({ ...market, position_side: v })).toBe(40164);
    },
  );

  it.each([["4900000"], [4_900_000], ["abc"], [" "], [false], [0]])(
    "trigger_price: %j は、指値でも成行でも 40112",
    async (v) => {
      expect(await post({ ...limit, trigger_price: v })).toBe(40112);
      expect(await post({ ...market, trigger_price: v })).toBe(40112);
    },
  );

  it("post_only: true は、指値なら 40113、成行なら 40114", async () => {
    expect(await post({ ...limit, post_only: true })).toBe(40113);
    expect(await post({ ...market, post_only: true })).toBe(40114);
  });

  it("post_only: false は通し、応答の post_only も false", async () => {
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/user/spot/order",
      payload: { ...limit, post_only: false },
    });
    const body = res.json() as { success: number; data: { post_only?: boolean } };
    expect(body.success).toBe(1);
    expect(body.data.post_only).toBe(false);
    // 成行の false も通す。API ドキュメントが制限しているのは true だけ。
    expect(await post({ ...market, post_only: false })).toBe("success:1");
  });

  // 文字列の "false" を真偽値として読まない。成行でも 40114 ではなく、値の不正の 40113。
  it.each([["true"], ["false"], [1], [0], [" "], [[]], [{}]])(
    "真偽値でない post_only: %j は 40113",
    async (v) => {
      expect(await post({ ...limit, post_only: v })).toBe(40113);
      expect(await post({ ...market, post_only: v })).toBe(40113);
    },
  );

  // isMissing() と同じ線引き。成行に付けた price: null / "" と扱いをそろえる。
  it.each([[null], [""]])("%j は 3 項目とも未指定として通す", async (v) => {
    expect(await post({ ...limit, position_side: v, post_only: v, trigger_price: v })).toBe(
      "success:1",
    );
    expect(await post({ ...market, position_side: v, post_only: v, trigger_price: v })).toBe(
      "success:1",
    );
  });

  it("3 項目が同時にあるときは position_side → post_only → trigger_price の順", async () => {
    const all = { position_side: "long", post_only: true, trigger_price: "1" };
    expect(await post({ ...limit, ...all })).toBe(40164);
    expect(await post({ ...limit, ...all, position_side: undefined })).toBe(40113);
    expect(await post({ ...limit, ...all, position_side: undefined, post_only: false })).toBe(
      40112,
    );
  });

  it("欠落と、既存の 5 項目の不正値のコードが先に返る", async () => {
    const all = { position_side: "long", post_only: true, trigger_price: "1" };
    expect(await post({ ...limit, ...all, amount: undefined })).toBe(30001);
    expect(await post({ ...limit, ...all, price: undefined })).toBe(30012);
    expect(await post({ ...limit, ...all, side: "x" })).toBe(40021);
    expect(await post({ ...limit, ...all, price: "x" })).toBe(40020);
    // 逆指値の type は今までどおり 40024。trigger_price の 40112 にはならない。
    expect(await post({ ...limit, type: "stop", trigger_price: "4900000" })).toBe(40024);
    expect(await post({ ...limit, type: "stop_limit", post_only: true })).toBe(40024);
  });

  it("存在しないペア、発注停止のペア、桁あふれ、残高不足より先に返る", async () => {
    const extra = { position_side: "long" };
    expect(await post({ ...limit, ...extra, pair: "xxx_yyy" })).toBe(40164);
    expect(await post({ ...limit, ...extra, pair: "xrp_btc" })).toBe(40164);
    expect(await post({ ...limit, ...extra, amount: "0.00001" })).toBe(40164);
    expect(await post({ ...limit, ...extra, amount: "1000" })).toBe(40164);
    // 対照: 項目を外すと、それぞれのコードが返る。
    expect(await post({ ...limit, pair: "xxx_yyy" })).toBe(40017);
    expect(await post({ ...limit, pair: "xrp_btc" })).toBe(70017);
    expect(await post({ ...limit, amount: "0.00001" })).toBe(40001);
    expect(await post({ ...limit, amount: "1000" })).toBe(60001);
  });

  // 足を渡さないので、価格を取りに行けば 70001 になる。70001 は呼び出し側で結果不明として扱われる。
  it("成行でも、価格を取りに行く前に返す", async () => {
    const { fastify } = await build(buildState({ balances: { jpy: 10_000_000 } }));
    const send = async (payload: Record<string, unknown>) => {
      const res = await fastify.inject({ method: "POST", url: "/v1/user/spot/order", payload });
      return (res.json() as { data: { code?: number } }).data.code;
    };
    expect(await send({ ...market, trigger_price: "1" })).toBe(40112);
    expect(await send(market)).toBe(70001);
  });

  // 指値に当たる足を渡すので、検査が tick() より後ろにあれば、既存の注文が約定して状態が変わる。
  it("エラーにするとき、market モードの約定も進めない", async () => {
    const t0 = Date.now() - 120_000;
    const { fastify, store } = await build(
      buildState({
        balances: { jpy: 10_000_000 },
        lastTickAt: new Date(t0).toISOString(),
        orders: [
          buildOrder({
            id: "1",
            price: 5_000_000,
            startAmount: 0.001,
            orderedAt: new Date(t0).toISOString(),
            updatedAt: new Date(t0).toISOString(),
          }),
        ],
      }),
      { btc_jpy: [candle(t0 + 60_000, 5_000_000, 5_000_000, 4_900_000, 4_950_000)] },
    );
    const before = structuredClone(store.state());
    for (const extra of [{ position_side: "long" }, { post_only: true }, { trigger_price: "1" }]) {
      const res = await fastify.inject({
        method: "POST",
        url: "/v1/user/spot/order",
        payload: { ...limit, ...extra },
      });
      expect((res.json() as { success: number }).success).toBe(0);
    }
    expect(store.state()).toEqual(before);
    // 対照: 項目の無い発注は tick() まで進み、既存の注文が約定する。
    await fastify.inject({ method: "POST", url: "/v1/user/spot/order", payload: limit });
    expect(store.state().trades).toHaveLength(1);
  });

  // 知らないキーは対象にしない。見るのは API ドキュメントのパラメータ表にある 3 つの名前だけ。
  it("綴りの違うキーは今までどおり無視する", async () => {
    expect(
      await post({ ...limit, postOnly: true, triggerPrice: "1", positionSide: "long", foo: 1 }),
    ).toBe("success:1");
  });
});
