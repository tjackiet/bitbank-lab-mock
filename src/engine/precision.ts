export type PairPrecision = {
  amountDigits: number;
  priceDigits: number;
};

/** GET /spot/pairs の btc_jpy の amount_digits / price_digits と揃える。 */
export const BTC_JPY_PRECISION: PairPrecision = {
  amountDigits: 4,
  priceDigits: 0,
};

const PAIR_PRECISION: Record<string, PairPrecision> = {
  btc_jpy: BTC_JPY_PRECISION,
};

/** 未登録ペアは btc_jpy の桁を仮置きする。継承値を拾わないよう自分のキーだけを見る。 */
export function precisionOf(pair: string): PairPrecision {
  return Object.hasOwn(PAIR_PRECISION, pair) ? PAIR_PRECISION[pair] : BTC_JPY_PRECISION;
}

const DIGIT_FIT_EPS = 1e-8;

/** スケール後が 2^26 を超えると 1 ulp が DIGIT_FIT_EPS を上回るので、大きさに比例した幅も足す。 */
const DIGIT_FIT_REL = 2 ** -50;

export function fitsDigits(n: number, digits: number): boolean {
  if (!Number.isFinite(n)) return false;
  const factor = 10 ** digits;
  const scaled = n * factor;
  // 許容幅は 0 の近くで最小単位に満たない値まで通すので、0 へ丸まる 0 でない値は受け付けない。
  if (n !== 0 && Math.round(scaled) === 0) return false;
  const tolerance = Math.max(DIGIT_FIT_EPS, Math.abs(scaled) * DIGIT_FIT_REL);
  return Math.abs(scaled - Math.round(scaled)) < tolerance;
}

export function formatAmount(pair: string, n: number): string {
  return n.toFixed(precisionOf(pair).amountDigits);
}

export function formatPrice(pair: string, n: number): string {
  return n.toFixed(precisionOf(pair).priceDigits);
}

/** `\d+\.?\d*` にしない。小数点の無い長い数字列で、判定が桁数の 2 乗の時間になる。 */
const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Number() は使わない。true や [0.5]、"0x10"、"" まで数として読んでしまう。 */
export function parseDecimalNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && DECIMAL_NUMBER.test(v.trim())) return Number(v);
  return Number.NaN;
}
