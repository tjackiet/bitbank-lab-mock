import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  add,
  decimalFromUnitsOf,
  mul,
  sub,
  toUnits,
  truncateToUnitsOf,
} from "../../src/engine/decimal.ts";
import { invariantViolations, preconditionViolations } from "../../src/engine/invariants.ts";
import {
  activeOrders,
  amountOf,
  computeLocked,
  DEFAULT_TAKER_FEE_RATE,
  isTerminal,
  type PaperState,
  remainingOf,
} from "../../src/engine/state.ts";
import { cancelOrder, fillOrder, placeOrder, rejectOrder } from "../../src/engine/transitions.ts";
import { buildOrder, buildState, buildTrade, dec } from "./helpers.ts";

const NOW = "2026-01-01T00:00:00.000Z";

/** 発注する数量。小さい側（`0.001` 付近）と大きい側（`8192` 以上）の両方を、数量 4 桁の格子で出す。 */
function randomAmount(seed: number, steps: number): string {
  const n = Math.abs(seed) % steps;
  const base = Math.abs(seed) % 3 === 0 ? 81_920_011 : 10;
  return decimalFromUnitsOf(BigInt(base + n), 4);
}

/** 残量の (1 + b mod 4) / 4 を数量の格子へ切り捨てる。0 になるなら残量すべて。 */
function partOf(rem: string, b: number): string {
  const units = (truncateToUnitsOf(rem, 4) * BigInt(1 + (Math.abs(b) % 4))) / 4n;
  return units > 0n ? decimalFromUnitsOf(units, 4) : rem;
}

function applyRandomOp(state: PaperState, kind: number, a: number, b: number): PaperState {
  const at = NOW;
  const feeRate = 0;
  const k = Math.abs(kind) % 5;
  if (k === 0 || k === 1) {
    const amount = randomAmount(a, k === 0 ? 50 : 20);
    const price = String(1000 + (b % 200));
    const side = k === 0 ? "buy" : "sell";
    const r = placeOrder(
      state,
      { pair: "btc_jpy", side, type: "limit", amount, price },
      at,
      undefined,
      feeRate,
    );
    return r.success ? r.data.state : state;
  }
  const open = activeOrders(state);
  if (open.length === 0) return state;
  const target = open[Math.abs(a) % open.length];
  if (!target) return state;
  if (k === 2) {
    // 半分は部分約定済みから選び、部分約定の後に残量を約定させる経路を通す。
    const partial = open.filter((o) => o.status === "PARTIALLY_FILLED");
    const pool = Math.abs(kind) % 10 === 7 && partial.length > 0 ? partial : open;
    const picked = pool[Math.abs(a) % pool.length];
    if (!picked) return state;
    const px = picked.price ?? "1000";
    const r = fillOrder(state, picked.id, px, partOf(remainingOf(picked), b), at, feeRate);
    return r.success ? r.data.state : state;
  }
  if (k === 3) {
    const r = cancelOrder(state, target.id, at);
    return r.success ? r.data.state : state;
  }
  const r = rejectOrder(state, target.id, at);
  return r.success ? r.data.state : state;
}

/** `8208.0011` の売り指値へ `16.0009` を約定させ、残量を全部約定させた状態。 */
function largeFilledState(): PaperState {
  let state = buildState({ balances: { jpy: 1_000_000, xrp: 100_000 } });
  const placed = placeOrder(
    state,
    { pair: "xrp_jpy", side: "sell", type: "limit", amount: "8208.0011", price: "50" },
    NOW,
    undefined,
    0,
  );
  if (!placed.success) throw new Error(placed.error);
  state = placed.data.state;
  const partial = fillOrder(state, "1", "50", "16.0009", NOW, 0);
  if (!partial.success) throw new Error(partial.error);
  state = partial.data.state;
  const rest = fillOrder(state, "1", "50", remainingOf(partial.data.order), NOW, 0);
  if (!rest.success) throw new Error(rest.error);
  return rest.data.state;
}

describe("invariants", () => {
  it("hold on a fresh state", () => {
    expect(invariantViolations(buildState({ balances: { jpy: 10_000_000, btc: 1 } }), 0)).toEqual(
      [],
    );
  });

  it("flags canceled statuses that do not match executed amount", () => {
    const unfilled = buildOrder({
      status: "CANCELED_UNFILLED",
      startAmount: 1,
      executedAmount: 0.1,
      executedNotional: 500_000,
    });
    const unfilledState = buildState({
      orders: [unfilled],
      trades: [buildTrade({ orderId: unfilled.id, amount: 0.1, price: 5_000_000, feeQuote: 0 })],
    });
    expect(invariantViolations(unfilledState).some((v) => v.includes("CANCELED_UNFILLED"))).toBe(
      true,
    );
    const partial = buildOrder({
      status: "CANCELED_PARTIALLY_FILLED",
      executedAmount: 0,
      executedNotional: 0,
    });
    expect(
      invariantViolations(buildState({ orders: [partial] })).some((v) =>
        v.includes("CANCELED_PARTIALLY_FILLED"),
      ),
    ).toBe(true);
  });

  it("flags trades without an order", () => {
    const state = buildState({ trades: [buildTrade({ orderId: "missing" })] });
    expect(invariantViolations(state).some((v) => v.includes("has no order"))).toBe(true);
  });

  // 不変量 6 は資産キーで残高とロックを引く。素の {} だと `constructor` という資産名で
  // Object.prototype の継承値を掴み、比較が NaN になって違反を取りこぼしていた。
  // 読み込み時の fail-closed がこの 1 資産だけ素通りするので、明示ケースで固定する。
  it("flags locked over balance for an asset named like an Object.prototype key", () => {
    const state = buildState({
      balances: { jpy: 1_000_000 },
      orders: [
        buildOrder({
          id: "1",
          side: "sell",
          pair: "constructor_jpy",
          price: 100,
          startAmount: 999,
        }),
      ],
    });
    expect(invariantViolations(state, 0)).toContain("6: locked[constructor]=999 exceeds balance=0");
  });

  /** 部分約定の後に残量を約定させても、trade の合計は executedAmount とちょうど一致する。 */
  it("hold for a large order filled partially then fully", () => {
    const state = largeFilledState();
    const order = state.orders[0]!;
    const tradeSum = state.trades.reduce((sum, t) => add(sum, t.amount), "0");
    expect(order.status).toBe("FULLY_FILLED");
    expect(tradeSum).toBe("8208.0011");
    expect(order.executedAmount).toBe("8208.0011");
    expect(order.executedNotional).toBe("410400.055");
    expect(invariantViolations(state, 0)).toEqual([]);
  });

  it("hold for large partial-then-full fills", () => {
    fc.assert(
      fc.property(
        // 桁 4 の格子に載る 8192.0000〜16383.9999。
        fc.integer({ min: 81_920_000, max: 163_839_999 }),
        // 最初の約定が `startAmount` に占める割合（1/10000 単位）。
        fc.integer({ min: 1, max: 9_999 }),
        (rawAmount, rawFrac) => {
          const firstUnits = (BigInt(rawAmount) * BigInt(rawFrac)) / 10_000n;
          if (firstUnits <= 0n) return;
          const startAmount = decimalFromUnitsOf(BigInt(rawAmount), 4);
          let state = buildState({ balances: { jpy: 1_000_000, xrp: 1_000_000 } });
          const placed = placeOrder(
            state,
            { pair: "xrp_jpy", side: "sell", type: "limit", amount: startAmount, price: "50" },
            NOW,
            undefined,
            0,
          );
          if (!placed.success) throw new Error(placed.error);
          state = placed.data.state;
          const first = decimalFromUnitsOf(firstUnits, 4);
          const partial = fillOrder(state, "1", "50", first, NOW, 0);
          if (!partial.success) throw new Error(partial.error);
          state = partial.data.state;
          expect(invariantViolations(state, 0)).toEqual([]);
          const rest = fillOrder(state, "1", "50", remainingOf(partial.data.order), NOW, 0);
          if (!rest.success) throw new Error(rest.error);
          state = rest.data.state;
          expect(state.orders[0]?.status).toBe("FULLY_FILLED");
          expect(state.orders[0]?.executedAmount).toBe(startAmount);
          expect(invariantViolations(state, 0)).toEqual([]);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("flags a trade sum that is off by one minimum unit", () => {
    const base = largeFilledState();
    const trades = base.trades.map((t, i) =>
      i === base.trades.length - 1 ? { ...t, amount: sub(t.amount, "0.0001") } : t,
    );
    const violations = invariantViolations({ ...base, trades }, 0);
    expect(violations.some((v) => v.startsWith("5: order 1 trades="))).toBe(true);
  });

  it("still flags a missing trade", () => {
    const base = largeFilledState();
    const violations = invariantViolations({ ...base, trades: base.trades.slice(1) }, 0);
    expect(violations.some((v) => v.startsWith("5: order 1 trades="))).toBe(true);
  });

  it("flags a notional sum that is off by one minimum unit", () => {
    const base = largeFilledState();
    const order = base.orders[0]!;
    const violations = invariantViolations(
      { ...base, orders: [{ ...order, executedNotional: add(order.executedNotional, "0.0001") }] },
      0,
    );
    expect(violations).toEqual([
      "5: order 1 tradeNotional=410400.055 executedNotional=410400.0551",
    ]);
  });

  /** 許容差は無いので、桁より細かいずれも違反にする。 */
  it("flags a 1e-11 drift on a small order", () => {
    const order = buildOrder({
      id: "1",
      startAmount: 0.001,
      executedAmount: 0.001,
      status: "FULLY_FILLED",
      executedNotional: 5_000,
    });
    const state = buildState({
      orders: [order],
      trades: [
        buildTrade({ orderId: "1", amount: "0.00100000001", price: 5_000_000, feeQuote: 0 }),
      ],
    });
    const violations = invariantViolations(state, 0);
    expect(violations.some((v) => v.startsWith("5: order 1 trades="))).toBe(true);
  });

  /**
   * 不変量 6 は許容差なしで判定する。残高は約定のたびに代金を引いた結果で、ロックは残量から
   * 計算し直すが、どちらも 10 進で正確に計算するので、残高を使い切る注文でもずれない。
   */
  describe("不変量 6", () => {
    const FEE = DEFAULT_TAKER_FEE_RATE;

    /** 残高 `8410080` を使い切る買い（数量 `8.4`、価格 `1000000`）に `0.1` を約定させた状態。 */
    function exhaustingBuyPartiallyFilled(): PaperState {
      const seed = buildState({ balances: { jpy: 8_410_080 } });
      const placed = placeOrder(
        seed,
        { pair: "btc_jpy", side: "buy", type: "limit", amount: "8.4", price: "1000000" },
        NOW,
        undefined,
        FEE,
      );
      if (!placed.success) throw new Error(placed.error);
      expect(invariantViolations(placed.data.state, FEE)).toEqual([]);
      const filled = fillOrder(placed.data.state, "1", "1000000", "0.1", NOW, FEE);
      if (!filled.success) throw new Error(filled.error);
      return filled.data.state;
    }

    it("hold when a buy that uses the whole balance is partially filled", () => {
      const state = exhaustingBuyPartiallyFilled();
      expect(amountOf(computeLocked(state, FEE), "jpy")).toBe("8309960");
      expect(amountOf(state.balances, "jpy")).toBe("8309960");
      expect(invariantViolations(state, FEE)).toEqual([]);
    });

    it("hold while an order that uses the whole balance is filled in many parts", () => {
      fc.assert(
        fc.property(
          fc.record({
            side: fc.constantFrom("buy" as const, "sell" as const),
            price: fc.integer({ min: 1, max: 100_000_000 }),
            units: fc.integer({ min: 1, max: 100_000_000 }),
            fills: fc.array(fc.integer({ min: 1, max: 9999 }), { maxLength: 60 }),
          }),
          ({ side, price: rawPrice, units, fills }) => {
            const amount = decimalFromUnitsOf(BigInt(units), 4);
            const price = String(rawPrice);
            // 買いは代金（手数料込み）ちょうど、売りは数量ちょうどの残高から始める。
            const balances: Record<string, string | number> =
              side === "buy"
                ? { jpy: mul(mul(price, amount), add("1", dec(FEE))) }
                : { jpy: 0, btc: amount };
            const placed = placeOrder(
              buildState({ balances }),
              { pair: "btc_jpy", side, type: "limit", amount, price },
              NOW,
              undefined,
              FEE,
            );
            if (!placed.success) throw new Error(placed.error);
            let state = placed.data.state;
            for (const f of fills) {
              const order = state.orders[0]!;
              if (isTerminal(order)) break;
              const rem = remainingOf(order);
              // 残量の f/10000 を数量の格子へ切り捨てる。0 になるなら最小単位にする。
              const partUnits = (truncateToUnitsOf(rem, 4) * BigInt(f)) / 10_000n;
              const part = decimalFromUnitsOf(partUnits > 0n ? partUnits : 1n, 4);
              const r = fillOrder(state, "1", price, part, NOW, FEE);
              if (!r.success) throw new Error(r.error);
              state = r.data.state;
              expect(invariantViolations(state, FEE)).toEqual([]);
            }
            if (isTerminal(state.orders[0]!)) {
              expect(toUnits(amountOf(state.balances, side === "buy" ? "jpy" : "btc"))).toBe(0n);
            }
          },
        ),
        { numRuns: 300 },
      );
    });

    it("flags a small shortfall on a state without trades", () => {
      const state = buildState({
        balances: { jpy: 0, btc: 1 - 1e-8 },
        orders: [buildOrder({ side: "sell", price: 100, startAmount: 1 })],
      });
      expect(invariantViolations(state, FEE)).toEqual([
        "6: locked[btc]=1 exceeds balance=0.99999999",
      ]);
    });

    it("flags a shortfall of 0.01 jpy on a large balance", () => {
      const state = exhaustingBuyPartiallyFilled();
      const short = { ...state, balances: { ...state.balances, jpy: "8309959.99" } };
      expect(invariantViolations(short, FEE)).toEqual([
        "6: locked[jpy]=8309960 exceeds balance=8309959.99",
      ]);
    });

    it("flags a slightly negative balance", () => {
      const state = buildState({ balances: { jpy: "-0.000000000000000001" } });
      expect(invariantViolations(state, FEE)).toContain(
        "6: balance[jpy]=-0.000000000000000001 is negative",
      );
    });
  });

  it("hold after random place/fill/cancel/reject sequences", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer(), fc.integer(), fc.integer()), {
          minLength: 1,
          maxLength: 40,
        }),
        (ops) => {
          // 残高は 40 操作ぶんのロック（買いは 1200 * 8200 ≒ 1e7 / 件）を飲み込める大きさにする。
          // 足りないと placeOrder が INSUFFICIENT_FUNDS を返し、大きい数量の注文が作られない。
          let state = buildState({ balances: { jpy: 10_000_000_000, btc: 1_000_000 } });
          const terminals = new Map<string, string>();
          for (const [kind, a, b] of ops) {
            const before = new Map(
              state.orders.filter(isTerminal).map((o) => [o.id, JSON.stringify(o)]),
            );
            state = applyRandomOp(state, kind, a, b);
            expect(invariantViolations(state, 0)).toEqual([]);
            for (const [id, snap] of before) {
              const after = state.orders.find((o) => o.id === id);
              expect(after && JSON.stringify(after)).toBe(snap);
            }
            for (const o of state.orders) {
              if (isTerminal(o)) {
                terminals.set(o.id, JSON.stringify(o));
              }
            }
          }
          for (const [id, snap] of terminals) {
            const after = state.orders.find((o) => o.id === id);
            expect(after && JSON.stringify(after)).toBe(snap);
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

/**
 * 6 本の不変量が成り立つための前提。7 本目の不変量ではないので `invariantViolations()` とは
 * 別の関数で、返す文字列の前置きも番号ではなく前提の名前になる（docs/fidelity.md の
 * 「不変量の前提」）。ここでは前提の側だけを見る。
 */
describe("invariant preconditions", () => {
  it("hold on a fresh state", () => {
    expect(preconditionViolations(buildState())).toEqual([]);
  });

  it("hold on a state with distinct ids, trades and a consistent sequence", () => {
    const state = buildState({
      balances: { jpy: 9_995_000, btc: 0.001 },
      orders: [
        buildOrder({ status: "FULLY_FILLED", executedAmount: 0.001, executedNotional: 5_000 }),
        buildOrder({ id: "2", side: "sell", price: 6_000_000 }),
      ],
      trades: [buildTrade()],
    });
    expect(preconditionViolations(state)).toEqual([]);
    expect(invariantViolations(state, 0)).toEqual([]);
  });

  // 同じ id のレコードが 2 件あると replaceOrder が id 一致の全件を置き換えるので、
  // active な方への約定が終端レコードまで書き換える（不変量 4 が破れる）。
  it("flag duplicate order ids with the id and the record count", () => {
    const state = buildState({
      orders: [buildOrder(), buildOrder({ status: "REJECTED" })],
    });
    expect(preconditionViolations(state)).toEqual(["order-id: duplicate order id 1 (2 records)"]);
  });

  it("flag duplicate trade ids", () => {
    const state = buildState({
      orders: [
        buildOrder({ status: "FULLY_FILLED", executedAmount: 0.002, executedNotional: 10_000 }),
      ],
      trades: [buildTrade(), buildTrade()],
    });
    expect(preconditionViolations(state)).toEqual(["trade-id: duplicate trade id 1 (2 records)"]);
  });

  // この state 自身に重複は無いが、採番が id 5 に追いつく 3 件目の発注で重複が生まれる。
  it("flag a sequence that is not greater than an existing id", () => {
    const orders = buildState({
      orders: [buildOrder({ id: "5", side: "sell" }), buildOrder({ id: "3", side: "sell" })],
      nextOrderSeq: 3,
    });
    expect(preconditionViolations(orders)).toEqual([
      "order-seq: nextOrderSeq=3 <= existing order id 5",
      "order-seq: nextOrderSeq=3 <= existing order id 3",
    ]);

    const trades = buildState({
      orders: [
        buildOrder({ status: "FULLY_FILLED", executedAmount: 0.001, executedNotional: 5_000 }),
      ],
      trades: [buildTrade({ tradeId: "2" })],
      nextTradeSeq: 1,
    });
    expect(preconditionViolations(trades)).toEqual([
      "trade-seq: nextTradeSeq=1 <= existing trade id 2",
    ]);
  });

  // 飽和した採番は「壊れている」のではなく「使い切った」状態である。配る側
  // （transitions.ts の canIssue）が止めるので重複は起きない。ここで違反にすると、
  // 遷移関数だけを通って作った状態が次の起動で読めなくなる（tests/engine/persist.test.ts
  // の「採番を使い切った直後の状態」）。
  it("do not flag an exhausted sequence", () => {
    const orders = buildState({ nextOrderSeq: Number.MAX_SAFE_INTEGER + 1 });
    expect(preconditionViolations(orders)).toEqual([]);
    const trades = buildState({ nextTradeSeq: Number.MAX_SAFE_INTEGER + 1 });
    expect(preconditionViolations(trades)).toEqual([]);
  });

  // 採番は `String(seq)` を配るので、`"007"` や安全整数を超える表記の id とはぶつからない。
  it("do not flag ids the numbering can never issue", () => {
    const state = buildState({
      orders: [
        buildOrder({ id: "007", side: "sell" }),
        buildOrder({ id: "9007199254740993", side: "sell" }),
        buildOrder({ id: "0", side: "sell" }),
      ],
      nextOrderSeq: 1,
    });
    expect(preconditionViolations(state)).toEqual([]);
  });

  // 不変量 3 が条件に含む前提。残量 0 のまま永遠に active で、約定させる手段が無い。
  it("flag startAmount that is not positive", () => {
    const state = buildState({ orders: [buildOrder({ startAmount: 0 })] });
    expect(preconditionViolations(state)).toEqual(["start-amount: order 1 startAmount=0"]);
  });

  // 発注と約定が受け付けない値は、状態ファイルに手で書いてあっても通さない。
  it("flag an order whose amount, price or notional exceeds the limit", () => {
    const amount = buildState({ orders: [buildOrder({ startAmount: 1e16, price: 1 })] });
    expect(preconditionViolations(amount)).toEqual([
      "quantity-limit: order 1 startAmount=10000000000000000",
    ]);

    const price = buildState({ orders: [buildOrder({ price: 1e16 })] });
    expect(preconditionViolations(price)).toEqual([
      "quantity-limit: order 1 price=10000000000000000",
    ]);

    // 数量も価格も上限以下で、代金だけが超える。
    const notional = buildState({ orders: [buildOrder({ startAmount: 1e8, price: 1e8 })] });
    expect(preconditionViolations(notional)).toEqual([
      "quantity-limit: order 1 price=100000000 startAmount=100000000",
    ]);
  });

  // 数量と価格の両方が超えるときは 2 件で、代金は重ねて出さない。
  it("do not report the notional when the amount or the price is already over", () => {
    const state = buildState({ orders: [buildOrder({ startAmount: 1e16, price: 1e16 })] });
    expect(preconditionViolations(state)).toEqual([
      "quantity-limit: order 1 startAmount=10000000000000000",
      "quantity-limit: order 1 price=10000000000000000",
    ]);
  });

  it("flag a trade whose amount, price or notional exceeds the limit", () => {
    const over = (trade: Parameters<typeof buildTrade>[0]) =>
      preconditionViolations(buildState({ trades: [buildTrade(trade)] }));
    expect(over({ amount: 1e16, price: 1 })).toEqual([
      "quantity-limit: trade 1 amount=10000000000000000",
    ]);
    expect(over({ price: 1e16 })).toEqual(["quantity-limit: trade 1 price=10000000000000000"]);
    expect(over({ amount: 1e8, price: 1e8 })).toEqual([
      "quantity-limit: trade 1 price=100000000 amount=100000000",
    ]);
    expect(over({ amount: 1e16, price: 1e16 })).toEqual([
      "quantity-limit: trade 1 amount=10000000000000000",
      "quantity-limit: trade 1 price=10000000000000000",
    ]);
  });

  // 上限ちょうどは発注も約定も受け付けるので、違反にしない。成行は `price` が null。
  it("accept values at the limit and market orders without a price", () => {
    const state = buildState({
      orders: [
        buildOrder({ id: "1", startAmount: 1e15, price: 1 }),
        buildOrder({ id: "2", startAmount: 1, price: 1e15 }),
        buildOrder({ id: "3", type: "market", price: null, startAmount: 1e15 }),
      ],
      trades: [buildTrade({ tradeId: "1", amount: 1e15, price: 1 })],
    });
    expect(preconditionViolations(state)).toEqual([]);
  });

  // 残高は約定を重ねれば遷移関数だけで上限を超え得るので、前提にしない。上限いっぱいの
  // 残高（reset が受け付ける最大）から売りを 1 件約定させると、jpy が上限を超える。
  it("do not bound balances, which fills can push past the limit", () => {
    const seed = buildState({ balances: { jpy: 1e15, btc: 1 } });
    const placed = placeOrder(
      seed,
      { pair: "btc_jpy", side: "sell", type: "limit", price: "5000000", amount: "1" },
      "2026-01-01T00:00:00.000Z",
    );
    if (!placed.success || !placed.data.order) throw new Error("発注に失敗した");
    const filled = fillOrder(
      placed.data.state,
      placed.data.order.id,
      "5000000",
      "1",
      "2026-01-01T00:01:00.000Z",
    );
    if (!filled.success) throw new Error(filled.error);
    expect(filled.data.state.balances.jpy).toBe("1000000004994000");
    expect(preconditionViolations(filled.data.state)).toEqual([]);
    expect(invariantViolations(filled.data.state)).toEqual([]);
  });

  // 読み込みで前提を検査しても、起動後に遷移関数が前提を壊すなら意味がない。発注は
  // `String(nextOrderSeq)` を配って採番を 1 進めるだけなので、前提を満たす状態から
  // 始まる限り重複は生まれない。不変量と同じランダムな操作列で確かめる。
  it("hold after random place/fill/cancel/reject sequences", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer(), fc.integer(), fc.integer()), {
          minLength: 1,
          maxLength: 40,
        }),
        (ops) => {
          let state = buildState({ balances: { jpy: 10_000_000_000, btc: 1_000_000 } });
          expect(preconditionViolations(state)).toEqual([]);
          for (const [kind, a, b] of ops) {
            state = applyRandomOp(state, kind, a, b);
            expect(preconditionViolations(state)).toEqual([]);
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  // 前提と不変量は別物である。重複 id の state は 6 本の不変量をどれも破っていない。
  it("are disjoint from the six invariants", () => {
    const state = buildState({
      orders: [buildOrder(), buildOrder({ status: "REJECTED" })],
    });
    expect(invariantViolations(state, 0)).toEqual([]);
    expect(preconditionViolations(state)).toHaveLength(1);
  });
});
