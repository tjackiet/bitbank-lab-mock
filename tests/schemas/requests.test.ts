import { describe, expect, it } from "vitest";
import {
  ActiveOrdersQuerySchema,
  CreateOrderRequestSchema,
  TradeHistoryQuerySchema,
} from "../../src/schemas/requests.ts";

/**
 * リクエストスキーマの境界を、ルートを通さずに直接見る。
 *
 * **ルート側のテストと役割が違う。** `tests/routes/active-orders.test.ts` などが見るのは
 * 「どの error code が wire に出るか」で、そちらが wire 上の契約である。ここで見るのは
 * **スキーマが値を受けるか落とすか**という一段手前の判定で、`queryNum` の preprocess が
 * 何を落としているかを、経路の数だけ繰り返さずに 1 箇所で固定する。
 *
 * `queryNum` / `queryCount` は export していないので、それらを使う
 * `ActiveOrdersQuerySchema` / `TradeHistoryQuerySchema` 越しに見る。
 */
describe("クエリの数値（queryNum / queryCount）", () => {
  const parse = (query: Record<string, unknown>) =>
    ActiveOrdersQuerySchema.safeParse({ pair: "btc_jpy", ...query });

  it("数値の文字列は受ける", () => {
    const r = parse({ count: "5", since: "1700000000000", end_id: "0" });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.count).toBe(5);
      expect(r.data.since).toBe(1_700_000_000_000);
      // `end_id` は `queryNum` なので 0 も通る（正の整数を要求するのは `count` だけ）。
      expect(r.data.end_id).toBe(0);
    }
  });

  it("未指定は通る（絞り込みは任意）", () => {
    const r = parse({});
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.count).toBeUndefined();
  });

  /**
   * `z.coerce.number()` は `""` を `0` にする。そのまま使うと `?end=` が
   * 「`0` 以下だけを残す」絞り込みになり、`success: 1` で常に空配列を返していた。
   */
  it("空文字は落とす（`0` として扱わない）", () => {
    for (const key of ["count", "from_id", "end_id", "since", "end"]) {
      expect(parse({ [key]: "" }).success, key).toBe(false);
    }
  });

  /**
   * `Number()` は前後の空白を読み飛ばすので、空白だけの値も `0` になって空文字と同じ抜け方をする。
   * `String#trim()` が落とす文字の集合は `Number()` が読み飛ばす集合と同じなので、
   * `trim()` の結果が空なら弾けば過不足なく閉じる——それをここで確かめる。
   */
  it("空白だけの値も落とす", () => {
    for (const v of [" ", "\t", "\n", " ", " \t\n "]) {
      expect(parse({ end: v }).success, JSON.stringify(v)).toBe(false);
    }
  });

  /**
   * 同名のクエリが 2 本来ると値は配列になる。`Number(["1","2"])` は `NaN` なので
   * 結果は落とす側で変わらないが、**要素数を数えずに数値へ強制しない**という姿勢を型で示す。
   * wire 上どの code になるかは `docs/fidelity.md` の「同じ名前で複数来る値」節と
   * `tests/routes/active-orders.test.ts` が持つ。
   */
  it("同名で複数来た値（配列）は落とす", () => {
    expect(parse({ count: ["1", "2"] }).success).toBe(false);
    expect(parse({ since: ["1"] }).success).toBe(false);
    // 1 要素でも、文字列でない時点で落とす。
    expect(parse({ end: 1 }).success).toBe(false);
  });

  it("数にならない値と非有限は落とす", () => {
    for (const v of ["abc", "1e999", "NaN", "Infinity"]) {
      expect(parse({ since: v }).success, v).toBe(false);
    }
  });

  it("`count` は正の整数だけを受ける", () => {
    for (const v of ["0", "-1", "1.5"]) {
      expect(parse({ count: v }).success, v).toBe(false);
    }
    expect(parse({ count: "1" }).success).toBe(true);
  });

  it("`trade_history` の `order` は asc / desc だけを受ける", () => {
    const base = { pair: "btc_jpy" };
    expect(TradeHistoryQuerySchema.safeParse({ ...base, order: "asc" }).success).toBe(true);
    expect(TradeHistoryQuerySchema.safeParse({ ...base, order: "desc" }).success).toBe(true);
    expect(TradeHistoryQuerySchema.safeParse({ ...base, order: "ASC" }).success).toBe(false);
    expect(TradeHistoryQuerySchema.safeParse({ ...base, order: "" }).success).toBe(false);
  });
});

/**
 * 本文側の数値（`bodyDecimal`）はクエリ側と規則が違う。
 *
 * **空文字をここで落としていない**のは、欠落と空文字を `isMissing()` が先に `3000x` で
 * 拾うので、ここへ来ないためである（`src/schemas/requests.ts` の `queryNum` の項）。
 * 規則が違うこと自体を固定しておかないと、片方に寄せる変更が黙って通る。
 */
describe("本文の数値（bodyDecimal）", () => {
  const base = { pair: "btc_jpy", side: "buy", type: "limit" } as const;

  it("数値でも文字列でも受ける", () => {
    expect(
      CreateOrderRequestSchema.safeParse({ ...base, amount: "0.001", price: "5000000" }).success,
    ).toBe(true);
    expect(
      CreateOrderRequestSchema.safeParse({ ...base, amount: 0.001, price: 5_000_000 }).success,
    ).toBe(true);
  });

  it("`amount` は 0 以下を落とす", () => {
    for (const v of ["0", "-1"]) {
      expect(
        CreateOrderRequestSchema.safeParse({ ...base, amount: v, price: "1" }).success,
        v,
      ).toBe(false);
    }
  });

  it("非有限を落とす", () => {
    expect(
      CreateOrderRequestSchema.safeParse({ ...base, amount: "1e999", price: "1" }).success,
    ).toBe(false);
  });

  it("`price` は任意（成行のため）", () => {
    expect(
      CreateOrderRequestSchema.safeParse({ ...base, type: "market", amount: "0.001" }).success,
    ).toBe(true);
  });

  /**
   * `Number()` が数として読めても、数値でも 10 進表記の文字列でもないものは落とす。
   *
   * 改訂前は `z.coerce.number()` に任せていたので、`true` は 1、`"0x10"` は 16、`[0.5]` は 0.5 の
   * 発注になった。対照として各値が `Number()` では有限の数になることを先に確かめる（そうで
   * なければ、改訂前から落ちていた値を並べているだけになる）。
   */
  it.each([
    ["真偽値", true],
    ["16 進", "0x10"],
    ["2 進", "0b11"],
    ["8 進", "0o17"],
    ["要素 1 つの配列", [0.5]],
    ["要素 1 つの配列（文字列）", ["0.5"]],
    ["Date", new Date(1)],
  ])("`Number()` が読めるだけの値は落とす: %s", (_label, v) => {
    expect(Number.isFinite(Number(v)) && Number(v) > 0).toBe(true);
    const amount = CreateOrderRequestSchema.safeParse({ ...base, amount: v, price: "1" });
    expect(amount.success).toBe(false);
    if (!amount.success) expect(amount.error.issues.map((i) => i.path[0])).toEqual(["amount"]);
    const price = CreateOrderRequestSchema.safeParse({ ...base, amount: "1", price: v });
    expect(price.success).toBe(false);
    if (!price.success) expect(price.error.issues.map((i) => i.path[0])).toEqual(["price"]);
  });

  it.each([
    ["小数点から始まる", ".5", 0.5],
    ["小数点で終わる", "5.", 5],
    ["指数", "1e-3", 0.001],
    ["指数（大文字・符号つき）", "2.5E+2", 250],
    ["正の符号", "+0.25", 0.25],
    ["前後の空白", " 0.25\n", 0.25],
  ])("10 進表記の文字列は受ける: %s", (_label, v, expected) => {
    // 倍精度を通さないよう、値は 10 進の表記のまま（前後の空白だけ除いて）渡す。
    const r = CreateOrderRequestSchema.safeParse({ ...base, amount: v, price: v });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.amount).toEqual({ text: v.trim(), fromNumber: false });
      expect(r.data.price).toEqual({ text: v.trim(), fromNumber: false });
      expect(Number(r.data.amount.text)).toBe(expected);
    }
  });

  /** 数値で送られた印を付けて渡す。桁へ寄せるのは数値で送られた値だけ（fitToDigits()）。 */
  it("数値は最短の 10 進の表記にして渡す", () => {
    const r = CreateOrderRequestSchema.safeParse({ ...base, amount: 0.1 + 0.2, price: 5_000_000 });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.amount).toEqual({ text: "0.30000000000000004", fromNumber: true });
      expect(r.data.price).toEqual({ text: "5000000", fromNumber: true });
    }
  });

  it("数値で送られた印を本文から付けさせない", () => {
    const forged = { text: "0.30000000000000004", fromNumber: true };
    const r = CreateOrderRequestSchema.safeParse({ ...base, amount: forged, price: "1" });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues.map((i) => i.path[0])).toEqual(["amount"]);
  });

  it.each([
    ["空白だけ", "  "],
    ["数字の間の空白", "1 000"],
    ["桁区切り", "1,000"],
    ["符号だけ", "-"],
    ["小数点だけ", "."],
    ["指数だけ", "e5"],
    ["Infinity", "Infinity"],
    ["NaN", "NaN"],
  ])("10 進表記でない文字列は落とす: %s", (_label, v) => {
    expect(CreateOrderRequestSchema.safeParse({ ...base, amount: v, price: "1" }).success).toBe(
      false,
    );
    expect(CreateOrderRequestSchema.safeParse({ ...base, amount: "1", price: v }).success).toBe(
      false,
    );
  });

  /**
   * 長い数字列の判定が、桁数の 2 乗の時間にならない。
   *
   * `\d+\.?\d*` のように 2 つの `\d` が同じ数字列を取り合う形だと、末尾で不一致になる入力の
   * 判定が 2 乗になる（実測: 2 万桁で 220 ms、20 万桁なら 20 秒を超える）。同期の処理なので、
   * その間ほかの要求が待たされる。上限は実測（1 ms 未満）から十分離して置く。
   */
  it("長い数字列でも判定が詰まらない", () => {
    const digits = "1".repeat(200_000);
    const started = performance.now();
    for (const v of [`${digits}x`, `${digits}.${digits}x`, `1e${digits}x`]) {
      expect(CreateOrderRequestSchema.safeParse({ ...base, amount: v, price: v }).success).toBe(
        false,
      );
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  // 成行に `price: null` / `price: ""` を添える形は改訂前から通っていた（`price` は使わない）。
  // 指値ではこの 2 つは欠落としてルートが先に `30012` で断るので、スキーマには届かない。
  it.each([
    ["null", null],
    ["空文字", ""],
  ])("`price` の %s は未指定として扱う", (_label, v) => {
    const r = CreateOrderRequestSchema.safeParse({
      ...base,
      type: "market",
      amount: "0.001",
      price: v,
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.price).toBeUndefined();
  });
});
