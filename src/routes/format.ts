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

const AVERAGE_HALF_TOLERANCE = 2 ** -46;

/** 相対の幅は平均が大きいと 0.5 に届き、ちょうど価格単位の平均まで切り上げるので頭打ちにする。 */
const AVERAGE_HALF_MAX_BAND = 0.25;

/** 10 進でちょうど半分の平均が倍精度の割り算で半分の手前に落ちるので、半分の近くは切り上げる。 */
export function formatAveragePrice(o: OrderRecord): string {
  if (o.executedAmount === 0) return "0";
  const average = o.executedNotional / o.executedAmount;
  const digits = precisionOf(o.pair).priceDigits;
  const scaled = average * 10 ** digits;
  if (!Number.isFinite(scaled) || scaled < 0) return formatPrice(o.pair, average);
  const floor = Math.floor(scaled);
  const band = Math.min(scaled * AVERAGE_HALF_TOLERANCE, AVERAGE_HALF_MAX_BAND);
  const roundsUp = scaled - floor >= 0.5 - band;
  return ((roundsUp ? floor + 1 : floor) / 10 ** digits).toFixed(digits);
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

export function formatTrade(t: TradeRecord): TradeShape {
  const quote = t.feeQuote.toFixed(4);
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

export function formatAsset(asset: string, onhand: number, locked: number): AssetShape {
  const digits = assetPrecision(asset);
  const amounts = assetAmounts(onhand, locked, digits, genuineDigitsOf(asset));
  return {
    asset,
    free_amount: amounts.free,
    amount_precision: digits,
    onhand_amount: amounts.onhand,
    locked_amount: amounts.locked,
    withdrawing_amount: formatUnits(0n, digits),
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
  const zero = formatUnits(0n, digits);
  if (asset === JPY) return { under: zero, over: zero, threshold: zero };
  return { min: zero, max: zero };
}

/** free は丸めた後の差で求める。先に差を取ると free = onhand - locked が文字列で崩れる。 */
function assetAmounts(
  onhand: number,
  locked: number,
  digits: number,
  genuineDigits: number,
): { free: string; onhand: string; locked: string } {
  if (!Number.isFinite(onhand) || !Number.isFinite(locked)) {
    return { free: String(onhand - locked), onhand: String(onhand), locked: String(locked) };
  }
  const onhandUnits = toMinimumUnits(onhand, digits, genuineDigits);
  const lockedUnits = toMinimumUnits(locked, digits, genuineDigits);
  return {
    free: formatUnits(onhandUnits - lockedUnits, digits),
    onhand: formatUnits(onhandUnits, digits),
    locked: formatUnits(lockedUnits, digits),
  };
}

const DECIMAL_PARTS = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

const DUST_RELATIVE = 2 ** -51;

/** 正確な金額が持ち得る最も細かい桁。jpy の 8 は btc_jpy の桁と手数料率から決まるので、変えたら見直す。 */
const ASSET_GENUINE_DIGITS: Record<string, number> = { jpy: 8 };
const DEFAULT_ASSET_GENUINE_DIGITS = 10;

function genuineDigitsOf(asset: string): number {
  return Object.hasOwn(ASSET_GENUINE_DIGITS, asset)
    ? ASSET_GENUINE_DIGITS[asset]
    : DEFAULT_ASSET_GENUINE_DIGITS;
}

/** 実 API に合わせて 0 方向へ切り捨てる。倍精度の誤差で格子点の手前に落ちた値だけは格子点へ戻す。 */
function toMinimumUnits(n: number, digits: number, genuineDigits: number): bigint {
  const truncated = truncateDecimal(n.toString(), digits);
  const tolerance = Math.max(0.5 * 10 ** -genuineDigits, Math.abs(n) * DUST_RELATIVE);
  const scale = 10 ** digits;
  // 幅が表示桁の半単位に届く大きさでは、誤差と本当の端数を区別できない。
  if (tolerance >= 0.5 / scale) return truncated;
  const next = truncated + (n < 0 ? -1n : 1n);
  return Math.abs(Number(next) / scale - n) <= tolerance ? next : truncated;
}

/** 倍精度の乗算を挟まず bigint で桁を合わせる。指数表記（1e+21）でも整数部を削らないため。 */
function truncateDecimal(text: string, digits: number): bigint {
  const parts = DECIMAL_PARTS.exec(text);
  // 有限の数の toString() は必ずこの形になる。外れたら 0 と表示せず、誤りとして止める。
  if (!parts) throw new Error(`truncateDecimal: unexpected number text ${JSON.stringify(text)}`);
  const [, sign, int, frac = "", exp = "0"] = parts;
  const mantissa = BigInt(int + frac);
  const shift = Number(exp) - frac.length + digits;
  if (shift >= 0) {
    const scaled = mantissa * 10n ** BigInt(shift);
    return sign === "-" ? -scaled : scaled;
  }
  const divisor = 10n ** BigInt(-shift);
  const quotient = mantissa / divisor;
  return sign === "-" ? -quotient : quotient;
}

/** 負値もそのまま出す。不変量の違反を表示で隠さない。 */
function formatUnits(units: bigint, digits: number): string {
  const sign = units < 0n ? "-" : "";
  const abs = (units < 0n ? -units : units).toString();
  if (digits === 0) return sign + abs;
  const padded = abs.padStart(digits + 1, "0");
  const cut = padded.length - digits;
  return `${sign}${padded.slice(0, cut)}.${padded.slice(cut)}`;
}

function toIdOut(id: string): number | string {
  const n = Number(id);
  return Number.isFinite(n) && String(n) === id ? n : id;
}
