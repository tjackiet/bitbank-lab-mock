/**
 * 10 進の金額を **bigint の固定小数**で正確に扱う、テスト専用の小さな道具。
 *
 * 取得系の応答（`src/routes/format.ts`）の期待値を、実装の関数を使わずに組み立てるために置く。
 * 実装は数量・価格を倍精度で持ち、応答の文字列だけを桁に揃える。期待値まで倍精度で作ると、
 * 実装と同じずれを期待値も持ってしまい、ずれが表に出ても通る。ここでは**すべての値を
 * `10^-SCALE` 単位の整数**にして、足し算・掛け算を丸めずに行う。
 *
 * `SCALE = 12` は、価格（0 桁）× 数量（4 桁）× 手数料率（`0.0012` の 4 桁）= 8 桁に余裕を
 * 持たせた値。これより細かい値を作る操作は無いので、`mul()` は割り切れなければ投げる
 * （黙って丸めると、この道具自身がずれの出どころになる）。
 */

export const SCALE = 12;
const ONE = 10n ** BigInt(SCALE);

/** `10^-SCALE` 単位の整数。`1n` は `0.000000000001`。 */
export type Units = bigint;

/** 10 進の文字列（`"-12.3400"` / `"5000000"`）を `Units` にする。桁が多すぎれば投げる。 */
export function parseDec(s: string): Units {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`10 進の文字列ではない: ${JSON.stringify(s)}`);
  const [, sign, int, frac = ""] = m;
  if (frac.length > SCALE) throw new Error(`小数が ${SCALE} 桁を超える: ${s}`);
  const units = BigInt(int + frac.padEnd(SCALE, "0"));
  return sign === "-" ? -units : units;
}

/** 整数 `n` と小数の桁 `digits` から `Units` を作る（`fromScaled(123n, 4)` は `0.0123`）。 */
export function fromScaled(n: bigint, digits: number): Units {
  return n * 10n ** BigInt(SCALE - digits);
}

/** 割り切れる掛け算。割り切れなければ投げる（`SCALE` が足りないという意味なので）。 */
export function mul(a: Units, b: Units): Units {
  const p = a * b;
  if (p % ONE !== 0n) throw new Error(`SCALE ${SCALE} 桁で表せない積: ${a} × ${b}`);
  return p / ONE;
}

/** `digits` 桁より下を **0 方向へ**切り捨てる。 */
export function truncTo(u: Units, digits: number): Units {
  const step = 10n ** BigInt(SCALE - digits);
  // bigint の除算は 0 方向へ切り捨てる。
  return (u / step) * step;
}

/**
 * 有理数 `num / den`（どちらも `Units` で表した量の比）を、`digits` 桁へ**四捨五入**した
 * `Units` を返す。`num` と `den` は非負。ちょうど半分は大きい側へ倒す。
 */
export function divRoundHalfUp(num: Units, den: Units, digits: number): Units {
  if (num < 0n || den <= 0n) throw new Error("divRoundHalfUp は非負の比だけを扱う");
  const scale = 10n ** BigInt(digits);
  // q = num / den × 10^digits を整数へ四捨五入: floor((2 num 10^d + den) / (2 den))
  const q = (2n * num * scale + den) / (2n * den);
  return fromScaled(q, digits);
}

/** 比 `num / den` を `digits` 桁へ丸めるとき、ちょうど半分に当たるか。 */
export function isExactHalf(num: Units, den: Units, digits: number): boolean {
  const scale = 10n ** BigInt(digits);
  return (2n * num * scale) % (2n * den) === den;
}

/** 比 `num / den` を `digits` 桁へ切り捨てた `Units`（非負のみ）。 */
export function divFloor(num: Units, den: Units, digits: number): Units {
  if (num < 0n || den <= 0n) throw new Error("divFloor は非負の比だけを扱う");
  const scale = 10n ** BigInt(digits);
  return fromScaled((num * scale) / den, digits);
}

/**
 * `Units` を `digits` 桁の固定桁文字列にする。`digits` より下に値が残っていれば投げる
 * （丸めは呼び出し側が `truncTo` / `divRoundHalfUp` で明示する）。
 */
export function formatDec(u: Units, digits: number): string {
  const step = 10n ** BigInt(SCALE - digits);
  if (u % step !== 0n) throw new Error(`${digits} 桁に収まらない: ${u}`);
  const scaled = u / step;
  const sign = scaled < 0n ? "-" : "";
  const abs = (scaled < 0n ? -scaled : scaled).toString();
  if (digits === 0) return sign + abs;
  const padded = abs.padStart(digits + 1, "0");
  return `${sign}${padded.slice(0, -digits)}.${padded.slice(-digits)}`;
}

/**
 * 倍精度の値が正確な値にどれだけ近いか。状態（`GET /_control/state`）の数値は倍精度なので、
 * 正確な値とは**許容幅つき**でしか比べられない。幅は「倍精度の和を数十回重ねた誤差」より
 * 十分大きく、「表示桁の 1 単位（数量 `1e-4`）」より十分小さい値にしてある。
 */
export function closeTo(actual: number, expected: Units): boolean {
  const e = Number(expected) / Number(ONE);
  return Math.abs(actual - e) <= 1e-9 * Math.max(1, Math.abs(e));
}

/** `Units` を倍精度へ（表示用。比較には使わない）。 */
export function toNumber(u: Units): number {
  return Number(u) / Number(ONE);
}
