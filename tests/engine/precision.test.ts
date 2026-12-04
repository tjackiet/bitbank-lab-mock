import { describe, expect, it } from "vitest";
import {
  balanceDigitsOf,
  decimalInput,
  fitToDigits,
  formatAmount,
  formatPrice,
  parseDecimalNumber,
  precisionOf,
  snapToDigits,
} from "../../src/engine/precision.ts";
import { MAX_QUANTITY_UNITS } from "../../src/engine/transitions.ts";

/** 数値は JSON の数値として届いた値と同じ道を通す（最短の 10 進にしてから寄せる）。文字列はその 10 進のまま寄せる。 */
function snap(v: number | string, digits: number): string | null {
  return snapToDigits(typeof v === "number" ? String(v) : v, digits);
}

/** JSON で届いた値と同じ道を通す（decimalInput() で読み、fitToDigits() で桁にする）。 */
function fitInput(v: unknown, digits: number): string | null {
  const input = decimalInput(v);
  return input === null ? null : fitToDigits(input, digits, MAX_QUANTITY_UNITS);
}

describe("pair precision", () => {
  it("uses 4 amount digits and 0 price digits for btc_jpy", () => {
    expect(precisionOf("btc_jpy")).toEqual({ amountDigits: 4, priceDigits: 0 });
  });

  // ペア名は state ファイル由来でもあるので、Object.prototype が持つ名前で引かれ得る。
  // 素の `[pair] ?? 既定` だと継承値（関数）が返り、桁として使われて出力が壊れる。
  it("falls back to the default digits for a pair named like an Object.prototype key", () => {
    expect(precisionOf("constructor")).toEqual({ amountDigits: 4, priceDigits: 0 });
    expect(formatAmount("constructor", "0.001")).toBe("0.0010");
  });

  it("uses 8 balance digits for jpy and 10 for other assets", () => {
    expect(balanceDigitsOf("jpy")).toBe(8);
    expect(balanceDigitsOf("btc")).toBe(10);
    expect(balanceDigitsOf("constructor")).toBe(10);
  });

  it("formats amounts and prices to fixed decimals, rounding half up", () => {
    expect(formatAmount("btc_jpy", "0.001")).toBe("0.0010");
    expect(formatPrice("btc_jpy", "5000000.4")).toBe("5000000");
    expect(formatPrice("btc_jpy", "5000000.5")).toBe("5000001");
    expect(formatAmount("btc_jpy", "0")).toBe("0.0000");
  });
});

describe("snapToDigits", () => {
  it("returns values that fit the digits as they are", () => {
    expect(snap(0.001, 4)).toBe("0.001");
    expect(snap(5_000_000, 0)).toBe("5000000");
    expect(snap("0.0010", 4)).toBe("0.001");
    expect(snap("1e-3", 4)).toBe("0.001");
    expect(snap(0, 4)).toBe("0");
  });

  it("rejects values with a digit beyond the grid", () => {
    expect(snap(0.00001, 4)).toBeNull();
    expect(snap(5_000_000.1, 0)).toBeNull();
    expect(snap("0.0010001", 4)).toBeNull();
  });

  /** 許容幅の内で格子から外れた値（倍精度の誤差など）は、最も近い格子点へ寄せる。 */
  it("snaps values within the tolerance to the nearest grid point", () => {
    expect(snap(0.1 + 0.2, 4)).toBe("0.3");
    expect(snap("0.30000000000000004", 4)).toBe("0.3");
    expect(snap("49.999999999", 0)).toBe("50");
    expect(snap(0.001 + 1e-14, 4)).toBe("0.001");
    expect(snap("-0.30000000000000004", 4)).toBe("-0.3");
  });

  /** 許容幅は 1e-8（最小単位で数えて）で、その外は寄せない。 */
  it("holds both sides of the tolerance", () => {
    expect(snap("0.000100000000999", 4)).toBe("0.0001");
    expect(snap("0.000100000001", 4)).toBeNull();
    expect(snap("0.000099999999001", 4)).toBe("0.0001");
  });

  /** 大きな値では許容幅が値の大きさ（2^-50 倍）に比例する。格子に載った値は大きさに依らず通す。 */
  it("accepts 4-digit amounts of any size and still rejects a 5th digit", () => {
    expect(snap(9988.8399, 4)).toBe("9988.8399");
    expect(snap(123456789.1234, 4)).toBe("123456789.1234");
    expect(snap(9988.83995, 4)).toBeNull();
    expect(snap("123456789.12345", 4)).toBeNull();
    expect(snap("100000000000.00005", 4)).toBe("100000000000.0001");
  });

  /** 0 でないのに最小単位の 0 個ぶんへ丸まる値は受け付けない（0 も格子点なので、許容幅が通してしまう）。 */
  it("rejects non-zero values that round to zero units", () => {
    expect(snap(5e-13, 4)).toBeNull();
    expect(snap(-5e-13, 4)).toBeNull();
    expect(snap(5e-9, 0)).toBeNull();
    expect(snap(Number.MIN_VALUE, 4)).toBeNull();
    expect(snap("0.00004", 4)).toBeNull();
    expect(snap(0.0001, 4)).toBe("0.0001");
    expect(snap(1, 0)).toBe("1");
  });

  it("returns null for text that is not a decimal", () => {
    expect(snapToDigits("abc", 4)).toBeNull();
    expect(snapToDigits("1e400", 4)).toBeNull();
  });
});

describe("fitToDigits", () => {
  /** 数値は倍精度の誤差を見込んで寄せる（snapToDigits()）。 */
  it("snaps numbers within the tolerance", () => {
    expect(fitInput(0.1 + 0.2, 4)).toBe("0.3");
    expect(fitInput(49.999999999, 0)).toBe("50");
    expect(fitInput(5_000_000.1, 0)).toBeNull();
  });

  /** 文字列は倍精度を通らないので寄せない。格子点に載っている値だけを、そのまま通す。 */
  it("accepts strings only on the grid", () => {
    expect(fitInput("0.0010", 4)).toBe("0.001");
    expect(fitInput("1e-3", 4)).toBe("0.001");
    expect(fitInput("5000000", 0)).toBe("5000000");
    expect(fitInput("0", 4)).toBe("0");
    expect(fitInput("-0.3", 4)).toBe("-0.3");
    expect(fitInput("0.30000000000000004", 4)).toBeNull();
    expect(fitInput("49.999999999", 0)).toBeNull();
    expect(fitInput("0.000100000000999", 4)).toBeNull();
    expect(fitInput("1000000000000.00001", 4)).toBeNull();
    expect(fitInput("10000000.000000001", 8)).toBeNull();
    expect(fitInput("0.00004", 4)).toBeNull();
  });

  /** 上限は寄せる前の値で見る。寄せた後で見ると、上限をわずかに超える数値が上限に寄って通る。 */
  it("checks the limit before snapping", () => {
    expect(fitInput(1e15, 0)).toBe("1000000000000000");
    expect(fitInput("1000000000000000", 0)).toBe("1000000000000000");
    expect(fitInput("1000000000000000.0000", 4)).toBe("1000000000000000");
    expect(fitInput(1_000_000_000_000_000.4, 0)).toBeNull();
    expect(snapToDigits(String(1_000_000_000_000_000.4), 0)).toBe("1000000000000000");
    expect(fitInput("1000000000000000.49", 0)).toBeNull();
    expect(fitInput("1000000000000000.000000004", 8)).toBeNull();
    expect(fitInput("1000000000000000.0000000000000000001", 18)).toBeNull();
    expect(fitInput(1e21, 0)).toBeNull();
    expect(fitInput("1e+21", 0)).toBeNull();
  });
});

describe("decimalInput", () => {
  it("passes finite numbers as their shortest decimal", () => {
    expect(decimalInput(0.001)).toEqual({ text: "0.001", fromNumber: true });
    expect(decimalInput(1e21)).toEqual({ text: "1e+21", fromNumber: true });
    expect(decimalInput(Number.NaN)).toBeNull();
    expect(decimalInput(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("passes decimal strings trimmed and refuses everything parseDecimalNumber refuses", () => {
    expect(decimalInput(" 0.5 ")).toEqual({ text: "0.5", fromNumber: false });
    expect(decimalInput("+1E-3")).toEqual({ text: "+1E-3", fromNumber: false });
    for (const v of ["", "abc", "0x10", "1e400", true, [0.5], null, undefined]) {
      expect(decimalInput(v)).toBeNull();
      if (v !== "1e400") expect(parseDecimalNumber(v)).toBeNaN();
    }
  });

  /** 本文のオブジェクトは数値で送られた印として扱わない。 */
  it("refuses objects shaped like its own result", () => {
    expect(decimalInput({ text: "1", fromNumber: true })).toBeNull();
  });
});
