import { parseNumericId } from "../engine/state.ts";
import { ErrorCode, type ErrorCodeValue } from "./envelope.ts";

/** 空文字も欠落とみなす。trim はしない（空白だけの pair には実 API も 40017 を返す）。 */
export function isMissing(v: unknown): boolean {
  return v === undefined || v === null || v === "";
}

export function isOrderIdValue(v: unknown): boolean {
  if (typeof v !== "string" && typeof v !== "number") return false;
  return parseNumericId(String(v)) !== null;
}

/** 空配列は偽。実 API は [] に 40014 を返す。 */
export function isOrderIdArray(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0 && v.every(isOrderIdValue);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** 複数のパラメータが同時に不正なときの優先順。zod のスキーマの並びではなく、この並びで決まる。 */
const QUERY_PARAM_ORDER = ["count", "from_id", "end_id", "since", "end"] as const;

type QueryParamName = (typeof QUERY_PARAM_ORDER)[number];

/** 番号は ErrorCode から引き、ここに数値を書かない。 */
const QUERY_PARAM_CODES: Record<QueryParamName, ErrorCodeValue> = {
  count: ErrorCode.INVALID_COUNT,
  end: ErrorCode.INVALID_END,
  end_id: ErrorCode.INVALID_END_ID,
  from_id: ErrorCode.INVALID_FROM_ID,
  since: ErrorCode.INVALID_SINCE,
};

export function queryParamErrorCode(paths: Array<PropertyKey | undefined>): ErrorCodeValue | null {
  const bad = new Set(paths.filter((p): p is string => typeof p === "string"));
  for (const name of QUERY_PARAM_ORDER) {
    if (bad.has(name)) return QUERY_PARAM_CODES[name];
  }
  return null;
}

/** 複数が同時に不正なときの優先順。create-order.ts の欠落検査と同じ並びにそろえる。 */
const CREATE_ORDER_PARAM_ORDER = ["pair", "amount", "side", "type", "price"] as const;

type CreateOrderParamName = (typeof CREATE_ORDER_PARAM_ORDER)[number];

const CREATE_ORDER_PARAM_CODES: Record<CreateOrderParamName, ErrorCodeValue> = {
  amount: ErrorCode.INVALID_ORDER_AMOUNT,
  pair: ErrorCode.INVALID_ASSET,
  price: ErrorCode.INVALID_ORDER_PRICE,
  side: ErrorCode.INVALID_ORDER_SIDE,
  type: ErrorCode.INVALID_ORDER_TYPE,
};

/** 今のスキーマでは null にならないが、フィールドが増えたときに別のコードを返さないよう残す。 */
export function createOrderParamErrorCode(
  paths: Array<PropertyKey | undefined>,
): ErrorCodeValue | null {
  const bad = new Set(paths.filter((p): p is string => typeof p === "string"));
  for (const name of CREATE_ORDER_PARAM_ORDER) {
    if (bad.has(name)) return CREATE_ORDER_PARAM_CODES[name];
  }
  return null;
}

/**
 * 実装していない項目（信用取引、Post Only、逆指値）の指定に返すコード。黙って落とすと、信用の注文が現物として通る。
 * 並びは公式のパラメータ表（position_side → post_only → trigger_price）。null と空文字は isMissing() と同じく未指定。
 */
export function unsupportedCreateOrderCode(
  body: Record<string, unknown>,
  type: "limit" | "market",
): ErrorCodeValue | null {
  if (!isMissing(body.position_side)) return ErrorCode.INVALID_POSITION_SIDE;
  const postOnly = body.post_only;
  if (!isMissing(postOnly)) {
    // 文字列の "false" を真偽値として読まない。真と読む実装があり得るので、通すと取り違えを隠す。
    if (typeof postOnly !== "boolean") return ErrorCode.INVALID_POST_ONLY;
    // false は既定値と同じで、応答の post_only: false とも食い違わないので通す。
    if (postOnly) {
      return type === "limit" ? ErrorCode.INVALID_POST_ONLY : ErrorCode.POST_ONLY_NOT_ALLOWED;
    }
  }
  if (!isMissing(body.trigger_price)) return ErrorCode.INVALID_TRIGGER_PRICE;
  return null;
}
