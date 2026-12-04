import {
  type Decimal,
  decimalFromUnitsOf,
  formatUnitsOf,
  fromUnits,
  parseDecimalParts,
  partsToUnits,
  roundToUnitsOf,
} from "./decimal.ts";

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

/** /_control/reset と v3 からの移行で残高を寄せる桁。jpy の 8 は btc_jpy の価格と数量の桁と手数料率の桁の和。 */
const BALANCE_DIGITS: Record<string, number> = { jpy: 8 };
const DEFAULT_BALANCE_DIGITS = 10;

export function balanceDigitsOf(asset: string): number {
  return Object.hasOwn(BALANCE_DIGITS, asset) ? BALANCE_DIGITS[asset] : DEFAULT_BALANCE_DIGITS;
}

const DIGIT_FIT_EPS = 1e-8;

/** 大きな値では倍精度で送られた数の 1 ulp が DIGIT_FIT_EPS を上回るので、大きさに比例した幅も足す。 */
const DIGIT_FIT_REL = 2 ** -50;

/**
 * 小数 digits 桁の格子点から許容幅の内にある値を、最も近い格子点へ寄せて返す。外れていれば null。
 * 許容幅は 0 の近くで最小単位に満たない値まで通すので、0 へ丸まる 0 でない値は受け付けない。
 */
export function snapToDigits(text: string, digits: number): Decimal | null {
  const parts = parseDecimalParts(text);
  if (!parts) return null;
  if (parts.digits === "") return "0";
  const shift = parts.point + digits;
  if (shift < 0) return null;
  const frac = parts.digits.slice(shift);
  const units = partsToUnits(parts, digits);
  if (frac === "") return decimalFromUnitsOf(units, digits);
  if (units === 0n) return null;
  const below = Number(`0.${frac.slice(0, 20)}`);
  const distance = frac[0] >= "5" ? 1 - below : below;
  const scaled = Number(`0.${parts.digits.slice(0, 20)}e${shift}`);
  const tolerance = Math.max(DIGIT_FIT_EPS, scaled * DIGIT_FIT_REL);
  return distance < tolerance ? decimalFromUnitsOf(units, digits) : null;
}

/** 表示の桁へは四捨五入する。注文の数量と価格は格子に載っているので、丸めるのは成行の約定価格だけ。 */
export function formatAmount(pair: string, d: Decimal): string {
  const digits = precisionOf(pair).amountDigits;
  return formatUnitsOf(roundToUnitsOf(d, digits), digits);
}

export function formatPrice(pair: string, d: Decimal): string {
  const digits = precisionOf(pair).priceDigits;
  return formatUnitsOf(roundToUnitsOf(d, digits), digits);
}

/** `\d+\.?\d*` にしない。小数点の無い長い数字列で、判定が桁数の 2 乗の時間になる。 */
const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Number() は使わない。true や [0.5]、"0x10"、"" まで数として読んでしまう。 */
export function parseDecimalNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && DECIMAL_NUMBER.test(v.trim())) return Number(v);
  return Number.NaN;
}

/** 送られた 10 進の値。数値で送られた値（fromNumber）だけを、倍精度の誤差を見込んで桁へ寄せる（fitToDigits()）。 */
export type DecimalInput = { text: string; fromNumber: boolean };

/** 数値は最短の 10 進（String(n)）に、文字列は前後の空白を除いて持つ。parseDecimalNumber() と同じ値だけを通す。 */
export function decimalInput(v: unknown): DecimalInput | null {
  if (typeof v === "number") {
    return Number.isFinite(v) ? { text: String(v), fromNumber: true } : null;
  }
  if (typeof v !== "string") return null;
  const text = v.trim();
  return parseDecimalParts(text) ? { text, fromNumber: false } : null;
}

/** 数値か 10 進表記の文字列を、桁へ寄せずに 10 進で読む。小数 18 桁より細かい端数は四捨五入する。読めなければ null。 */
export function decimalFromInput(v: unknown): Decimal | null {
  const input = decimalInput(v);
  const parts = input === null ? null : parseDecimalParts(input.text);
  return parts === null ? null : fromUnits(partsToUnits(parts));
}

/**
 * 送られた値を小数 digits 桁の格子点にして返す。格子点に載らないか、maxUnits を超えれば null。
 * 数値は snapToDigits() で寄せる。文字列は倍精度を通らないので寄せず、格子点に載っているものだけを通す。
 * 上限は寄せる前の値で見る。寄せた後で見ると、数値の 1000000000000000.4 が 1e15 に寄って通る。
 */
export function fitToDigits(input: DecimalInput, digits: number, maxUnits: bigint): Decimal | null {
  const parts = parseDecimalParts(input.text);
  if (!parts) return null;
  // 18 桁で丸めて比べても結果は変わらない。String(n) は有効数字 17 桁までで、上限の近くでは 18 桁より細かい端数を持たない。
  // 文字列で 18 桁より細かい端数を持つ値は、上限をわずかに超えても、次の格子点の検査で外れる。
  if (partsToUnits(parts) > maxUnits) return null;
  if (input.fromNumber) return snapToDigits(input.text, digits);
  if (parts.digits.length > parts.point + digits) return null;
  return decimalFromUnitsOf(partsToUnits(parts, digits), digits);
}
