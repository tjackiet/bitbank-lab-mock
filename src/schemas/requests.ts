import { z } from "zod";

/** `\d+\.?\d*` にしない。小数点の無い長い数字列で、判定が桁数の 2 乗の時間になる。 */
const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** z.coerce.number() は使わない。true や [0.5] まで数として受けてしまう。 */
function parseBodyNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && DECIMAL_NUMBER.test(v.trim())) return Number(v);
  return Number.NaN;
}
const numStr = z.preprocess(parseBodyNumber, z.number().finite());
/** null と空文字は未指定として扱う（isMissing() と同じ線引き）。 */
const optionalPrice = z.preprocess(
  (v) => (v === null || v === "" ? undefined : v),
  numStr.optional(),
);
const idValue = z.union([z.number(), z.string().min(1)]);

/** trim() して空なら NaN にする。z.coerce.number() は空文字や空白だけの値を 0 と読むため。 */
const queryNum = z.preprocess(
  (v) => (typeof v !== "string" || v.trim() === "" ? Number.NaN : v),
  z.coerce.number().finite(),
);
/** .int() は使わない。zod 4 では安全な整数の範囲も求めるので、count=1e20 が 40006 になる。 */
const queryCount = queryNum.pipe(
  z
    .number()
    .positive()
    .refine((n) => Number.isInteger(n), { message: "expected an integer" }),
);

export const CreateOrderRequestSchema = z.object({
  pair: z.string().min(1),
  amount: numStr.refine((n) => n > 0, "amount must be > 0"),
  price: optionalPrice,
  side: z.enum(["buy", "sell"]),
  type: z.enum(["market", "limit"]),
});

export const CancelOrderRequestSchema = z.object({
  pair: z.string().min(1),
  order_id: idValue,
});

export const CancelOrdersRequestSchema = z.object({
  pair: z.string().min(1),
  order_ids: z.array(idValue).min(1),
});

export const GetOrderQuerySchema = z.object({
  pair: z.string().min(1),
  order_id: idValue,
});

export const OrdersInfoRequestSchema = z.object({
  pair: z.string().min(1),
  order_ids: z.array(idValue),
});

export const ActiveOrdersQuerySchema = z.object({
  pair: z.string().optional(),
  count: queryCount.optional(),
  from_id: queryNum.optional(),
  end_id: queryNum.optional(),
  since: queryNum.optional(),
  end: queryNum.optional(),
});

export const TradeHistoryQuerySchema = z.object({
  pair: z.string().optional(),
  count: queryCount.optional(),
  order_id: idValue.optional(),
  since: queryNum.optional(),
  end: queryNum.optional(),
  order: z.enum(["asc", "desc"]).optional(),
});
