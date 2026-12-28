/** 互換ルートのパスの接頭辞。認証、障害注入、存在しないパスへの応答の対象をこれで決める。 */
export const COMPAT_ROUTE_PREFIX = "/v1/user/";

export type Envelope<T> = { success: 1; data: T } | { success: 0; data: { code: number } };

export function ok<T>(data: T): Envelope<T> {
  return { success: 1, data };
}

/** HTTP ステータスは変えない。実 API は失敗も 200 で返す。 */
export function err(code: ErrorCodeValue): Envelope<never> {
  return { success: 0, data: { code } };
}

// 番号は公式の errors.md に定義があるものだけを置く。
export const ErrorCode = {
  URL_NOT_FOUND: 10000,
  /** 実 API は HTTP 429 と組で返す。err() は 429 を付けない。 */
  TOO_MANY_REQUESTS: 10009,
  INVALID_AUTH: 20001,
  INVALID_ACCESS_KEY: 20002,
  /** 公式の意味は "ACCESS-KEY not found."。パラメータの不正値にも流用している。 */
  INVALID_PARAMETER: 20003,
  ACCESS_NONCE_NOT_FOUND: 20004,
  /** 英語版は署名の不正、日本語版はヘッダの欠落を指すので、その両方に返す。 */
  INVALID_ACCESS_SIGNATURE: 20005,
  ACCESS_REQUEST_TIME_NOT_FOUND: 20033,
  INVALID_ACCESS_REQUEST_TIME: 20034,
  MISSING_AMOUNT: 30001,
  MISSING_ORDER_ID: 30006,
  MISSING_ORDER_IDS: 30007,
  /** 実 API は pair の欠落にこれを返す。 */
  MISSING_ASSET: 30009,
  MISSING_PRICE: 30012,
  MISSING_SIDE: 30013,
  MISSING_TYPE: 30015,
  INVALID_ORDER_AMOUNT: 40001,
  INVALID_COUNT: 40006,
  INVALID_END: 40007,
  INVALID_END_ID: 40008,
  INVALID_FROM_ID: 40009,
  INVALID_ORDER_ID: 40013,
  INVALID_ORDER_ID_ARRAY: 40014,
  /** 上限は cancel_orders だけ。orders_info に同じ上限を足さない。 */
  TOO_MANY_ORDERS: 40015,
  /** 実 API は不正なペアにこれを返す。 */
  INVALID_ASSET: 40017,
  INVALID_ORDER_PRICE: 40020,
  INVALID_ORDER_SIDE: 40021,
  INVALID_SINCE: 40022,
  INVALID_ORDER_TYPE: 40024,
  /** 発注の trigger_price に返す。逆指値を実装していないので、値が正しくても返す。 */
  INVALID_TRIGGER_PRICE: 40112,
  /** 真偽値でない post_only と、指値の post_only: true に返す。Post Only を実装していない。 */
  INVALID_POST_ONLY: 40113,
  /** 指値以外の post_only: true に返す。公式の意味どおりの使い方。 */
  POST_ONLY_NOT_ALLOWED: 40114,
  /** 発注の position_side に返す。信用取引を実装していないので、long / short にも返す。 */
  INVALID_POSITION_SIDE: 40164,
  ORDER_NOT_FOUND: 50009,
  ALREADY_CANCELED: 50026,
  ALREADY_EXECUTED: 50027,
  INSUFFICIENT_FUNDS: 60001,
  // 60004（最小数量割れ）は最小数量の検査に使うため空けてある。別の意味で使わない。

  /** 口座全体で同時に持てる未約定注文の上限。cancel_orders の 30 件（40015）とは別の制限。 */
  TOO_MANY_SIMULTANEOUS_ORDERS: 60011,
  INTERNAL: 70001,
  /** 新規発注にだけ返す。取消には使わない。 */
  PAIR_ORDER_SUSPENDED: 70017,
} as const;

/** 番号を別の場所へ書き写さず、この型で受けて ErrorCode に無い値を typecheck で落とす。 */
export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];
