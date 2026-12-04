import { z } from "zod";
import { parseDecimalParts } from "../engine/decimal.ts";
import { type DecimalInput, decimalInput } from "../engine/precision.ts";

/**
 * 10 進の表記と、数値で送られたかどうかを渡し、桁の検査はルートに任せる。z.coerce.number() は true や [0.5] まで数として受けてしまう。
 * 読めない値は NaN にして、オブジェクトのスキーマで落とす。本文のオブジェクトは decimalInput() が null にするので、ここへは来ない。
 */
const bodyDecimal = z.preprocess(
  (v) => decimalInput(v) ?? Number.NaN,
  z.custom<DecimalInput>((v) => typeof v === "object" && v !== null),
);
/** null と空文字は未指定として扱う（isMissing() と同じ線引き）。 */
const optionalPrice = z.preprocess(
  (v) => (v === null || v === "" ? undefined : v),
  bodyDecimal.optional(),
);

function isPositive(input: DecimalInput): boolean {
  const parts = parseDecimalParts(input.text);
  return parts !== null && !parts.negative && parts.digits !== "";
}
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
  amount: bodyDecimal.refine(isPositive, "amount must be > 0"),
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
