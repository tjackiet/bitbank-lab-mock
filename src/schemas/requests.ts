import { z } from "zod";

/**
 * 10 進表記の数。符号・小数点・指数は受ける（`"0.001"` / `".5"` / `"1e-3"`）。
 * `0x10` / `0b11` / `0o17`（`Number()` は 16 / 3 / 15 と読む）と `Infinity` は受けない。
 *
 * **小数部へは小数点を通ってしか入れない形にする**（`\d+(?:\.\d*)?`）。`\d+\.?\d*` と書くと
 * 小数点の無い数字列を 2 つの `\d` がどこで分けても読めるので、末尾で不一致になる長い入力
 * （数字 2 万桁 + `x`）の判定が桁数の 2 乗の時間になり、その間ほかの要求が待たされる。
 */
const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * 本文の数値（`amount` / `price`）。**数値か、10 進表記の文字列だけを読む。**
 *
 * 改訂前は `z.coerce.number()` に任せていたので、`Number()` が数として読めるものは何でも
 * 通った——`amount: true` は 1、`amount: "0x10"` は 16、`amount: [0.5]` は 0.5 の発注になった。
 * 公式の型は string で（`rest-api.md` の発注パラメータ表）、真偽値や配列を数として受ける根拠は
 * 無い。**利用側の型の取り違えを、成功した発注として隠していた**（`docs/fidelity.md` の
 * 「パラメータの型強制」節）。
 *
 * 文字列の前後の空白は `Number()` と同じく読み飛ばす（改訂前から通っていた形で、実 API が
 * どう扱うかは測っていない）。読めない値は `NaN` にして落とし、フィールドごとのコード
 * （`amount` → `40001`、`price` → `40020`）は呼び出し側が issue の経路から引く。
 */
function parseBodyNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && DECIMAL_NUMBER.test(v.trim())) return Number(v);
  return Number.NaN;
}
const numStr = z.preprocess(parseBodyNumber, z.number().finite());
/**
 * 任意の `price`。`null` と空文字は**未指定**として扱う（`isMissing()` と同じ線引き）。
 * 成行で `price: null` / `price: ""` を添える利用側は改訂前から通っており、`price` は成行では
 * 使わないので、そのまま通す。指値ではこの 2 つは欠落として先に `30012` で断られる。
 */
const optionalPrice = z.preprocess(
  (v) => (v === null || v === "" ? undefined : v),
  numStr.optional(),
);
const idValue = z.union([z.number(), z.string().min(1)]);

/**
 * クエリの数値。**空文字を「未指定」や `0` として扱わない。**
 *
 * `z.coerce.number()` は `""` を `0` にするので、そのまま使うと `?end=` が
 * 「`0` 以下だけを残す」絞り込みになり、**`success: 1` で常に空配列**を返していた。
 * 実 API は空文字をパラメータごとの専用コードで弾く（実測 2026-09-16、`btc_jpy`）。
 *
 * | 要求 | 実 API | 旧モック |
 * | --- | --- | --- |
 * | `active_orders?count=` | `40006` | `20003` |
 * | `active_orders?end=` | `40007` | `success: 1` で 0 件 |
 * | `trade_history?since=` | `40022` | `success: 1` で素通り |
 *
 * 実 API で実測したのは空文字だが、空白だけの値も同じ扱いにする（`Number()` から見て
 * 空文字と区別が付かないため。実 API 側の実測はしていない）。
 *
 * coerce の前に落として `finite()` で弾く。落とすのは**空文字だけでは足りない**。
 * `Number()` は前後の空白を読み飛ばすので `" "` / `"\t"` / `"\n"` / `"\u00a0"` も `0` になり、
 * 空文字と同じ抜け方をする（`?end=%20` が `success: 1` で 0 件を返していた）。
 * `String#trim()` が落とす文字の集合は `Number()` が読み飛ばす集合と同じなので、
 * `trim()` の結果が空なら弾けば過不足なく閉じる。
 *
 * 文字列以外も落とす。同名クエリが 2 本来ると値は配列になり、`Number(["1","2"])` は
 * `NaN` なので結果は変わらないが、**要素数を数えずに数値へ強制しない**という
 * 姿勢を型で示す（docs/fidelity.md の「同じ名前で複数来る値」）。
 *
 * 本文側の `numStr` は別に持つ（欠落は `isMissing()` が先に `3000x` で拾うため、
 * 必須の値の空文字はそちらへ来ない）。
 */
const queryNum = z.preprocess(
  (v) => (typeof v !== "string" || v.trim() === "" ? Number.NaN : v),
  z.coerce.number().finite(),
);
/**
 * `count`。正の整数で、**大きさは問わない**（`active_orders` に上限は無く、`trade_history` は
 * 1000 へ切り詰める。`docs/fidelity.md` の各「絞り込み」節）。
 *
 * zod 4 の `.int()` は安全な整数の範囲も同時に求めるので使わない。使うと `count=1e20` のような
 * 大きな値が、zod 3 のころと違って `40006` で断られるようになる（挙動を変えないため）。
 */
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
