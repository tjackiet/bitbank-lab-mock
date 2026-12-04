import type { Candle } from "./candles.ts";
import { isValidCandle } from "./candles.ts";
import { toUnits } from "./decimal.ts";
import {
  DEFAULT_TAKER_FEE_RATE,
  isActive,
  type OrderRecord,
  type PaperState,
  remainingOf,
  type TradeRecord,
} from "./state.ts";
import { fillOrder } from "./transitions.ts";
import { type Logger, noopLogger, type Result } from "./types.ts";

/** 足の timestamp は始まりの時刻なので、足が閉じるのは timestamp + ONE_MIN_MS。 */
export const ONE_MIN_MS = 60_000;
export const MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** SessionStore.tick() も足を取る範囲にこの起点を使う。別々に計算すると判定する窓と取る範囲がずれる。 */
export function tickWindowFromMs(
  lastTickAt: string,
  nowMs: number,
): { fromMs: number; clamped: boolean } {
  const lastMs = Date.parse(lastTickAt);
  if (Number.isNaN(lastMs)) return { fromMs: nowMs - MAX_LOOKBACK_MS, clamped: false };
  if (nowMs - lastMs > MAX_LOOKBACK_MS) return { fromMs: nowMs - MAX_LOOKBACK_MS, clamped: true };
  return { fromMs: Math.min(lastMs, nowMs), clamped: false };
}

/** 注文 id は状態ファイル由来で warn にそのまま載るので、メッセージへは JSON で包んで入れる。 */
export function applyFill(
  state: PaperState,
  orderId: string,
  candle: Candle,
  feeRate: number = DEFAULT_TAKER_FEE_RATE,
): Result<{ state: PaperState; trade: TradeRecord }> {
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) {
    return { success: false, error: `applyFill: order ${JSON.stringify(orderId)} not found` };
  }
  if (order.price == null) {
    return {
      success: false,
      error: `applyFill: order ${JSON.stringify(orderId)} has no limit price`,
    };
  }
  const at = new Date(candle.timestamp + ONE_MIN_MS).toISOString();
  const r = fillOrder(state, orderId, order.price, remainingOf(order), at, feeRate);
  if (!r.success) return { success: false, error: `applyFill: ${r.error}` };
  return { success: true, data: { state: r.data.state, trade: r.data.trade } };
}

export type RunTickOptions = {
  candles: Candle[];
  nowMs: number;
  /** 公開 API は閉じていない足も返すので、market モードは足の終わりで窓を切り、閉じた足だけを判定する。 */
  closedOnly?: boolean;
  pair?: string;
  feeRate?: number;
  logger?: Logger;
};

export type RunTickResult = {
  state: PaperState;
  filled: TradeRecord[];
  lastTickAt: string;
};

export function runTick(state: PaperState, opts: RunTickOptions): Result<RunTickResult> {
  const { nowMs, candles, pair } = opts;
  if (candles.some((c) => !isValidCandle(c))) {
    return { success: false, error: "INVALID_CANDLE" };
  }
  const feeRate = opts.feeRate ?? DEFAULT_TAKER_FEE_RATE;
  const logger = opts.logger ?? noopLogger;
  const newLastTickAt = new Date(nowMs).toISOString();
  const { fromMs, clamped } = tickWindowFromMs(state.lastTickAt, nowMs);
  if (clamped) {
    // lastTickAt は状態ファイル由来で改行を含みうるので、JSON で包んでログに出す。
    logger.warn(`gap > 24h; limiting to last 24h (lastTickAt=${JSON.stringify(state.lastTickAt)})`);
  }
  let working: PaperState = { ...state };
  const filled: TradeRecord[] = [];
  const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
  for (const candle of sorted) {
    if (opts.closedOnly) {
      // 前回の tick までに閉じた足は判定済みなので、終わりが (fromMs, nowMs] に入る足だけを見る。
      const closedAt = candle.timestamp + ONE_MIN_MS;
      if (closedAt <= fromMs || closedAt > nowMs) continue;
    } else if (candle.timestamp < fromMs || candle.timestamp > nowMs) {
      continue;
    }
    const orders = working.orders.filter(
      (o) =>
        isActive(o) && (!pair || o.pair === pair) && Date.parse(o.orderedAt) <= candle.timestamp,
    );
    // 足は先頭の isValidCandle() を通っているので、toUnits() は失敗しない。
    const range = { low: toUnits(candle.low), high: toUnits(candle.high) };
    for (const o of orders) {
      if (!matches(o, range)) continue;
      const r = applyFill(working, o.id, candle, feeRate);
      if (!r.success) return { success: false, error: r.error };
      working = r.data.state;
      filled.push(r.data.trade);
    }
  }
  if (filled.length > 0) logger.info(`filled ${filled.length} order(s)`);
  working = { ...working, lastTickAt: newLastTickAt, updatedAt: newLastTickAt };
  return { success: true, data: { state: working, filled, lastTickAt: newLastTickAt } };
}

/** 足の値は倍精度なので、それを表す最短の 10 進（String(n)）として注文価格と比べる。 */
function matches(order: OrderRecord, range: { low: bigint; high: bigint }): boolean {
  if (order.price == null) return false;
  const price = toUnits(order.price);
  return order.side === "buy" ? range.low <= price : range.high >= price;
}
