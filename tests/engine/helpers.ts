import type { Candle } from "../../src/engine/candles.ts";
import { type Decimal, decimalFromNumber, normalizeDecimal } from "../../src/engine/decimal.ts";
import type { OrderRecord, PaperState, TradeRecord } from "../../src/engine/state.ts";
import { issuedSeqOf } from "../../src/engine/state.ts";

/** テストでは数量を数値でも書けるようにする。数値は最短の 10 進（String(n)）として読む。 */
export type Num = number | string;

export function dec(n: Num): Decimal {
  return typeof n === "number" ? decimalFromNumber(n) : normalizeDecimal(n);
}

type Loose<T, K extends keyof T> = Omit<Partial<T>, K> & {
  [P in K]?: null extends T[P] ? Num | null : Num;
};

export type OrderInput = Loose<
  OrderRecord,
  "price" | "startAmount" | "executedAmount" | "executedNotional"
>;
export type TradeInput = Loose<TradeRecord, "amount" | "price" | "feeQuote">;
export type StateInput = Omit<Partial<PaperState>, "initialJpy" | "balances"> & {
  initialJpy?: Num;
  balances?: Record<string, Num>;
};

function decOrNull(n: Num | null): Decimal | null {
  return n === null ? null : dec(n);
}

/**
 * 既に居る id のどれとも重ならない採番の初期値（配り得る id の最大 + 1）。
 * `migrateToV3()` と同じ決め方で、判定も同じ `issuedSeqOf()` を使う。
 */
function nextSeqFor(ids: string[]): number {
  return (
    ids.reduce((max, id) => {
      const n = issuedSeqOf(id);
      return n != null && n > max ? n : max;
    }, 0) + 1
  );
}

/**
 * 既定は空の状態。`orders` / `trades` を渡したときの `nextOrderSeq` / `nextTradeSeq` は、
 * 明示されなければ既存 id より大きい値を自動で入れる。固定の `1` を既定にすると、
 * id `1` の注文を持つ状態が「採番が既存 id を配り直す」前提の破れになり
 * （`preconditionViolations()`）、`loadState()` が読めない状態を組んでしまうため。
 * 採番そのものを見るテストは今までどおり明示して上書きする。
 */
export function buildState(overrides: StateInput = {}): PaperState {
  const { initialJpy, balances, ...rest } = overrides;
  const orders = overrides.orders ?? [];
  const trades = overrides.trades ?? [];
  return {
    version: 4,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    initialJpy: dec(initialJpy ?? 10_000_000),
    balances: Object.fromEntries(
      Object.entries(balances ?? { jpy: 10_000_000 }).map(([k, v]) => [k, dec(v)]),
    ),
    lastTickAt: "2026-01-01T00:00:00.000Z",
    orders: [],
    trades: [],
    nextOrderSeq: nextSeqFor(orders.map((o) => o.id)),
    nextTradeSeq: nextSeqFor(trades.map((t) => t.tradeId)),
    ...rest,
  };
}

export function buildOrder(overrides: OrderInput = {}): OrderRecord {
  const { price, startAmount, executedAmount, executedNotional, ...rest } = overrides;
  return {
    id: "1",
    pair: "btc_jpy",
    side: "buy",
    type: "limit",
    orderedAt: "2026-01-01T00:00:00.000Z",
    canceledAt: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    status: "UNFILLED",
    ...rest,
    price: decOrNull(price === undefined ? 5_000_000 : price),
    startAmount: dec(startAmount ?? 0.001),
    executedAmount: dec(executedAmount ?? 0),
    executedNotional: dec(executedNotional ?? 0),
  };
}

export function buildTrade(overrides: TradeInput = {}): TradeRecord {
  const { amount, price, feeQuote, ...rest } = overrides;
  return {
    tradeId: "1",
    orderId: "1",
    pair: "btc_jpy",
    side: "buy",
    type: "limit",
    makerTaker: "maker",
    executedAt: "2026-01-01T00:01:00.000Z",
    ...rest,
    amount: dec(amount ?? 0.001),
    price: dec(price ?? 5_000_000),
    feeQuote: dec(feeQuote ?? 6),
  };
}

/** 価格は数値でも渡せる。数値はそれを表す最短の 10 進として持つ（dec()）。 */
export function candle(ts: number, open: Num, high: Num, low: Num, close: Num, vol = 0): Candle {
  return { open: dec(open), high: dec(high), low: dec(low), close: dec(close), vol, timestamp: ts };
}
