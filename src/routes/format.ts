import {
  type Decimal,
  divToUnitsOf,
  formatUnitsOf,
  roundToUnitsOf,
  toUnits,
  truncateToUnitsOf,
} from "../engine/decimal.ts";
import { formatAmount, formatPrice, precisionOf } from "../engine/precision.ts";
import {
  amountOf,
  computeLocked,
  isActive,
  type OrderRecord,
  type OrderStatus,
  type PaperState,
  remainingOf,
  type TradeRecord,
} from "../engine/state.ts";

/** 残高が無くても assets に必ず出す資産。公式に根拠の無い集合で、OFFICIAL_PAIRS とは連動させない。 */
const KNOWN_ASSETS = ["jpy", "btc", "eth", "xrp", "ltc", "bcc", "mona", "xlm", "qtum", "bat"];

const ASSET_AMOUNT_PRECISION: Record<string, number> = { jpy: 4 };
const DEFAULT_ASSET_AMOUNT_PRECISION = 8;

const JPY = "jpy";

/** 信用取引を実装しないので 0 固定。 */
const COLLATERAL_RATIO = "0";

export type OrderShape = {
  order_id: number | string;
  pair: string;
  side: "buy" | "sell";
  type: "market" | "limit";
  start_amount: string;
  remaining_amount: string;
  executed_amount: string;
  price?: string;
  post_only?: boolean;
  user_cancelable: boolean;
  average_price: string;
  ordered_at: number;
  expire_at: null;
  canceled_at?: number;
  status: OrderStatus;
};

/** 価格の桁へ四捨五入する。ちょうど半分は切り上げる。 */
export function formatAveragePrice(o: OrderRecord): string {
  if (toUnits(o.executedAmount) === 0n) return "0";
  const digits = precisionOf(o.pair).priceDigits;
  return formatUnitsOf(divToUnitsOf(o.executedNotional, o.executedAmount, digits), digits);
}

export function formatOrder(o: OrderRecord): OrderShape {
  const shape: OrderShape = {
    order_id: toIdOut(o.id),
    pair: o.pair,
    side: o.side,
    type: o.type,
    start_amount: formatAmount(o.pair, o.startAmount),
    remaining_amount: formatAmount(o.pair, remainingOf(o)),
    executed_amount: formatAmount(o.pair, o.executedAmount),
    user_cancelable: isActive(o),
    average_price: formatAveragePrice(o),
    ordered_at: Date.parse(o.orderedAt),
    expire_at: null,
    status: o.status,
  };
  // price と post_only は公式の出現条件が別（price は stop_limit でも出る）なので、条件を分けてある。
  if (o.type === "limit" && o.price != null) {
    shape.price = formatPrice(o.pair, o.price);
  }
  if (o.type === "limit") {
    shape.post_only = false;
  }
  if (o.canceledAt != null) {
    shape.canceled_at = Date.parse(o.canceledAt);
  }
  return shape;
}

export type StreamOrderShape = OrderShape & {
  executed_at: number;
  is_just_triggered: boolean;
};

export function formatStreamOrder(
  o: OrderRecord,
  lastExecutedAt: string | undefined,
): StreamOrderShape {
  return {
    ...formatOrder(o),
    executed_at: lastExecutedAt === undefined ? NO_EXECUTION_AT : Date.parse(lastExecutedAt),
    is_just_triggered: false,
  };
}

/** 約定の無い注文の executed_at。公式の型が number なのでキーは省かず、応答例の 0 を置く。 */
const NO_EXECUTION_AT = 0;

export type TradeShape = {
  trade_id: number | string;
  order_id: number | string;
  pair: string;
  side: "buy" | "sell";
  type: "market" | "limit";
  amount: string;
  price: string;
  maker_taker: "maker" | "taker";
  fee_amount_base: string;
  fee_amount_quote: string;
  fee_occurred_amount_quote: string;
  executed_at: number;
};

/** jpy の表示桁。ペアごとに変えていない。 */
const FEE_QUOTE_DIGITS = 4;

export function formatTrade(t: TradeRecord): TradeShape {
  const quote = formatUnitsOf(roundToUnitsOf(t.feeQuote, FEE_QUOTE_DIGITS), FEE_QUOTE_DIGITS);
  return {
    trade_id: toIdOut(t.tradeId),
    order_id: toIdOut(t.orderId),
    pair: t.pair,
    side: t.side,
    type: t.type,
    amount: formatAmount(t.pair, t.amount),
    price: formatPrice(t.pair, t.price),
    maker_taker: t.makerTaker,
    fee_amount_base: "0",
    fee_amount_quote: quote,
    // 公式は「現物取引では fee_amount_quote と同値」と明記する。
    fee_occurred_amount_quote: quote,
    executed_at: Date.parse(t.executedAt),
  };
}

export type WithdrawalFeeShape =
  | { min: string; max: string }
  | { under: string; over: string; threshold: string };

/** ネットワークを模さないので network_list は常に空。 */
export type NetworkShape = {
  asset: string;
  network: string;
  stop_deposit: boolean;
  stop_withdrawal: boolean;
  withdrawal_fee: string;
};

export type AssetShape = {
  asset: string;
  free_amount: string;
  amount_precision: number;
  onhand_amount: string;
  locked_amount: string;
  withdrawing_amount: string;
  withdrawal_fee: WithdrawalFeeShape;
  stop_deposit: boolean;
  stop_withdrawal: boolean;
  /** 公式は jpy でだけ省略する。 */
  network_list?: NetworkShape[];
  collateral_ratio: string;
};

/** feeRate に既定値を置かない。渡し忘れると locked_amount が発注時の残高判定と別の率になる。 */
export function formatAssets(
  state: PaperState,
  feeRate: number,
): {
  assets: AssetShape[];
} {
  const locked = computeLocked(state, feeRate);
  const assetSet = new Set<string>([
    ...KNOWN_ASSETS,
    ...Object.keys(state.balances),
    ...Object.keys(locked),
  ]);
  const assets: AssetShape[] = [];
  for (const a of assetSet) {
    assets.push(formatAsset(a, amountOf(state.balances, a), amountOf(locked, a)));
  }
  return { assets };
}

export function formatAsset(asset: string, onhand: Decimal, locked: Decimal): AssetShape {
  const digits = assetPrecision(asset);
  const amounts = assetAmounts(onhand, locked, digits);
  return {
    asset,
    free_amount: amounts.free,
    amount_precision: digits,
    onhand_amount: amounts.onhand,
    locked_amount: amounts.locked,
    withdrawing_amount: formatUnitsOf(0n, digits),
    withdrawal_fee: withdrawalFee(asset, digits),
    stop_deposit: false,
    stop_withdrawal: false,
    ...(asset === JPY ? {} : { network_list: [] }),
    collateral_ratio: COLLATERAL_RATIO,
  };
}

/** 公式のフィールド表は snake_case、応答例は camelCase と割れているので、両方を選べる。 */
export type AssetKeyStyle = "camel" | "snake";

export type AssetUpdateSnakeShape = {
  asset: string;
  amount_precision: number;
  free_amount: string;
  locked_amount: string;
  onhand_amount: string;
  withdrawing_amount: string;
};

export type AssetUpdateCamelShape = {
  asset: string;
  amountPrecision: number;
  freeAmount: string;
  lockedAmount: string;
  onhandAmount: string;
  withdrawingAmount: string;
};

export function formatAssetUpdate(
  a: AssetShape,
  keys: AssetKeyStyle,
): AssetUpdateSnakeShape | AssetUpdateCamelShape {
  if (keys === "snake") {
    return {
      asset: a.asset,
      amount_precision: a.amount_precision,
      free_amount: a.free_amount,
      locked_amount: a.locked_amount,
      onhand_amount: a.onhand_amount,
      withdrawing_amount: a.withdrawing_amount,
    };
  }
  return {
    asset: a.asset,
    amountPrecision: a.amount_precision,
    freeAmount: a.free_amount,
    lockedAmount: a.locked_amount,
    onhandAmount: a.onhand_amount,
    withdrawingAmount: a.withdrawing_amount,
  };
}

/** 資産名は状態ファイルから来て constructor なども引かれ得るので、自分のキーだけを見る。 */
function assetPrecision(asset: string): number {
  return Object.hasOwn(ASSET_AMOUNT_PRECISION, asset)
    ? ASSET_AMOUNT_PRECISION[asset]
    : DEFAULT_ASSET_AMOUNT_PRECISION;
}

/** 出金を実装しないので値は全て 0。 */
function withdrawalFee(asset: string, digits: number): WithdrawalFeeShape {
  const zero = formatUnitsOf(0n, digits);
  if (asset === JPY) return { under: zero, over: zero, threshold: zero };
  return { min: zero, max: zero };
}

/** 実 API に合わせて 0 方向へ切り捨てる。free は丸めた後の差で求める。先に差を取ると free = onhand - locked が文字列で崩れる。 */
function assetAmounts(
  onhand: Decimal,
  locked: Decimal,
  digits: number,
): { free: string; onhand: string; locked: string } {
  const onhandUnits = truncateToUnitsOf(onhand, digits);
  const lockedUnits = truncateToUnitsOf(locked, digits);
  return {
    free: formatUnitsOf(onhandUnits - lockedUnits, digits),
    onhand: formatUnitsOf(onhandUnits, digits),
    locked: formatUnitsOf(lockedUnits, digits),
  };
}

function toIdOut(id: string): number | string {
  const n = Number(id);
  return Number.isFinite(n) && String(n) === id ? n : id;
}
