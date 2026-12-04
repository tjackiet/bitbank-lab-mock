import {
  amountOf,
  availableOf,
  DEFAULT_TAKER_FEE_RATE,
  isActive,
  type OrderRecord,
  type PaperState,
  pairAssets,
  remainingOf,
  type TradeRecord,
} from "./state.ts";
import type { Result } from "./types.ts";

/** invariants.ts の AMOUNT_ABS_TOL と同じ値だが連動しない。片方を変えてももう片方は追従させなくてよい。 */
const AMOUNT_EPS = 1e-12;

/** モックが決めた上限で、bitbank API の値ではない。無いと有限の入力から Infinity や NaN の残高ができる。 */
export const MAX_QUANTITY = 1e15;

export const TransitionError = {
  ORDER_NOT_FOUND: "ORDER_NOT_FOUND",
  ORDER_NOT_ACTIVE: "ORDER_NOT_ACTIVE",
  INVALID_AMOUNT: "INVALID_AMOUNT",
  INVALID_PRICE: "INVALID_PRICE",
  INSUFFICIENT_FUNDS: "INSUFFICIENT_FUNDS",
  MARKET_PRICE_REQUIRED: "MARKET_PRICE_REQUIRED",
  INVALID_PAIR: "INVALID_PAIR",
  LIMIT_PRICE_REQUIRED: "LIMIT_PRICE_REQUIRED",
  ORDER_SEQ_EXHAUSTED: "ORDER_SEQ_EXHAUSTED",
  TRADE_SEQ_EXHAUSTED: "TRADE_SEQ_EXHAUSTED",
} as const;

export type TransitionErrorCode = (typeof TransitionError)[keyof typeof TransitionError];

type TransitionResult = Result<TransitionOk, TransitionErrorCode>;

/** 安全整数を外れると + 1 が飽和して同じ id を配り続けるので、配る側で止める（読み込み時の検査では防げない）。 */
function canIssue(seq: number): boolean {
  return Number.isSafeInteger(seq);
}

export type PlaceOrderInput = {
  pair: string;
  side: "buy" | "sell";
  type: "limit" | "market";
  amount: number;
  price?: number;
};

export type TransitionOk = {
  state: PaperState;
  order: OrderRecord;
  trade?: TradeRecord;
};

type FillResult = Result<TransitionOk & { trade: TradeRecord }, TransitionErrorCode>;

function ok<T extends TransitionOk>(data: T): Result<T, TransitionErrorCode> {
  return { success: true, data };
}

function fail(error: TransitionErrorCode): { success: false; error: TransitionErrorCode } {
  return { success: false, error };
}

function replaceOrder(state: PaperState, order: OrderRecord): PaperState {
  return {
    ...state,
    orders: state.orders.map((o) => (o.id === order.id ? order : o)),
    updatedAt: order.updatedAt,
  };
}

export function placeOrder(
  state: PaperState,
  input: PlaceOrderInput,
  now: string,
  marketPrice?: number,
  feeRate: number = DEFAULT_TAKER_FEE_RATE,
): TransitionResult {
  const assets = pairAssets(input.pair);
  if (!assets) return fail(TransitionError.INVALID_PAIR);
  if (!Number.isFinite(input.amount) || input.amount <= 0 || input.amount > MAX_QUANTITY) {
    return fail(TransitionError.INVALID_AMOUNT);
  }
  if (!canIssue(state.nextOrderSeq)) return fail(TransitionError.ORDER_SEQ_EXHAUSTED);

  const [base, quote] = assets;
  const isLimit = input.type === "limit";
  const refPrice = isLimit ? input.price : marketPrice;
  if (
    refPrice === undefined ||
    !Number.isFinite(refPrice) ||
    refPrice <= 0 ||
    refPrice > MAX_QUANTITY
  ) {
    return fail(
      isLimit ? TransitionError.LIMIT_PRICE_REQUIRED : TransitionError.MARKET_PRICE_REQUIRED,
    );
  }
  if (refPrice * input.amount > MAX_QUANTITY) return fail(TransitionError.INVALID_AMOUNT);
  // computeLocked と同じ式で見る。ずれると不変量 6 が破れる。
  const lockedAsset = input.side === "buy" ? quote : base;
  const need = input.side === "buy" ? refPrice * input.amount * (1 + feeRate) : input.amount;
  if (availableOf(state, lockedAsset, feeRate) < need) {
    return fail(TransitionError.INSUFFICIENT_FUNDS);
  }

  const order: OrderRecord = {
    id: String(state.nextOrderSeq),
    pair: input.pair,
    side: input.side,
    type: input.type,
    price: isLimit ? refPrice : null,
    startAmount: input.amount,
    executedAmount: 0,
    executedNotional: 0,
    status: "UNFILLED",
    orderedAt: now,
    canceledAt: null,
    updatedAt: now,
  };
  const placed: PaperState = {
    ...state,
    orders: [...state.orders, order],
    nextOrderSeq: state.nextOrderSeq + 1,
    updatedAt: now,
  };
  if (isLimit) return ok({ state: placed, order });
  return fillOrder(placed, order.id, refPrice, input.amount, now, feeRate);
}

export function fillOrder(
  state: PaperState,
  orderId: string,
  price: number,
  amount: number,
  at: string,
  feeRate: number = DEFAULT_TAKER_FEE_RATE,
): FillResult {
  const current = state.orders.find((o) => o.id === orderId);
  if (!current) return fail(TransitionError.ORDER_NOT_FOUND);
  if (!isActive(current)) return fail(TransitionError.ORDER_NOT_ACTIVE);
  if (!canIssue(state.nextTradeSeq)) return fail(TransitionError.TRADE_SEQ_EXHAUSTED);
  const remaining = remainingOf(current);
  if (!Number.isFinite(amount) || amount <= 0 || amount - remaining > AMOUNT_EPS) {
    return fail(TransitionError.INVALID_AMOUNT);
  }
  const fully = remaining - amount <= AMOUNT_EPS;
  const fillAmount = fully ? remaining : amount;
  const executedAmount = fully ? current.startAmount : current.executedAmount + fillAmount;
  // 足す数量が 1 ulp より小さいと和が変わらないか発注数量へ飛ぶので、その部分約定は受け付けない。
  if (
    !fully &&
    !(executedAmount > current.executedAmount && executedAmount < current.startAmount)
  ) {
    return fail(TransitionError.INVALID_AMOUNT);
  }
  if (!Number.isFinite(price) || price <= 0 || price > MAX_QUANTITY) {
    return fail(TransitionError.INVALID_PRICE);
  }
  // 不利な価格を受け付けないのは、発注時にロックした分を超えて使わないため（不変量 6）。
  if (current.type === "limit" && current.price != null) {
    const worse = current.side === "buy" ? price > current.price : price < current.price;
    if (worse) return fail(TransitionError.INVALID_PRICE);
  }
  // 売りは注文価格より高く約定できるので、発注時に見た代金の上限をここでも見る。
  if (price * fillAmount > MAX_QUANTITY) return fail(TransitionError.INVALID_PRICE);

  const assets = pairAssets(current.pair);
  if (!assets) return fail(TransitionError.INVALID_PAIR);
  const [base, quote] = assets;
  const notional = price * fillAmount;
  const feeQuote = notional * feeRate;
  const balances = { ...state.balances };
  if (current.side === "buy") {
    balances[quote] = amountOf(balances, quote) - (notional + feeQuote);
    balances[base] = amountOf(balances, base) + fillAmount;
  } else {
    balances[base] = amountOf(balances, base) - fillAmount;
    balances[quote] = amountOf(balances, quote) + (notional - feeQuote);
  }

  const executedNotional = current.executedNotional + notional;
  const order: OrderRecord = {
    ...current,
    executedAmount,
    executedNotional,
    status: fully ? "FULLY_FILLED" : "PARTIALLY_FILLED",
    updatedAt: at,
  };
  const trade: TradeRecord = {
    tradeId: String(state.nextTradeSeq),
    orderId: current.id,
    pair: current.pair,
    side: current.side,
    type: current.type,
    amount: fillAmount,
    price,
    feeQuote,
    makerTaker: current.type === "limit" ? "maker" : "taker",
    executedAt: at,
  };

  return ok({
    state: {
      ...replaceOrder(state, order),
      balances,
      trades: [...state.trades, trade],
      nextTradeSeq: state.nextTradeSeq + 1,
      updatedAt: at,
    },
    order,
    trade,
  });
}

export function cancelOrder(state: PaperState, orderId: string, at: string): TransitionResult {
  const current = state.orders.find((o) => o.id === orderId);
  if (!current) return fail(TransitionError.ORDER_NOT_FOUND);
  if (!isActive(current)) return fail(TransitionError.ORDER_NOT_ACTIVE);

  const order: OrderRecord = {
    ...current,
    status:
      current.status === "PARTIALLY_FILLED" ? "CANCELED_PARTIALLY_FILLED" : "CANCELED_UNFILLED",
    canceledAt: at,
    updatedAt: at,
  };
  return ok({ state: replaceOrder(state, order), order });
}

/** /_control/ 専用で互換ルートからは呼ばない。PARTIALLY_FILLED を受け付けないのは不変量 2 のため。 */
export function rejectOrder(state: PaperState, orderId: string, at: string): TransitionResult {
  const current = state.orders.find((o) => o.id === orderId);
  if (!current) return fail(TransitionError.ORDER_NOT_FOUND);
  if (current.status !== "UNFILLED" && current.status !== "INACTIVE") {
    return fail(TransitionError.ORDER_NOT_ACTIVE);
  }

  const order: OrderRecord = {
    ...current,
    status: "REJECTED",
    updatedAt: at,
  };
  return ok({ state: replaceOrder(state, order), order });
}
