import type { Candle } from "./candles.ts";
import { isValidCandle } from "./candles.ts";
import {
  DEFAULT_TAKER_FEE_RATE,
  type OrderRecord,
  type PaperState,
  remainingOf,
  type TradeRecord,
} from "./state.ts";
import { fillOrder } from "./transitions.ts";
import { type Logger, noopLogger, type Result } from "./types.ts";

/** 1 分足の長さ。足の `timestamp` は始まりの時刻なので、閉じるのは `timestamp + ONE_MIN_MS`。 */
export const ONE_MIN_MS = 60_000;
/** 1 回の tick で遡る上限。これより前の足は見ない。 */
export const MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/**
 * 約定を判定する窓の起点（エポックミリ秒）。前回の tick の時刻（`lastTickAt`）から始め、
 * 24 時間より前へは遡らない。
 *
 * `runTick()` と、足を取りに行く範囲を決める `SessionStore.tick()` が同じ起点を使う
 * （別々に計算すると、判定する窓と取りに行く範囲がずれる。改訂前は取得の側だけが
 * 切り詰める前の `lastTickAt` を使っていた）。
 *
 * `lastTickAt` が日時として読めないときは、24 時間前から始める。状態ファイル由来の文字列
 * なので、読めない値でも窓が無限に広がったり `NaN` のまま比較されたりしないようにする。
 * `lastTickAt` が `nowMs` より先にあるときは `nowMs` を返す（窓は空になる）。
 */
export function tickWindowFromMs(
  lastTickAt: string,
  nowMs: number,
): { fromMs: number; clamped: boolean } {
  const lastMs = Date.parse(lastTickAt);
  if (Number.isNaN(lastMs)) return { fromMs: nowMs - MAX_LOOKBACK_MS, clamped: false };
  if (nowMs - lastMs > MAX_LOOKBACK_MS) return { fromMs: nowMs - MAX_LOOKBACK_MS, clamped: true };
  return { fromMs: Math.min(lastMs, nowMs), clamped: false };
}

/**
 * active な注文へ 1 本の足で全量約定を適用する。**失敗は throw せず `Result` で返す。**
 *
 * かつてはここで throw していたが、**投げ先が無い**。`runTick()` を呼ぶのは
 * `POST /_control/tick` と `SessionStore.tick()` の 2 つで、後者は互換ルートの先頭から
 * 走る。throw はハンドラの未捕捉例外になるので、`/v1/user/...` が bitbank 封筒でない
 * 500（`{"statusCode":500,...}`）を返していた。劣化中も通す読み取り経路である
 * `POST /v1/user/spot/orders_info`（注文状態の照合の主経路）まで落ちる。
 *
 * 到達する state ファイルは 2 つ実測している。どちらも docs/fidelity.md が
 * 「起動はするが 500 にはならない」と書いていたものである。
 *
 * - `nextTradeSeq` が安全整数を使い切った状態（`fillOrder` が `TRADE_SEQ_EXHAUSTED`）。
 *   「履歴は読めて新しい発注だけが断られる」はずだったが、market モードでは
 *   `GET /v1/user/assets` も `orders_info` も 500 だった。
 * - v1 / v2 から移行した `startAmount == 0` の指値（`fillOrder` が `INVALID_AMOUNT`）。
 *   前提の破れとして warn で起動する状態で、「起動後に 500 や書き換えを起こさない」
 *   はずだった。
 *
 * 呼び出し側は既に失敗を扱える（`POST /_control/tick` は 400、`SessionStore.tick()` は
 * warn して次のペアへ進む）ので、`Result` を返せば封筒と素の JSON の約束を両方とも保てる。
 *
 * 注文 id は state ファイル由来の任意の文字列なので、メッセージへ入れるときは JSON で包む
 * （この文字列は `SessionStore.tick()` の warn にそのまま載るため。改行で行を割らせない）。
 */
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
  if (!r.data.trade) return { success: false, error: "applyFill: missing trade" };
  return { success: true, data: { state: r.data.state, trade: r.data.trade } };
}

export type RunTickOptions = {
  candles: Candle[];
  nowMs: number;
  /**
   * **閉じた足だけで判定するか。** 既定は偽（`POST /_control/tick` が渡す合成の足のための形）。
   *
   * - 偽: 足の**始まり**が窓 `[起点, nowMs]` に入るものを見る。`POST /_control/tick` は
   *   「いまの時刻から始まる足」を 1 本渡して、その足で約定させる
   * - 真: 足の**終わり**（`timestamp + 1 分`）が窓 `(起点, nowMs]` に入るものだけを見る。
   *   market モードの `SessionStore.tick()` が使う。公開 API はまだ閉じていない足も返すので、
   *   始まりで窓を切ると、**進行中の足をその時点の安値・高値で一度だけ判定し、次の tick からは
   *   対象外にしてしまう**（始まりが前回の tick より前になるため）。改訂前はそうなっており、
   *   足が閉じるまでの値動きを取りこぼしていた（`docs/fidelity.md` の「指値の約定価格」節）。
   *   終わりで切れば、どの足も閉じてから一度だけ判定される
   */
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
    // `lastTickAt` は state ファイル由来の任意の文字列で、`Date.parse` は
    // `"Jan 1 2020 (\n...)"` のような改行入りの表記も解釈する。ログには生の値を出さない
    // （src/store/session.ts・src/engine/persist.ts の warn と同じ扱い）。
    logger.warn(`gap > 24h; limiting to last 24h (lastTickAt=${JSON.stringify(state.lastTickAt)})`);
  }
  let working: PaperState = { ...state };
  const filled: TradeRecord[] = [];
  const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
  for (const candle of sorted) {
    if (opts.closedOnly) {
      // 終わりが窓 `(fromMs, nowMs]` に入る足だけを見る。前回の tick までに閉じた足は判定済み、
      // まだ閉じていない足は次以降の tick に回す。
      const closedAt = candle.timestamp + ONE_MIN_MS;
      if (closedAt <= fromMs || closedAt > nowMs) continue;
    } else if (candle.timestamp < fromMs || candle.timestamp > nowMs) {
      continue;
    }
    const orders = working.orders.filter(
      (o) =>
        (o.status === "UNFILLED" || o.status === "PARTIALLY_FILLED") &&
        (!pair || o.pair === pair) &&
        Date.parse(o.orderedAt) <= candle.timestamp,
    );
    for (const o of orders) {
      if (!matches(o, candle)) continue;
      const r = applyFill(working, o.id, candle, feeRate);
      // 1 件でも適用できなければ、組み立て途中の `working` は捨てて失敗を返す。
      // 状態を変えないので、断られた側は state ファイルを直してから流し直せる。
      if (!r.success) return { success: false, error: r.error };
      working = r.data.state;
      filled.push(r.data.trade);
    }
  }
  if (filled.length > 0) logger.info(`filled ${filled.length} order(s)`);
  working = { ...working, lastTickAt: newLastTickAt, updatedAt: newLastTickAt };
  return { success: true, data: { state: working, filled, lastTickAt: newLastTickAt } };
}

function matches(order: OrderRecord, candle: Candle): boolean {
  if (order.price == null) return false;
  return order.side === "buy" ? candle.low <= order.price : candle.high >= order.price;
}
