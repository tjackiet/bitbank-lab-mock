import { describe, expect, it } from "vitest";
import {
  add,
  cmp,
  DECIMAL_SCALE,
  decimalFromNumber,
  decimalPlaces,
  divRound,
  divToUnitsOf,
  formatUnitsOf,
  fromUnits,
  isPlainDecimal,
  mul,
  mulUnits,
  normalizeDecimal,
  parseDecimalParts,
  partsToUnits,
  roundDecimal,
  roundToUnitsOf,
  sub,
  toUnits,
  truncateToUnitsOf,
  tryUnits,
  unitsFromNumber,
} from "../../src/engine/decimal.ts";

describe("正規形", () => {
  it("末尾と先頭の余分な 0 を落とし、指数表記を使わない", () => {
    expect(normalizeDecimal("0.0010")).toBe("0.001");
    expect(normalizeDecimal("005000000")).toBe("5000000");
    expect(normalizeDecimal("1.000")).toBe("1");
    expect(normalizeDecimal("-0.000")).toBe("0");
    expect(normalizeDecimal("-1.50")).toBe("-1.5");
    expect(fromUnits(10n ** 40n)).toBe(`1${"0".repeat(22)}`);
    expect(fromUnits(1n)).toBe("0.000000000000000001");
  });

  it("状態ファイルの形は小数 18 桁までで、指数表記と符号 + を読まない", () => {
    expect(isPlainDecimal("0.000000000000000001")).toBe(true);
    expect(isPlainDecimal("0.0000000000000000001")).toBe(false);
    expect(isPlainDecimal("1e6")).toBe(false);
    expect(isPlainDecimal("+1")).toBe(false);
    expect(isPlainDecimal(".5")).toBe(false);
    expect(isPlainDecimal("")).toBe(false);
    expect(() => toUnits("1e6")).toThrow(/not a decimal/);
    expect(tryUnits("1e6")).toBeNull();
    expect(tryUnits("1.5")).toBe(15n * 10n ** BigInt(DECIMAL_SCALE - 1));
  });
});

describe("計算", () => {
  it("倍精度で誤差の出る和と差がちょうどになる", () => {
    expect(add("0.1", "0.2")).toBe("0.3");
    expect(sub("0.3", "0.1")).toBe("0.2");
    expect(sub("82.5987", "78.1158")).toBe("4.4829");
    expect(add("999999999999999.875", "0.0001")).toBe("999999999999999.8751");
  });

  it("積は 18 桁より細かい端数だけを 0 から遠ざかる向きへ四捨五入する", () => {
    expect(mul("5000000", "0.001")).toBe("5000");
    expect(mul("4999999", "0.125")).toBe("624999.875");
    expect(mul("624999.875", "0.0012")).toBe("749.99985");
    expect(mul("0.000000001", "0.0000000005")).toBe("0.000000000000000001");
    expect(mul("-0.000000001", "0.0000000005")).toBe("-0.000000000000000001");
    expect(mul("0.000000001", "0.0000000004")).toBe("0");
    expect(mulUnits(3n, 10n ** BigInt(DECIMAL_SCALE))).toBe(3n);
  });

  it("割り算の四捨五入は符号に依らず 0 から遠ざかる", () => {
    expect(divRound(5n, 2n)).toBe(3n);
    expect(divRound(-5n, 2n)).toBe(-3n);
    expect(divRound(5n, -2n)).toBe(-3n);
    expect(divRound(4n, 3n)).toBe(1n);
    expect(divRound(-4n, 3n)).toBe(-1n);
    expect(divRound(6n, 3n)).toBe(2n);
  });

  it("比べる", () => {
    expect(cmp("0.3", "0.30")).toBe(0);
    expect(cmp("0.1", "0.2")).toBe(-1);
    expect(cmp("10", "9.9999")).toBe(1);
  });
});

describe("桁への丸め", () => {
  it("四捨五入と切り捨てで最小単位の個数にする", () => {
    expect(roundToUnitsOf("749.99985", 4)).toBe(7499999n);
    expect(roundToUnitsOf("-0.00005", 4)).toBe(-1n);
    expect(truncateToUnitsOf("4.48299999", 4)).toBe(44829n);
    expect(truncateToUnitsOf("-0.00019", 4)).toBe(-1n);
  });

  it("平均の割り算はちょうど半分を切り上げる", () => {
    expect(divToUnitsOf("2001", "2", 0)).toBe(1001n);
    expect(divToUnitsOf("3000.5", "3", 0)).toBe(1000n);
    expect(divToUnitsOf("2.3", "1000", 4)).toBe(23n);
  });

  it("18 桁より細かい桁への丸めは 18 桁として扱う", () => {
    expect(roundDecimal("0.123456789", 4)).toBe("0.1235");
    expect(roundDecimal("0.000000000000000001", 30)).toBe("0.000000000000000001");
  });

  it("固定桁の文字列にする", () => {
    expect(formatUnitsOf(10n, 4)).toBe("0.0010");
    expect(formatUnitsOf(-5n, 4)).toBe("-0.0005");
    expect(formatUnitsOf(5000000n, 0)).toBe("5000000");
    expect(decimalPlaces("0.0012")).toBe(4);
    expect(decimalPlaces("5000000")).toBe(0);
  });
});

describe("10 進表記の読み取り", () => {
  it("符号・小数点・指数を倍精度を通さずに読む", () => {
    expect(parseDecimalParts("0.30000000000000004")).toEqual({
      negative: false,
      digits: "30000000000000004",
      point: 0,
    });
    expect(parseDecimalParts("-12.5e2")).toEqual({ negative: true, digits: "125", point: 4 });
    expect(parseDecimalParts(".5")).toEqual({ negative: false, digits: "5", point: 0 });
    expect(parseDecimalParts("5.")).toEqual({ negative: false, digits: "5", point: 1 });
    expect(parseDecimalParts("+0.00")).toEqual({ negative: false, digits: "", point: 0 });
    expect(parseDecimalParts("-0")).toEqual({ negative: false, digits: "", point: 0 });
  });

  it("倍精度で有限にならない大きさは読まず、小さすぎる値は 0 に近い値として読む", () => {
    expect(parseDecimalParts("1e400")).toBeNull();
    expect(parseDecimalParts("1e-400")).toEqual({ negative: false, digits: "1", point: -399 });
    expect(partsToUnits(parseDecimalParts("1e-400")!)).toBe(0n);
  });

  it("数として読めない表記は読まない", () => {
    for (const text of ["", " 1", "abc", "0x10", "1e", "1.2.3", "--1", "Infinity"]) {
      expect(parseDecimalParts(text)).toBeNull();
    }
  });

  it("長い 0 の並びも桁数に比例した時間で読む", () => {
    const tiny = `0.${"0".repeat(200_000)}1`;
    expect(parseDecimalParts(tiny)?.point).toBe(-200_000);
    const padded = `1${"0".repeat(200_000)}e-200000`;
    expect(parseDecimalParts(padded)).toEqual({ negative: false, digits: "1", point: 1 });
  });

  it("18 桁より細かい端数は 0 から遠ざかる向きへ四捨五入する", () => {
    expect(partsToUnits(parseDecimalParts("0.0000000000000000005")!)).toBe(1n);
    expect(partsToUnits(parseDecimalParts("0.0000000000000000004")!)).toBe(0n);
    expect(partsToUnits(parseDecimalParts("-0.0000000000000000015")!)).toBe(-2n);
    expect(partsToUnits(parseDecimalParts("0.5")!, 0)).toBe(1n);
    expect(partsToUnits(parseDecimalParts("12.345")!, 1)).toBe(123n);
  });
});

describe("倍精度の値から", () => {
  it("最短の 10 進として読む", () => {
    expect(decimalFromNumber(0.1)).toBe("0.1");
    expect(decimalFromNumber(0.1 + 0.2)).toBe("0.30000000000000004");
    expect(decimalFromNumber(1e21)).toBe(`1${"0".repeat(21)}`);
    expect(decimalFromNumber(1e-7)).toBe("0.0000001");
    expect(decimalFromNumber(-0)).toBe("0");
    expect(decimalFromNumber(1e-20)).toBe("0");
    expect(unitsFromNumber(0.0012)).toBe(12n * 10n ** 14n);
  });

  it("有限でない値は投げる", () => {
    expect(() => decimalFromNumber(Number.NaN)).toThrow(/not a finite number/);
    expect(() => decimalFromNumber(Number.POSITIVE_INFINITY)).toThrow(/not a finite number/);
  });
});
