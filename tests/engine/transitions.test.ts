import { describe, expect, it } from "vitest";
import { invariantViolations } from "../../src/engine/invariants.ts";
import { remainingOf } from "../../src/engine/state.ts";
import {
  cancelOrder,
  fillOrder,
  MAX_QUANTITY,
  placeOrder,
  rejectOrder,
  TransitionError,
} from "../../src/engine/transitions.ts";
import { buildOrder, buildState } from "./helpers.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-01T00:01:00.000Z";

describe("placeOrder", () => {
  it("places a limit order as UNFILLED without a trade", () => {
    const r = placeOrder(
      buildState(),
      { pair: "btc_jpy", side: "buy", type: "limit", amount: 0.001, price: 5_000_000 },
      NOW,
      undefined,
      0,
    );
    expect(r.success).toBe(true);
    if (!r.success) throw new Error("unreachable");
    expect(r.data.order.id).toBe("1");
    expect(r.data.order.status).toBe("UNFILLED");
    expect(r.data.trade).toBeUndefined();
    expect(r.data.state.nextOrderSeq).toBe(2);
    expect(r.data.state.orders).toHaveLength(1);
    expect(invariantViolations(r.data.state, 0)).toEqual([]);
  });

  it("fills a market order immediately", () => {
    const r = placeOrder(
      buildState({ balances: { jpy: 10_000_000 } }),
      { pair: "btc_jpy", side: "buy", type: "market", amount: 0.001 },
      NOW,
      5_000_000,
      0,
    );
    expect(r.success).toBe(true);
    if (!r.success) throw new Error("unreachable");
    expect(r.data.order.status).toBe("FULLY_FILLED");
    expect(r.data.trade?.price).toBe(5_000_000);
    expect(r.data.trade?.tradeId).toBe("1");
    expect(r.data.state.trades).toHaveLength(1);
    expect(r.data.state.balances.btc).toBeCloseTo(0.001, 10);
    expect(invariantViolations(r.data.state, 0)).toEqual([]);
  });

  it("rejects market without a price", () => {
    const r = placeOrder(
      buildState(),
      { pair: "btc_jpy", side: "buy", type: "market", amount: 0.001 },
      NOW,
    );
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toBe(TransitionError.MARKET_PRICE_REQUIRED);
  });

  it("rejects a pair whose base and quote are the same", () => {
    const r = placeOrder(
      buildState(),
      { pair: "jpy_jpy", side: "buy", type: "limit", amount: 1, price: 0.5 },
      NOW,
      undefined,
      0,
    );
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toBe(TransitionError.INVALID_PAIR);
  });

  /**
   * 残高が**ちょうど**足りるときに通るか。
   *
   * 下の「rejects insufficient funds」は残高 100 に対し 5,000 を要求する形で境界から遠い。
   * `availableOf(...) < need` を `<=` に変えても 1 件も落ちない（実測）——つまり
   * **ちょうど買える残高で断られる**退行が素通りする。利用側が発注可能量を算出して
   * 枠を使い切る設計にしていると、そこで踏む。
   *
   * `feeRate` に 0 を渡し、`price × amount` が倍精度で厳密に一致する値を選んでいる
   * （`5,000,000 × 0.0625 = 312,500`。0.0625 は 2 進で厳密で、桁 4 にも収まる）。
   * これで境界が 1 ulp ずれない。手数料を含めた側の境界は
   * `tests/scenarios/basic.test.ts` が見ている。
   */
  it("買いは代金ちょうどの残高で通り、1 円足りなければ断る", () => {
    const placeWithJpy = (jpy: number) =>
      placeOrder(
        buildState({ balances: { jpy } }),
        { pair: "btc_jpy", side: "buy", type: "limit", amount: 0.0625, price: 5_000_000 },
        NOW,
        undefined,
        0,
      );

    expect(placeWithJpy(312_500).success).toBe(true);

    const short = placeWithJpy(312_499);
    expect(short.success).toBe(false);
    if (!short.success) expect(short.error).toBe(TransitionError.INSUFFICIENT_FUNDS);
  });

  it("売りは数量ちょうどの base 残高で通り、足りなければ断る", () => {
    // 売りがロックするのは base の数量そのもの（`need = input.amount`）。
    const placeWithBtc = (btc: number) =>
      placeOrder(
        buildState({ balances: { jpy: 0, btc } }),
        { pair: "btc_jpy", side: "sell", type: "limit", amount: 0.0625, price: 5_000_000 },
        NOW,
        undefined,
        0,
      );

    expect(placeWithBtc(0.0625).success).toBe(true);

    const short = placeWithBtc(0.0624);
    expect(short.success).toBe(false);
    if (!short.success) expect(short.error).toBe(TransitionError.INSUFFICIENT_FUNDS);
  });

  it("rejects insufficient funds", () => {
    const r = placeOrder(
      buildState({ balances: { jpy: 100 } }),
      { pair: "btc_jpy", side: "buy", type: "limit", amount: 0.001, price: 5_000_000 },
      NOW,
    );
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toBe(TransitionError.INSUFFICIENT_FUNDS);
  });

  /**
   * 非正の数量・価格を engine でも断る。
   *
   * **互換ルートからは届かない組み合わせがある。** `amount` は
   * `src/schemas/requests.ts` の `refine((n) => n > 0)` が先に落とすので、ここは
   * engine を直接呼ぶ経路（`/_control/` や将来の呼び出し元）に対する防御であり、
   * ルート側のテストでは覆えない。実際 `input.amount <= 0` を `< 0` に変えても
   * 458 件が 1 件も落ちなかった（実測）。
   *
   * 数量 0 を通すと `startAmount === 0` の注文ができ、**遷移関数を通る限り不変量は
   * 破れない**という前提（`preconditionViolations()` の `startAmount > 0`）が崩れて、
   * 書き出した state を読み戻せなくなる。
   */
  it.each([
    ["数量 0", { amount: 0 }, TransitionError.INVALID_AMOUNT],
    ["数量が負", { amount: -0.001 }, TransitionError.INVALID_AMOUNT],
    ["指値 0", { price: 0 }, TransitionError.LIMIT_PRICE_REQUIRED],
    ["指値が負", { price: -1 }, TransitionError.LIMIT_PRICE_REQUIRED],
  ])("placeOrder は %s を断り、状態を変えない", (_label, override, expected) => {
    const state = buildState({ balances: { jpy: 10_000_000 } });
    const before = JSON.stringify(state);
    const r = placeOrder(
      state,
      { pair: "btc_jpy", side: "buy", type: "limit", amount: 0.001, price: 5_000_000, ...override },
      NOW,
    );
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toBe(expected);
    expect(JSON.stringify(state)).toBe(before);
  });

  it("成行の基準価格が 0 なら MARKET_PRICE_REQUIRED で断る", () => {
    // 成行は `marketPrice` が基準になる。欠落（上の「rejects market without a price」）と
    // 同じコードに寄せてある——どちらも「使える価格が無い」なので分けていない。
    const r = placeOrder(
      buildState({ balances: { jpy: 10_000_000 } }),
      { pair: "btc_jpy", side: "buy", type: "market", amount: 0.001 },
      NOW,
      0,
    );
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toBe(TransitionError.MARKET_PRICE_REQUIRED);
  });
});

describe("fillOrder", () => {
  it("partial fill moves status to PARTIALLY_FILLED and keeps average", () => {
    const order = buildOrder({ startAmount: 1, price: 100 });
    const state = buildState({ balances: { jpy: 10_000 }, orders: [order] });
    const r = fillOrder(state, order.id, 100, 0.4, LATER, 0);
    expect(r.success).toBe(true);
    if (!r.success) throw new Error("unreachable");
    expect(r.data.order.status).toBe("PARTIALLY_FILLED");
    expect(r.data.order.executedAmount).toBeCloseTo(0.4, 10);
    expect(remainingOf(r.data.order)).toBeCloseTo(0.6, 10);
    expect(r.data.order.executedNotional / r.data.order.executedAmount).toBe(100);
    expect(invariantViolations(r.data.state, 0)).toEqual([]);
  });

  // 買いの約定は base 残高を増やす。base が `constructor` だと、state.balances に
  // そのキーが無いとき素の `balances[base] ?? 0` は Object.prototype の継承値を返し、
  // 残高が "function Object() { [native code] }1" という文字列になっていた。
  // 拒否の経路（60001）だけでなく、約定が通る経路も固定しておく。
  it("credits a numeric balance when the base asset shadows Object.prototype", () => {
    const order = buildOrder({ pair: "constructor_jpy", side: "buy", price: 100, startAmount: 1 });
    const state = buildState({ balances: { jpy: 10_000 }, orders: [order] });
    const r = fillOrder(state, order.id, 100, 1, LATER, 0);
    expect(r.success).toBe(true);
    if (!r.success) throw new Error("unreachable");
    expect(r.data.order.status).toBe("FULLY_FILLED");
    // 継承値を掴むと文字列連結になるので、型と値の両方を見る。
    expect(typeof r.data.state.balances.constructor).toBe("number");
    expect(r.data.state.balances.constructor).toBeCloseTo(1, 10);
    expect(r.data.state.balances.jpy).toBeCloseTo(10_000 - 100, 10);
    expect(invariantViolations(r.data.state, 0)).toEqual([]);
  });

  it("completing remaining amount yields FULLY_FILLED", () => {
    const order = buildOrder({
      startAmount: 1,
      price: 100,
      executedAmount: 0.4,
      executedNotional: 40,
      status: "PARTIALLY_FILLED",
    });
    const state = buildState({
      balances: { jpy: 10_000, btc: 0.4 },
      orders: [order],
      nextTradeSeq: 2,
      trades: [
        {
          tradeId: "1",
          orderId: order.id,
          pair: "btc_jpy",
          side: "buy",
          type: "limit",
          amount: 0.4,
          price: 100,
          feeQuote: 0,
          makerTaker: "maker",
          executedAt: NOW,
        },
      ],
    });
    const r = fillOrder(state, order.id, 100, 0.6, LATER, 0);
    expect(r.success).toBe(true);
    if (!r.success) throw new Error("unreachable");
    expect(r.data.order.status).toBe("FULLY_FILLED");
    expect(r.data.trade?.tradeId).toBe("2");
    expect(invariantViolations(r.data.state, 0)).toEqual([]);
  });

  /**
   * 非正の約定価格を `fillOrder` 自身が断る。
   *
   * `/_control/orders/:id/fill` も同じ検査を持つが、**失敗を同一の応答へ写している**
   * ため（どちらの経路でも `{ error: "INVALID_PRICE" }`）、wire からはこの層を
   * 区別できない。実際 `src/routes/control.ts` の `price <= 0` を外しても応答は
   * 変わらない（実測）。engine 側を独立に押さえるにはここで見るしかない。
   *
   * 買いの指値に対して価格 0 は「不利な価格」ではない（下の worse 判定では落ちない）
   * ので、非正の検査だけを通る形になっている。
   */
  it.each([
    ["価格 0", 0],
    ["価格が負", -1],
  ])("fillOrder は %s を断り、状態を変えない", (_label, price) => {
    const state = buildState({
      balances: { jpy: 10_000_000 },
      orders: [buildOrder({ id: "1", side: "buy", price: 5_000_000, startAmount: 0.001 })],
    });
    const before = JSON.stringify(state);

    const r = fillOrder(state, "1", price, 0.001, LATER);

    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toBe(TransitionError.INVALID_PRICE);
    expect(JSON.stringify(state)).toBe(before);
  });

  it("rejects a worse-than-limit fill price", () => {
    const buy = buildOrder({ side: "buy", price: 100, startAmount: 1 });
    const buyR = fillOrder(buildState({ orders: [buy] }), buy.id, 101, 1, LATER, 0);
    expect(buyR.success).toBe(false);

    const sell = buildOrder({ id: "2", side: "sell", price: 100, startAmount: 1 });
    const sellR = fillOrder(buildState({ orders: [sell] }), sell.id, 99, 1, LATER, 0);
    expect(sellR.success).toBe(false);
  });

  it("treats a one-ulp overshoot of remaining as a full fill", () => {
    const order = buildOrder({
      startAmount: 0.3,
      price: 100,
      executedAmount: 0,
      executedNotional: 0,
    });
    let state = buildState({ balances: { jpy: 10_000 }, orders: [order] });
    const first = fillOrder(state, order.id, 100, 0.1, NOW, 0);
    expect(first.success).toBe(true);
    if (!first.success) throw new Error("unreachable");
    state = first.data.state;
    const second = fillOrder(state, order.id, 100, 0.1, NOW, 0);
    expect(second.success).toBe(true);
    if (!second.success) throw new Error("unreachable");
    state = second.data.state;
    const rem = remainingOf(state.orders[0]!);
    const r = fillOrder(state, order.id, 100, rem + 1e-16, LATER, 0);
    expect(r.success).toBe(true);
    if (!r.success) throw new Error("unreachable");
    expect(r.data.order.status).toBe("FULLY_FILLED");
    expect(r.data.order.executedAmount).toBeCloseTo(0.3, 12);
    expect(invariantViolations(r.data.state, 0)).toEqual([]);
  });

  it("rejects amount above remaining and does not mutate", () => {
    const order = buildOrder({ startAmount: 1, price: 100 });
    const state = buildState({ orders: [order] });
    const r = fillOrder(state, order.id, 100, 1.1, LATER, 0);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toBe(TransitionError.INVALID_AMOUNT);
    expect(state.orders[0]?.status).toBe("UNFILLED");
    expect(state.trades).toHaveLength(0);
  });

  /**
   * 注文の約定済み数量へ反映できない部分約定。発注数量 `1e15` の付近では倍精度の 1 ulp が
   * `0.125` なので、それより小さい数量を `executedAmount` に足しても値が変わらないか、
   * 隣の値へ飛ぶ。受け付けると、残量が減らないまま残高だけが動く。
   */
  describe("約定済み数量へ反映できない部分約定", () => {
    /** `999999999999999.875`。`1e15` の 1 つ手前の倍精度の値（リテラルで書くと lint が桁落ちとみなす）。 */
    const ALMOST_ALL = MAX_QUANTITY - 0.125;

    /** 残高 `1e15` の btc を全部売る指値に `999999999999999.875` を約定させた状態。残量は `0.125`。 */
    function nearlyFilled() {
      const seed = buildState({ balances: { jpy: 0, btc: MAX_QUANTITY } });
      const placed = placeOrder(
        seed,
        { pair: "btc_jpy", side: "sell", type: "limit", amount: MAX_QUANTITY, price: 1 },
        NOW,
        undefined,
        0,
      );
      if (!placed.success) throw new Error(placed.error);
      const filled = fillOrder(placed.data.state, "1", 1, ALMOST_ALL, LATER, 0);
      if (!filled.success) throw new Error(filled.error);
      expect(remainingOf(filled.data.order)).toBe(0.125);
      expect(filled.data.state.balances.btc).toBe(0.125);
      return filled.data.state;
    }

    it("約定済み数量が変わらない数量は INVALID_AMOUNT で、状態を変えない", () => {
      const state = nearlyFilled();
      const snapshot = structuredClone(state);
      // 改訂前は成功して、残量 0.125 のまま btc の残高だけが 0.1249 になっていた。
      expect(fillOrder(state, "1", 1, 0.0001, LATER, 0)).toEqual({
        success: false,
        error: TransitionError.INVALID_AMOUNT,
      });
      expect(state).toEqual(snapshot);
    });

    it("約定済み数量が発注数量へ丸まる数量は INVALID_AMOUNT で、状態を変えない", () => {
      const state = nearlyFilled();
      const snapshot = structuredClone(state);
      // 999999999999999.875 + 0.07 は 1e15 へ丸まる。受け付けると、残量 0 の注文が
      // PARTIALLY_FILLED のまま残る（不変量 3）。
      expect(ALMOST_ALL + 0.07).toBe(MAX_QUANTITY);
      expect(fillOrder(state, "1", 1, 0.07, LATER, 0)).toEqual({
        success: false,
        error: TransitionError.INVALID_AMOUNT,
      });
      expect(state).toEqual(snapshot);
    });

    it("残量すべての約定は通り、残高は 0 になる", () => {
      const state = nearlyFilled();
      const r = fillOrder(state, "1", 1, 0.125, LATER, 0);
      if (!r.success) throw new Error(r.error);
      expect(r.data.order.status).toBe("FULLY_FILLED");
      expect(r.data.state.balances.btc).toBe(0);
      expect(invariantViolations(r.data.state, 0)).toEqual([]);
    });
  });

  it("rejects fill on a terminal order", () => {
    const order = buildOrder({
      status: "FULLY_FILLED",
      startAmount: 1,
      executedAmount: 1,
      executedNotional: 100,
    });
    const snapshot = structuredClone(order);
    const r = fillOrder(buildState({ orders: [order] }), order.id, 100, 1, LATER, 0);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toBe(TransitionError.ORDER_NOT_ACTIVE);
    expect(order).toEqual(snapshot);
  });
});

describe("cancelOrder / rejectOrder", () => {
  it("cancels UNFILLED → CANCELED_UNFILLED", () => {
    const order = buildOrder();
    const r = cancelOrder(buildState({ orders: [order] }), order.id, LATER);
    expect(r.success).toBe(true);
    if (!r.success) throw new Error("unreachable");
    expect(r.data.order.status).toBe("CANCELED_UNFILLED");
    expect(r.data.order.canceledAt).toBe(LATER);
    expect(invariantViolations(r.data.state)).toEqual([]);
  });

  it("cancels PARTIALLY_FILLED → CANCELED_PARTIALLY_FILLED and keeps executed", () => {
    const order = buildOrder({
      status: "PARTIALLY_FILLED",
      startAmount: 1,
      executedAmount: 0.3,
      executedNotional: 30,
    });
    const state = buildState({
      orders: [order],
      trades: [
        {
          tradeId: "1",
          orderId: order.id,
          pair: "btc_jpy",
          side: "buy",
          type: "limit",
          amount: 0.3,
          price: 100,
          feeQuote: 0,
          makerTaker: "maker",
          executedAt: NOW,
        },
      ],
    });
    const r = cancelOrder(state, order.id, LATER);
    expect(r.success).toBe(true);
    if (!r.success) throw new Error("unreachable");
    expect(r.data.order.status).toBe("CANCELED_PARTIALLY_FILLED");
    expect(r.data.order.executedAmount).toBe(0.3);
    expect(invariantViolations(r.data.state)).toEqual([]);
  });

  it("refuses to transition a terminal order", () => {
    const order = buildOrder({
      status: "CANCELED_UNFILLED",
      canceledAt: NOW,
    });
    const snapshot = structuredClone(order);
    expect(cancelOrder(buildState({ orders: [order] }), order.id, LATER).success).toBe(false);
    expect(rejectOrder(buildState({ orders: [order] }), order.id, LATER).success).toBe(false);
    expect(order).toEqual(snapshot);
  });

  it("refuses rejectOrder on a partially filled order", () => {
    const order = buildOrder({
      status: "PARTIALLY_FILLED",
      startAmount: 1,
      executedAmount: 0.3,
      executedNotional: 30,
    });
    const snapshot = structuredClone(order);
    const r = rejectOrder(buildState({ orders: [order] }), order.id, LATER);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error).toBe(TransitionError.ORDER_NOT_ACTIVE);
    expect(order).toEqual(snapshot);
  });

  it("rejectOrder sets REJECTED", () => {
    const order = buildOrder();
    const r = rejectOrder(buildState({ orders: [order] }), order.id, LATER);
    expect(r.success).toBe(true);
    if (!r.success) throw new Error("unreachable");
    expect(r.data.order.status).toBe("REJECTED");
    expect(invariantViolations(r.data.state)).toEqual([]);
  });
});

/**
 * 採番は `String(seq)` を配って `seq + 1` へ進めるので、`seq` が安全整数を外れると
 * `+ 1` が飽和して同じ id を配り続ける。読み込み時の検査（`preconditionViolations()`）は
 * 読み込んだ時点の `seq` しか見られず、飽和は実行中に起きるので防げない。配る側で断る。
 */
describe("採番の飽和", () => {
  const MAX = Number.MAX_SAFE_INTEGER;

  function idsFrom(seq: number, count: number): string[] {
    let state = buildState({ balances: { jpy: 1e12, btc: 1e6 }, nextOrderSeq: seq });
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const r = placeOrder(
        state,
        { pair: "btc_jpy", side: "sell", type: "limit", amount: 0.001, price: 6_000_000 },
        NOW,
        undefined,
        0,
      );
      if (!r.success) {
        ids.push(`FAIL:${r.error}`);
        break;
      }
      state = r.data.state;
      ids.push(r.data.order.id);
    }
    return ids;
  }

  // 境界のどこから始めても、配る id は必ず直前より大きく、重複しない。
  // `MAX_SAFE_INTEGER` を配り切った次で断る。
  it("飽和した採番からは発注できず、同じ id を 2 回配らない", () => {
    expect(idsFrom(MAX, 4)).toEqual(["9007199254740991", "FAIL:ORDER_SEQ_EXHAUSTED"]);
    expect(idsFrom(MAX - 1, 4)).toEqual([
      "9007199254740990",
      "9007199254740991",
      "FAIL:ORDER_SEQ_EXHAUSTED",
    ]);
    // 読み込み時の検査が弾く値（安全整数の外）からは 1 件も配らない。
    expect(idsFrom(MAX + 1, 2)).toEqual(["FAIL:ORDER_SEQ_EXHAUSTED"]);
  });

  it("成行でも飽和した採番からは注文を作らない", () => {
    const state = buildState({ nextOrderSeq: MAX + 1 });
    const r = placeOrder(
      state,
      { pair: "btc_jpy", side: "buy", type: "market", amount: 0.001 },
      NOW,
      5_000_000,
      0,
    );
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toBe(TransitionError.ORDER_SEQ_EXHAUSTED);
  });

  it("trade の採番が飽和していれば約定させない（状態は変えない）", () => {
    const state = buildState({
      orders: [buildOrder({ side: "sell" })],
      balances: { jpy: 10_000_000, btc: 1 },
      nextTradeSeq: MAX + 1,
    });
    const snapshot = structuredClone(state);
    const r = fillOrder(state, "1", 5_000_000, 0.001, LATER, 0);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toBe(TransitionError.TRADE_SEQ_EXHAUSTED);
    expect(state).toEqual(snapshot);
  });
});

/**
 * 数量・価格・代金の上限（`MAX_QUANTITY`）。上限が無いと、有限の入力から `Infinity` や
 * `NaN` ができる（数量 `1e200` × 価格 `1e200`）。
 */
describe("数量・価格・代金の上限", () => {
  const rich = () => buildState({ balances: { jpy: MAX_QUANTITY, btc: MAX_QUANTITY } });
  const limit = (amount: number, price: number, side: "buy" | "sell" = "sell") =>
    placeOrder(rich(), { pair: "btc_jpy", side, type: "limit", amount, price }, NOW, undefined, 0);

  it("上限ちょうどの数量・価格・代金は受け付ける", () => {
    expect(limit(MAX_QUANTITY, 1).success).toBe(true);
    expect(limit(1, MAX_QUANTITY).success).toBe(true);
    expect(limit(1e7, 1e8).success).toBe(true);
  });

  it("数量が上限を超える注文は INVALID_AMOUNT", () => {
    expect(limit(MAX_QUANTITY * 2, 1)).toEqual({
      success: false,
      error: TransitionError.INVALID_AMOUNT,
    });
  });

  it("価格が上限を超える指値は LIMIT_PRICE_REQUIRED（発注のルートでは 40020）", () => {
    expect(limit(0.0001, MAX_QUANTITY * 2)).toEqual({
      success: false,
      error: TransitionError.LIMIT_PRICE_REQUIRED,
    });
  });

  it("数量も価格も上限以下で、代金だけが上限を超える注文は INVALID_AMOUNT", () => {
    expect(limit(1e8, 1e8)).toEqual({ success: false, error: TransitionError.INVALID_AMOUNT });
  });

  it("成行は、約定に使う価格が上限を超えると MARKET_PRICE_REQUIRED", () => {
    const r = placeOrder(
      rich(),
      { pair: "btc_jpy", side: "sell", type: "market", amount: 0.0001 },
      NOW,
      MAX_QUANTITY * 2,
      0,
    );
    expect(r).toEqual({ success: false, error: TransitionError.MARKET_PRICE_REQUIRED });
  });

  it("売りを注文価格より高く約定させて代金が上限を超えるときは INVALID_PRICE で、状態を変えない", () => {
    const order = buildOrder({ side: "sell", price: 1, startAmount: 1e8 });
    const state = buildState({ balances: { jpy: 0, btc: 1e8 }, orders: [order] });
    expect(fillOrder(state, order.id, MAX_QUANTITY * 2, 1e8, LATER, 0)).toEqual({
      success: false,
      error: TransitionError.INVALID_PRICE,
    });
    expect(fillOrder(state, order.id, 1e8, 1e8, LATER, 0)).toEqual({
      success: false,
      error: TransitionError.INVALID_PRICE,
    });
    // 代金が上限ちょうどなら約定する。
    const ok = fillOrder(state, order.id, 1e7, 1e8, LATER, 0);
    expect(ok.success).toBe(true);
    if (!ok.success) throw new Error("unreachable");
    expect(ok.data.state.balances.jpy).toBe(MAX_QUANTITY);
  });
});
