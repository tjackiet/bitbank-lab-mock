/** 状態に置く数量・価格・残高。指数表記を使わず、末尾と先頭に余分な 0 を持たない 10 進の文字列（"0.001"、"5000000"）。 */
export type Decimal = string;

/** 計算は 10^18 倍した bigint で行う。状態の値はこれより細かい桁を持たない。 */
export const DECIMAL_SCALE = 18;

/** 1 を表す内部の整数。 */
export const ONE = 10n ** BigInt(DECIMAL_SCALE);

export const ZERO: Decimal = "0";

/** 状態ファイルが持つ形。末尾の 0（"0.0010"）は読むが、指数表記と小数 19 桁以上は読まない。 */
const PLAIN_DECIMAL = /^(-?)(\d+)(?:\.(\d{1,18}))?$/;

export function isPlainDecimal(text: string): boolean {
  return PLAIN_DECIMAL.test(text);
}

export function toUnits(d: Decimal): bigint {
  const m = PLAIN_DECIMAL.exec(d);
  if (!m) throw new Error(`not a decimal: ${JSON.stringify(d)}`);
  const [, sign, int, frac = ""] = m;
  const units = BigInt(int + frac.padEnd(DECIMAL_SCALE, "0"));
  return sign === "-" ? -units : units;
}

/** 遷移関数の入力のように形を保証できない値に使う。 */
export function tryUnits(d: Decimal): bigint | null {
  return PLAIN_DECIMAL.test(d) ? toUnits(d) : null;
}

export function fromUnits(units: bigint): Decimal {
  const negative = units < 0n;
  const text = (negative ? -units : units).toString().padStart(DECIMAL_SCALE + 1, "0");
  const int = text.slice(0, -DECIMAL_SCALE);
  let end = text.length;
  while (end > int.length && text[end - 1] === "0") end--;
  const body = end > int.length ? `${int}.${text.slice(int.length, end)}` : int;
  return negative ? `-${body}` : body;
}

export function normalizeDecimal(d: Decimal): Decimal {
  return fromUnits(toUnits(d));
}

/** 0 から遠ざかる向きの四捨五入で割る。 */
export function divRound(n: bigint, d: bigint): bigint {
  const q = n / d;
  const r = n % d;
  if (r === 0n) return q;
  const twice = (r < 0n ? -r : r) * 2n;
  if (twice < (d < 0n ? -d : d)) return q;
  return n < 0n !== d < 0n ? q - 1n : q + 1n;
}

/** 積が 18 桁より細かい端数を持つときだけ四捨五入する。 */
export function mulUnits(a: bigint, b: bigint): bigint {
  return divRound(a * b, ONE);
}

export function add(a: Decimal, b: Decimal): Decimal {
  return fromUnits(toUnits(a) + toUnits(b));
}

export function sub(a: Decimal, b: Decimal): Decimal {
  return fromUnits(toUnits(a) - toUnits(b));
}

export function mul(a: Decimal, b: Decimal): Decimal {
  return fromUnits(mulUnits(toUnits(a), toUnits(b)));
}

export function cmp(a: Decimal, b: Decimal): number {
  const d = toUnits(a) - toUnits(b);
  return d === 0n ? 0 : d < 0n ? -1 : 1;
}

/** 小数部の桁数。"0.0012" なら 4、"5000000" なら 0。 */
export function decimalPlaces(d: Decimal): number {
  const point = d.indexOf(".");
  return point === -1 ? 0 : d.length - point - 1;
}

/** 0 から遠ざかる向きの四捨五入で、小数 digits 桁の最小単位の個数にする。 */
export function roundToUnitsOf(d: Decimal, digits: number): bigint {
  return divRound(toUnits(d), 10n ** BigInt(DECIMAL_SCALE - digits));
}

/** 0 の向きへ切り捨てて、小数 digits 桁の最小単位の個数にする。 */
export function truncateToUnitsOf(d: Decimal, digits: number): bigint {
  return toUnits(d) / 10n ** BigInt(DECIMAL_SCALE - digits);
}

/** a / b を小数 digits 桁へ四捨五入した、最小単位の個数。 */
export function divToUnitsOf(a: Decimal, b: Decimal, digits: number): bigint {
  return divRound(toUnits(a) * 10n ** BigInt(digits), toUnits(b));
}

export function decimalFromUnitsOf(units: bigint, digits: number): Decimal {
  return fromUnits(units * 10n ** BigInt(DECIMAL_SCALE - digits));
}

/** 0 から遠ざかる向きの四捨五入で、小数 digits 桁にする。18 桁より細かい digits は 18 桁として扱う。 */
export function roundDecimal(d: Decimal, digits: number): Decimal {
  const capped = Math.min(digits, DECIMAL_SCALE);
  return decimalFromUnitsOf(roundToUnitsOf(d, capped), capped);
}

/** 負値もそのまま出す。不変量の違反を表示で隠さない。 */
export function formatUnitsOf(units: bigint, digits: number): string {
  const sign = units < 0n ? "-" : "";
  const abs = (units < 0n ? -units : units).toString();
  if (digits === 0) return sign + abs;
  const padded = abs.padStart(digits + 1, "0");
  const cut = padded.length - digits;
  return `${sign}${padded.slice(0, cut)}.${padded.slice(cut)}`;
}

/** 値 = 符号 × 0.digits × 10^point。digits は先頭と末尾に 0 を持たず、0 なら空文字。 */
export type DecimalParts = { negative: boolean; digits: string; point: number };

/** `\d+\.?\d*` にしない。小数点の無い長い数字列で、判定が桁数の 2 乗の時間になる。 */
const DECIMAL_TEXT = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

/**
 * 10 進表記（符号、小数点、指数を含む）を倍精度を通さずに読む。倍精度で有限にならない大きさは読まない。
 * 0 の並びは正規表現でなく走査で除く。`/0+$/` は 0 の長い並びで桁数の 2 乗の時間になる。
 */
export function parseDecimalParts(text: string): DecimalParts | null {
  const m = DECIMAL_TEXT.exec(text);
  if (!m || !Number.isFinite(Number(text))) return null;
  const [, sign, intA, fracA, fracB, exp] = m;
  const int = intA ?? "";
  const all = int + (fracA ?? fracB ?? "");
  let start = 0;
  while (start < all.length && all[start] === "0") start++;
  if (start === all.length) return { negative: false, digits: "", point: 0 };
  let end = all.length;
  while (all[end - 1] === "0") end--;
  return {
    negative: sign === "-",
    digits: all.slice(start, end),
    point: int.length - start + Number(exp ?? 0),
  };
}

/** 10^scale 倍して、0 から遠ざかる向きの四捨五入で整数にする。 */
export function partsToUnits(p: DecimalParts, scale: number = DECIMAL_SCALE): bigint {
  if (p.digits === "") return 0n;
  const shift = p.point + scale;
  let units: bigint;
  let roundUp: boolean;
  if (shift <= 0) {
    units = 0n;
    roundUp = shift === 0 && p.digits[0] >= "5";
  } else if (shift >= p.digits.length) {
    units = BigInt(p.digits + "0".repeat(shift - p.digits.length));
    roundUp = false;
  } else {
    units = BigInt(p.digits.slice(0, shift));
    roundUp = p.digits[shift] >= "5";
  }
  if (roundUp) units += 1n;
  return p.negative ? -units : units;
}

/** 倍精度の値を、それを表す最短の 10 進（String(n)）として読む。18 桁より細かい端数は四捨五入する。 */
export function decimalFromNumber(n: number): Decimal {
  const parts = parseDecimalParts(String(n));
  if (!parts) throw new Error(`not a finite number: ${n}`);
  return fromUnits(partsToUnits(parts));
}

export function unitsFromNumber(n: number): bigint {
  return toUnits(decimalFromNumber(n));
}
