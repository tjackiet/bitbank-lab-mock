export type PairPrecision = {
  amountDigits: number;
  priceDigits: number;
};

/** Plan A 定数。出典: GET /spot/pairs の amount_digits / price_digits（btc_jpy）。 */
export const BTC_JPY_PRECISION: PairPrecision = {
  amountDigits: 4,
  priceDigits: 0,
};

const PAIR_PRECISION: Record<string, PairPrecision> = {
  btc_jpy: BTC_JPY_PRECISION,
};

/**
 * 未登録ペアは btc_jpy と同じ JPY スポット桁（数量 4・価格 0）を仮置きする。
 *
 * ペア名は state ファイルやリクエスト由来なので、`Object.prototype` が持つ名前で
 * 引かれると素の `[pair] ?? 既定` は継承値を返す。自分のキーだけを見る。
 */
export function precisionOf(pair: string): PairPrecision {
  return Object.hasOwn(PAIR_PRECISION, pair) ? PAIR_PRECISION[pair] : BTC_JPY_PRECISION;
}

/**
 * 桁に載っているかの判定に使う、スケール後の値と整数の差の許容幅（絶対値の側）。
 *
 * **桁の検査は量を格子へ載せる保証ではない**（docs/fidelity.md の不変量 5 の節の末尾）。
 * 量を本当に格子へ量子化するのは Phase 2（整数最小単位への移行）の話。
 */
const DIGIT_FIT_EPS = 1e-8;

/**
 * 同じ許容幅の、スケール後の値に比例する側（`2^-50` = 4〜8 ulp）。
 *
 * **絶対値の幅だけでは、大きな数量で格子に載った値まで断っていた。** スケール後の値が
 * `2^26`（数量 4 桁なら `6710.8864`）を超えると 1 ulp が `1.49e-8` になって `1e-8` を
 * 上回り、10 進で 4 桁の数量でも倍精度では整数から 1 ulp ずれる（`9988.8399 × 1e4 =
 * 99888399.00000001`）。改訂前はこれを桁溢れとして `40001` で断っており、`[6710.8864, 1e4)`
 * の 4 桁の数量の約 1 割、`[1e4, 13421.7728)` の約 2 割が通らなかった（xrp_jpy も同じ 4 桁を
 * 仮置きするので、1 万 XRP ほどの普通の数量で起きる）。10 進の数量を倍精度へ読んでスケール
 * するまでの誤差は 2 ulp ほどなので、その数倍の幅を比例で足す。本当に 5 桁目を持つ数量は
 * スケール後に `0.1` 以上ずれるので、この幅で通ることはない（スケール後が `1e14` を超える
 * 大きさまで）。
 */
const DIGIT_FIT_REL = 2 ** -50;

export function fitsDigits(n: number, digits: number): boolean {
  if (!Number.isFinite(n)) return false;
  const factor = 10 ** digits;
  const scaled = n * factor;
  // 0 でないのに最小単位の 0 個ぶんへ丸まる値は、格子に載っていない。許容幅は格子点の
  // 近くを通すためのもので、**0 の近くでは「最小単位に満たない値」まで通してしまう**
  // （数量 4 桁で `5e-13`、価格 0 桁で `5e-9`。`> 0` の検査は通るので、数量 `"0.0000"` の
  // 注文や約定になっていた。`docs/fidelity.md` の「数量・価格の精度」節）。
  if (n !== 0 && Math.round(scaled) === 0) return false;
  const tolerance = Math.max(DIGIT_FIT_EPS, Math.abs(scaled) * DIGIT_FIT_REL);
  return Math.abs(scaled - Math.round(scaled)) < tolerance;
}

export function formatFixed(n: number, digits: number): string {
  return n.toFixed(digits);
}

export function formatAmount(pair: string, n: number): string {
  return formatFixed(n, precisionOf(pair).amountDigits);
}

export function formatPrice(pair: string, n: number): string {
  return formatFixed(n, precisionOf(pair).priceDigits);
}
