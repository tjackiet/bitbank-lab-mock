import {
  type Decimal,
  fromUnits,
  mulUnits,
  toUnits,
  tryUnits,
  unitsFromNumber,
} from "./decimal.ts";
import {
  amountOf,
  availableUnits,
  buyLockUnits,
  DEFAULT_TAKER_FEE_RATE,
  isActive,
  type OrderRecord,
  type PaperState,
  pairAssets,
  type TradeRecord,
} from "./state.ts";
import type { Result } from "./types.ts";

/** モックが決めた上限で、bitbank API の値ではない。数量・価格・代金に置き、残高が際限なく大きくなるのを防ぐ。 */
export const MAX_QUANTITY: Decimal = "1000000000000000";

export const MAX_QUANTITY_UNITS = toUnits(MAX_QUANTITY);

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
  amount: Decimal;
  price?: Decimal;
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

function addTo(balances: Record<string, Decimal>, asset: string, delta: bigint): void {
  balances[asset] = fromUnits(toUnits(amountOf(balances, asset)) + delta);
}

export function placeOrder(
  state: PaperState,
  input: PlaceOrderInput,
  now: string,
  marketPrice?: Decimal,
  feeRate: number = DEFAULT_TAKER_FEE_RATE,
): TransitionResult {
  const assets = pairAssets(input.pair);
  if (!assets) return fail(TransitionError.INVALID_PAIR);
  const amount = tryUnits(input.amount);
  if (amount === null || amount <= 0n || amount > MAX_QUANTITY_UNITS) {
    return fail(TransitionError.INVALID_AMOUNT);
  }
  if (!canIssue(state.nextOrderSeq)) return fail(TransitionError.ORDER_SEQ_EXHAUSTED);

  const [base, quote] = assets;
  const isLimit = input.type === "limit";
  const refText = isLimit ? input.price : marketPrice;
  const refPrice = refText === undefined ? null : tryUnits(refText);
  if (refPrice === null || refPrice <= 0n || refPrice > MAX_QUANTITY_UNITS) {
    return fail(
      isLimit ? TransitionError.LIMIT_PRICE_REQUIRED : TransitionError.MARKET_PRICE_REQUIRED,
    );
  }
  if (mulUnits(refPrice, amount) > MAX_QUANTITY_UNITS) return fail(TransitionError.INVALID_AMOUNT);
  const lockedAsset = input.side === "buy" ? quote : base;
  const need = input.side === "buy" ? buyLockUnits(refPrice, amount, feeRate) : amount;
  if (availableUnits(state, lockedAsset, feeRate) < need) {
    return fail(TransitionError.INSUFFICIENT_FUNDS);
  }

  const order: OrderRecord = {
    id: String(state.nextOrderSeq),
    pair: input.pair,
    side: input.side,
    type: input.type,
    price: isLimit ? fromUnits(refPrice) : null,
    startAmount: fromUnits(amount),
    executedAmount: "0",
    executedNotional: "0",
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
  return fillOrder(placed, order.id, fromUnits(refPrice), order.startAmount, now, feeRate);
}

export function fillOrder(
  state: PaperState,
  orderId: string,
  price: Decimal,
  amount: Decimal,
  at: string,
  feeRate: number = DEFAULT_TAKER_FEE_RATE,
): FillResult {
  const current = state.orders.find((o) => o.id === orderId);
  if (!current) return fail(TransitionError.ORDER_NOT_FOUND);
  if (!isActive(current)) return fail(TransitionError.ORDER_NOT_ACTIVE);
  if (!canIssue(state.nextTradeSeq)) return fail(TransitionError.TRADE_SEQ_EXHAUSTED);
  const executed = toUnits(current.executedAmount);
  const remaining = toUnits(current.startAmount) - executed;
  const fillAmount = tryUnits(amount);
  if (fillAmount === null || fillAmount <= 0n || fillAmount > remaining) {
    return fail(TransitionError.INVALID_AMOUNT);
  }
  const fillPrice = tryUnits(price);
  if (fillPrice === null || fillPrice <= 0n || fillPrice > MAX_QUANTITY_UNITS) {
    return fail(TransitionError.INVALID_PRICE);
  }
  // 不利な価格を受け付けないのは、発注時にロックした分を超えて使わないため（不変量 6）。
  if (current.type === "limit" && current.price != null) {
    const limit = toUnits(current.price);
    const worse = current.side === "buy" ? fillPrice > limit : fillPrice < limit;
    if (worse) return fail(TransitionError.INVALID_PRICE);
  }
  const notional = mulUnits(fillPrice, fillAmount);
  // 売りは注文価格より高く約定できるので、発注時に見た代金の上限をここでも見る。
  if (notional > MAX_QUANTITY_UNITS) return fail(TransitionError.INVALID_PRICE);

  const assets = pairAssets(current.pair);
  if (!assets) return fail(TransitionError.INVALID_PAIR);
  const [base, quote] = assets;
  // 買いの差し引き（代金 + 手数料）は buyLockUnits() と同じ値になる。代金は 18 桁の格子に載っているため。
  const feeQuote = mulUnits(notional, unitsFromNumber(feeRate));
  const balances = { ...state.balances };
  if (current.side === "buy") {
    addTo(balances, quote, -(notional + feeQuote));
    addTo(balances, base, fillAmount);
  } else {
    addTo(balances, base, -fillAmount);
    addTo(balances, quote, notional - feeQuote);
  }

  const fully = fillAmount === remaining;
  const order: OrderRecord = {
    ...current,
    executedAmount: fromUnits(executed + fillAmount),
    executedNotional: fromUnits(toUnits(current.executedNotional) + notional),
    status: fully ? "FULLY_FILLED" : "PARTIALLY_FILLED",
    updatedAt: at,
  };
  const trade: TradeRecord = {
    tradeId: String(state.nextTradeSeq),
    orderId: current.id,
    pair: current.pair,
    side: current.side,
    type: current.type,
    amount: fromUnits(fillAmount),
    price: fromUnits(fillPrice),
    feeQuote: fromUnits(feeQuote),
    makerTaker: current.type === "limit" ? "maker" : "taker",
    executedAt: at,
  };

  const next: PaperState = {
    ...replaceOrder(state, order),
    balances,
    trades: [...state.trades, trade],
    nextTradeSeq: state.nextTradeSeq + 1,
    updatedAt: at,
  };
  // 手数料は約定ごとに丸めるので、18 桁より細かい端数が出る部分約定では、残量のロックが差し引き後の
  // 残高を最小単位だけ上回り得る（不変量 6）。全約定と、桁に載った値の約定では起きない。
  if (
    current.side === "buy" &&
    current.price != null &&
    !fully &&
    availableUnits(next, quote, feeRate) < 0n &&
    availableUnits(state, quote, feeRate) >= 0n
  ) {
    return fail(TransitionError.INVALID_AMOUNT);
  }
  return ok({ state: next, order, trade });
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
