import type { FastifyPluginAsync } from "fastify";
import { isKnownPair, isOrderSuspendedPair } from "../engine/pairs.ts";
import { fitToDigits, precisionOf } from "../engine/precision.ts";
import { activeOrders, pairAssets } from "../engine/state.ts";
import {
  MAX_QUANTITY_UNITS,
  placeOrder,
  TransitionError,
  type TransitionErrorCode,
} from "../engine/transitions.ts";
import { CreateOrderRequestSchema } from "../schemas/requests.ts";
import { type Envelope, ErrorCode, type ErrorCodeValue, err, ok } from "./envelope.ts";
import { formatOrder } from "./format.ts";
import {
  asRecord,
  createOrderParamErrorCode,
  isMissing,
  unsupportedCreateOrderCode,
} from "./params.ts";

/** 公式のエラー文言にある固定値なので設定可能にしない。MAX_CANCEL_ORDER_IDS とは別の制限で、連動させない。 */
export const MAX_ACTIVE_ORDERS = 30;

/** 並びは params.ts の CREATE_ORDER_PARAM_ORDER とそろえる。 */
function missingCreateOrderCode(b: Record<string, unknown>): ErrorCodeValue | null {
  if (isMissing(b.pair)) return ErrorCode.MISSING_ASSET;
  if (isMissing(b.amount)) return ErrorCode.MISSING_AMOUNT;
  if (isMissing(b.side)) return ErrorCode.MISSING_SIDE;
  if (isMissing(b.type)) return ErrorCode.MISSING_TYPE;
  if (b.type === "limit" && isMissing(b.price)) return ErrorCode.MISSING_PRICE;
  return null;
}

/** LIMIT_PRICE_REQUIRED は 0 や負値のような使えない price で起きるので、欠落の 30012 ではなく 40020。 */
function mapPlaceError(error: TransitionErrorCode): Envelope<never> {
  // default を置かない。TransitionError を増やしたときに、対応の書き忘れを typecheck で見つけるため。
  switch (error) {
    case TransitionError.INSUFFICIENT_FUNDS:
      return err(ErrorCode.INSUFFICIENT_FUNDS);
    case TransitionError.INVALID_PRICE:
    case TransitionError.LIMIT_PRICE_REQUIRED:
      return err(ErrorCode.INVALID_ORDER_PRICE);
    case TransitionError.INVALID_AMOUNT:
      return err(ErrorCode.INVALID_ORDER_AMOUNT);
    case TransitionError.INVALID_PAIR:
      return err(ErrorCode.INVALID_ASSET);
    case TransitionError.MARKET_PRICE_REQUIRED:
    case TransitionError.ORDER_SEQ_EXHAUSTED:
    case TransitionError.TRADE_SEQ_EXHAUSTED:
    case TransitionError.ORDER_NOT_FOUND:
    case TransitionError.ORDER_NOT_ACTIVE:
      return err(ErrorCode.INTERNAL);
  }
}

export const createOrderRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post("/v1/user/spot/order", async (request) => {
    const body = asRecord(request.body);
    // 本文が object でなければフィールドを特定できないので 20003 を返す。
    if (!body) return err(ErrorCode.INVALID_PARAMETER);
    const missing = missingCreateOrderCode(body);
    if (missing !== null) {
      return err(missing);
    }
    const parsed = CreateOrderRequestSchema.safeParse(body);
    if (!parsed.success) {
      const code = createOrderParamErrorCode(parsed.error.issues.map((i) => i.path[0]));
      return err(code ?? ErrorCode.INVALID_PARAMETER);
    }
    const { pair, side, type } = parsed.data;
    // スキーマは知らないキーを落とすので、落とす前の本文を見る。type の検査より後に置き、既存の 5 項目のコードを変えない。
    const unsupported = unsupportedCreateOrderCode(body, type);
    if (unsupported !== null) return err(unsupported);
    // 文字種の検査（pairAssets）は、外向きの足取得 URL に .. や ? を入れないため。
    if (!pairAssets(pair) || !isKnownPair(pair)) return err(ErrorCode.INVALID_ASSET);
    // 発注停止は新規発注だけに効かせる。公式は取消の停止を別のフラグで定めるので、取消と照会には置かない。
    if (isOrderSuspendedPair(pair)) return err(ErrorCode.PAIR_ORDER_SUSPENDED);

    // 数値で送られ、桁から許容幅の内で外れた値（倍精度の誤差など）は、最も近い格子点へ寄せて使う。
    // 上限を超える値も、placeOrder() と同じコードを返す。寄せると上限に収まる値があるので、ここで寄せる前の値を見る。
    const digits = precisionOf(pair);
    const amount = fitToDigits(parsed.data.amount, digits.amountDigits, MAX_QUANTITY_UNITS);
    if (amount === null) return err(ErrorCode.INVALID_ORDER_AMOUNT);
    let price: string | undefined;
    if (type === "limit" && parsed.data.price !== undefined) {
      const fitted = fitToDigits(parsed.data.price, digits.priceDigits, MAX_QUANTITY_UNITS);
      if (fitted === null) return err(ErrorCode.INVALID_ORDER_PRICE);
      price = fitted;
    }

    const store = fastify.store;
    // 上限は 2 段で見る。1 段目は tick() より前に置き、受け付けないときに状態を変えない。2 段目は commit() の直前で、並行要求に備える。
    const atLimit = () => activeOrders(store.state()).length >= MAX_ACTIVE_ORDERS;
    if (atLimit()) return err(ErrorCode.TOO_MANY_SIMULTANEOUS_ORDERS);
    await store.tick();

    if (type === "market") {
      // 終値は足の 10 進の値のまま約定価格にする。
      const fillPrice = await store.getLatestPrice(pair);
      if (fillPrice === null) return err(ErrorCode.INTERNAL);
      // 時刻は価格の取得を待った後に読む。待つ間に /_control/ が時計を進めると、記録済みの約定より前の時刻になる。
      const now = new Date(store.now()).toISOString();
      // 2 段目は getLatestPrice() の await より後に置き、ここから commit() まで await を挟まない。
      if (atLimit()) return err(ErrorCode.TOO_MANY_SIMULTANEOUS_ORDERS);
      const r = placeOrder(
        store.state(),
        { pair, side, type, amount },
        now,
        fillPrice,
        store.feeRate,
      );
      if (!r.success) return mapPlaceError(r.error);
      await store.commit(r.data.state);
      return ok(formatOrder(r.data.order));
    }

    if (atLimit()) return err(ErrorCode.TOO_MANY_SIMULTANEOUS_ORDERS);
    const now = new Date(store.now()).toISOString();
    const r = placeOrder(
      store.state(),
      { pair, side, type, amount, price },
      now,
      undefined,
      store.feeRate,
    );
    if (!r.success) return mapPlaceError(r.error);
    await store.commit(r.data.state);
    return ok(formatOrder(r.data.order));
  });
};
