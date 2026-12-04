import type { OrderRecord, PaperState, TradeRecord } from "../engine/state.ts";
import {
  type AssetKeyStyle,
  type AssetShape,
  formatAsset,
  formatAssets,
  formatAssetUpdate,
  formatStreamOrder,
  formatTrade,
} from "../routes/format.ts";

/** spot_order_invalidation は発生条件（マッチングエンジン内の資産不足）が起こり得ないので送らない。 */
export type PrivateStreamMethod = "spot_order_new" | "spot_order" | "spot_trade" | "asset_update";

/** `params` は常に要素 1 つ。公式の例のコードは `params[0]` だけを読む。 */
export type PrivateStreamMessage = {
  message: { method: PrivateStreamMethod; params: [unknown] };
};

export type StateChangeMessageOptions = {
  /** `SessionStore.feeRate` を渡す（REST の `locked_amount` とそろえる）。 */
  feeRate: number;
  assetKeys: AssetKeyStyle;
};

/** 遷移関数の戻り値ではなく 2 つの状態の差から作る。戻り値から変化を復元できない経路があるため。 */
export function stateChangeMessages(
  prev: PaperState,
  next: PaperState,
  opts: StateChangeMessageOptions,
): PrivateStreamMessage[] {
  return [
    ...orderMessages(prev, next),
    ...tradeMessages(prev, next),
    ...assetMessages(prev, next, opts),
  ];
}

function message(method: PrivateStreamMethod, param: unknown): PrivateStreamMessage {
  return { message: { method, params: [param] } };
}

/** 最後に記録した約定ではなく最も遅い時刻を採る。過去の足を流し直すと記録順と時刻順が食い違う。 */
function lastExecutedAtByOrder(trades: TradeRecord[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of trades) {
    const current = out.get(t.orderId);
    // `current` が解釈できない値のときは `有効 > NaN` が偽になるので、別に見て置き換える。
    if (
      current === undefined ||
      Number.isNaN(Date.parse(current)) ||
      Date.parse(t.executedAt) > Date.parse(current)
    ) {
      out.set(t.orderId, t.executedAt);
    }
  }
  return out;
}

function orderMessages(prev: PaperState, next: PaperState): PrivateStreamMessage[] {
  // 注文も約定も同じ配列のままなら、どの注文の見え方も変わっていない。
  if (prev.orders === next.orders && prev.trades === next.trades) return [];
  const before = new Map<string, OrderRecord>(prev.orders.map((o) => [o.id, o]));
  const prevExecutedAt = lastExecutedAtByOrder(prev.trades);
  const nextExecutedAt =
    prev.trades === next.trades ? prevExecutedAt : lastExecutedAtByOrder(next.trades);
  const out: PrivateStreamMessage[] = [];
  for (const o of next.orders) {
    const old = before.get(o.id);
    const executedAt = nextExecutedAt.get(o.id);
    if (old === undefined) {
      out.push(message("spot_order_new", formatStreamOrder(o, executedAt)));
      continue;
    }
    // 遷移関数は変えない注文のレコードを使い回す（replaceOrder()）。約定時刻は別の配列なので併せて見る。
    if (old === o && prevExecutedAt.get(o.id) === executedAt) continue;
    const now = formatStreamOrder(o, executedAt);
    if (sameJson(formatStreamOrder(old, prevExecutedAt.get(o.id)), now)) continue;
    out.push(message("spot_order", now));
  }
  return out;
}

function tradeMessages(prev: PaperState, next: PaperState): PrivateStreamMessage[] {
  if (prev.trades === next.trades) return [];
  const seen = new Set(prev.trades.map((t) => t.tradeId));
  return next.trades
    .filter((t) => !seen.has(t.tradeId))
    .map((t) => message("spot_trade", formatTrade(t)));
}

function assetMessages(
  prev: PaperState,
  next: PaperState,
  opts: StateChangeMessageOptions,
): PrivateStreamMessage[] {
  // ロック額は active な注文から計算するので、残高と注文の両方が同じ配列なら資産は動いていない。
  if (prev.balances === next.balances && prev.orders === next.orders) return [];
  const before = new Map<string, AssetShape>(
    formatAssets(prev, opts.feeRate).assets.map((a) => [a.asset, a]),
  );
  const out: PrivateStreamMessage[] = [];
  for (const a of formatAssets(next, opts.feeRate).assets) {
    const old = before.get(a.asset);
    before.delete(a.asset);
    const now = formatAssetUpdate(a, opts.assetKeys);
    if (old !== undefined && sameJson(formatAssetUpdate(old, opts.assetKeys), now)) continue;
    out.push(message("asset_update", now));
  }
  // prev の一覧にだけある資産は一覧から外れたので、0 として送る。
  for (const old of before.values()) {
    const now = formatAssetUpdate(formatAsset(old.asset, "0", "0"), opts.assetKeys);
    if (sameJson(formatAssetUpdate(old, opts.assetKeys), now)) continue;
    out.push(message("asset_update", now));
  }
  return out;
}

/** 整形関数はキーを決まった順で組み立てるので、JSON の文字列で比べてよい。 */
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
