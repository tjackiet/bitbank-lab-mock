import * as fc from "fast-check";
import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { buildState } from "../engine/helpers.ts";
import { fcParams } from "../fc-params.ts";
import { setupBuildTestServer, withTestServer } from "../routes/helpers.ts";
import {
  divRoundHalfUp,
  formatDec,
  fromScaled,
  mul,
  parseDec,
  toPlain,
  truncTo,
  type Units,
} from "./exact-decimal.ts";

/**
 * 数値の正確さ。数量・価格・残高は 10 進の文字列で正確に持つ
 * （`docs/fidelity.md` の「数量・価格の精度」節・「残高の桁」節・「平均約定価格の丸め」節）。
 * 倍精度で計算していればずれが出る形を狙って、応答の文字列が正確な値と一致することを確かめる。
 *
 * - 格子（btc_jpy の数量 `0.0001`）に載った量で部分約定を何十回も重ねる
 * - 大きな数量（`8192` を超えると倍精度の 1 ulp が `1e-12` を超える）と大きな価格
 * - 桁の境界（数量 4 桁・価格 0 桁のちょうど上下）
 * - 残高・ロック額の切り捨て（`docs/fidelity.md` の「残高の桁」節。正確な値を 0 方向へ）
 *
 * 期待値は `exact-decimal.ts` の bigint で計算し、`src/` の関数は使わない。
 */

const START = "2026-01-01T00:00:00.000Z";
const FEE_RATE = parseDec("0.0012");
const ONE = fromScaled(1n, 0);
const AMOUNT_DIGITS = 4;
const PRICE_DIGITS = 0;

type Json = Record<string, unknown>;

async function call(fastify: FastifyInstance, method: "GET" | "POST", url: string, payload?: Json) {
  const res = await fastify.inject({ method, url, payload });
  return { status: res.statusCode, body: res.json() as Json };
}

const amt = (units: bigint) => fromScaled(units, AMOUNT_DIGITS);
const px = (units: bigint) => fromScaled(units, PRICE_DIGITS);

/** 数量の上限（単位数）。`8192` BTC（`81_920_000` 単位）を跨いで `1e8` 単位まで振る。 */
const MAX_UNITS = 100_000_000n;

/** 数量の格子の単位数。境界の値（最小・桁の繰り上がりの前後）と大きい側を混ぜる。 */
const startUnitsArb = fc.oneof(
  fc.constantFrom(2n, 9_999n, 10_000n, 10_001n, 9_999_999n, 10_000_000n, MAX_UNITS),
  fc.bigInt({ min: 2n, max: 100_000n }),
  fc.bigInt({ min: MAX_UNITS - 20_000_000n, max: MAX_UNITS }),
);

/** 価格（円）。0 桁の格子の境界と、大きな価格を混ぜる。 */
const priceArb = fc.oneof(
  fc.constantFrom(1n, 9n, 10n, 9_999_999n, 10_000_000n, 99_999_999n),
  fc.bigInt({ min: 1n, max: 100_000_000n }),
);

describe("格子に載った量の部分約定を重ねても、数量の文字列は正確に合う", () => {
  it("executed_amount / remaining_amount / 約定の合計 / average_price", async () => {
    await fc.assert(
      fc.asyncProperty(
        startUnitsArb,
        priceArb,
        fc.array(fc.tuple(fc.bigInt({ min: 0n, max: 1n << 40n }), fc.nat({ max: 3 })), {
          minLength: 1,
          maxLength: 40,
        }),
        async (startUnits, priceUnits, parts) => {
          const start = amt(startUnits);
          const price = px(priceUnits);
          // 売りの指値なら必要なのは base（btc）だけで、jpy の大きさに依らない。
          await withTestServer(
            buildState({ balances: { jpy: 0, btc: toPlain(start) }, lastTickAt: START }),
            {},
            { controlEnabled: true, fillMode: "manual", clockMode: "virtual" },
            async ({ fastify }) => {
              const placed = await call(fastify, "POST", "/v1/user/spot/order", {
                pair: "btc_jpy",
                side: "sell",
                type: "limit",
                amount: formatDec(start, AMOUNT_DIGITS),
                price: formatDec(price, PRICE_DIGITS),
              });
              expect(placed.body.success, JSON.stringify(placed.body)).toBe(1);
              const id = (placed.body.data as Json).order_id as number;
              expect((placed.body.data as Json).start_amount).toBe(formatDec(start, AMOUNT_DIGITS));
              expect((placed.body.data as Json).price).toBe(formatDec(price, PRICE_DIGITS));

              let executed = 0n;
              let notional = 0n;
              const check = async () => {
                const got = await call(
                  fastify,
                  "GET",
                  `/v1/user/spot/order?pair=btc_jpy&order_id=${id}`,
                );
                const o = got.body.data as Json;
                expect(o.executed_amount, "executed").toBe(formatDec(executed, AMOUNT_DIGITS));
                expect(o.remaining_amount, "remaining").toBe(
                  formatDec(start - executed, AMOUNT_DIGITS),
                );
                // 文字列で比べる（数値で比べると "1000.0" のような桁の誤りが通る）。
                expect(o.average_price, "average").toBe(
                  executed === 0n
                    ? "0"
                    : formatDec(divRoundHalfUp(notional, executed, PRICE_DIGITS), PRICE_DIGITS),
                );
                return o;
              };

              for (const [n, improve] of parts) {
                const remaining = start - executed;
                if (remaining <= amt(1n)) break;
                const units = remaining / amt(1n);
                const fill = amt(1n + (n % (units - 1n)));
                // 売りは指値以上で約定できる。改善幅を変えて平均を価格の格子から外す。
                const at = price + px(BigInt(improve));
                const res = await call(fastify, "POST", `/_control/orders/${id}/fill`, {
                  amount: formatDec(fill, AMOUNT_DIGITS),
                  price: formatDec(at, PRICE_DIGITS),
                });
                expect(res.status, JSON.stringify(res.body)).toBe(200);
                expect((res.body.trade as Json).amount).toBe(formatDec(fill, AMOUNT_DIGITS));
                executed += fill;
                notional += mul(at, fill);
                await check();
              }

              // 最後に残量を全部約定させる。残量ちょうどを数量で渡す。
              const remaining = start - executed;
              const last = await call(fastify, "POST", `/_control/orders/${id}/fill`, {
                amount: formatDec(remaining, AMOUNT_DIGITS),
              });
              expect(last.status, JSON.stringify(last.body)).toBe(200);
              expect((last.body.trade as Json).amount).toBe(formatDec(remaining, AMOUNT_DIGITS));
              executed += remaining;
              notional += mul(price, remaining);
              const final = await check();
              expect(final.status).toBe("FULLY_FILLED");
              expect(final.remaining_amount).toBe("0.0000");

              // 約定の合計は応答の文字列どうしで start_amount に一致する。
              const history = await call(fastify, "GET", "/v1/user/spot/trade_history?order=asc");
              const trades = (history.body.data as { trades: Json[] }).trades;
              const sum = trades.reduce((acc, t) => acc + parseDec(t.amount as string), 0n);
              expect(formatDec(sum, AMOUNT_DIGITS)).toBe(final.start_amount);
            },
          );
        },
      ),
      fcParams(40),
    );
  }, 60_000);
});

/**
 * 平均約定価格がちょうど価格桁の半分になる約定（`docs/fidelity.md` の「平均約定価格の丸め」節:
 * 四捨五入で、ちょうど半分は大きい側）。
 *
 * 同じ数量 `u` を価格 `p` と `p + 1` で 1 本ずつ約定させると、10 進の平均は `p + 0.5` ちょうどに
 * なる。倍精度で割るとこれを半分の手前に落とすことがあり（`p = 1000, u = 0.0023` で
 * `1000.4999999999999`）、横断のテストでは操作列がこの形を作ることがまれなので、狙って作る。
 */
describe("ちょうど半分の平均約定価格は大きい側へ倒す", () => {
  it("同じ数量を p と p + 1 で約定させると p + 1", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 1n, max: 99_999_999n }),
        fc.bigInt({ min: 1n, max: 50_000n }),
        async (priceUnits, amountUnits) => {
          const price = px(priceUnits);
          const half = amt(amountUnits);
          await withTestServer(
            buildState({ balances: { jpy: 0, btc: toPlain(half * 2n) }, lastTickAt: START }),
            {},
            { controlEnabled: true, fillMode: "manual", clockMode: "virtual" },
            async ({ fastify }) => {
              const placed = await call(fastify, "POST", "/v1/user/spot/order", {
                pair: "btc_jpy",
                side: "sell",
                type: "limit",
                amount: formatDec(half * 2n, AMOUNT_DIGITS),
                price: formatDec(price, PRICE_DIGITS),
              });
              const id = (placed.body.data as Json).order_id as number;
              for (const at of [price, price + px(1n)]) {
                const res = await call(fastify, "POST", `/_control/orders/${id}/fill`, {
                  amount: formatDec(half, AMOUNT_DIGITS),
                  price: formatDec(at, PRICE_DIGITS),
                });
                expect(res.status, JSON.stringify(res.body)).toBe(200);
              }
              const got = await call(
                fastify,
                "GET",
                `/v1/user/spot/order?pair=btc_jpy&order_id=${id}`,
              );
              expect((got.body.data as Json).average_price).toBe(
                formatDec(price + px(1n), PRICE_DIGITS),
              );
            },
          );
        },
      ),
      fcParams(60),
    );
  }, 60_000);
});

/**
 * 残量ちょうどを数量で指定した約定。倍精度で計算すると残量は `0.3 − 0.1 = 0.19999999999999998`
 * のように正確な値より小さくなり、残量超過と取り違えられる。
 */
describe("残量ちょうどの数量指定", () => {
  const build = setupBuildTestServer();

  it.each([
    { start: "0.3000", first: "0.1000", rest: "0.2000" },
    // 大きな数量では倍精度の残量のずれが `1e-12` を超える（`9000.3 − 0.1 = 9000.199999999999`）。
    { start: "9000.3000", first: "0.1000", rest: "9000.2000" },
  ])("$start から $first を約定した後の $rest", async ({ start, first, rest }) => {
    const { fastify } = await build(
      buildState({ balances: { jpy: 0, btc: start }, lastTickAt: START }),
      {},
      { controlEnabled: true, fillMode: "manual", clockMode: "virtual" },
    );
    const placed = await call(fastify, "POST", "/v1/user/spot/order", {
      pair: "btc_jpy",
      side: "sell",
      type: "limit",
      amount: start,
      price: "5000000",
    });
    const id = (placed.body.data as Json).order_id as number;
    const partial = await call(fastify, "POST", `/_control/orders/${id}/fill`, { amount: first });
    expect(partial.status).toBe(200);
    const res = await call(fastify, "POST", `/_control/orders/${id}/fill`, { amount: rest });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body.order as Json).status).toBe("FULLY_FILLED");
    expect((res.body.order as Json).remaining_amount).toBe("0.0000");
    expect((res.body.trade as Json).amount).toBe(rest);
  });
});

/**
 * 残高とロック額の切り捨て（`docs/fidelity.md` の「残高の桁」節）。
 *
 * 初期残高を小数 8 桁の 10 進で置き、指値を何本か置いて一部を約定させた後、
 * `GET /v1/user/assets` の 3 値を正確な値の切り捨てと比べる。倍精度では小数 8 桁を持てない
 * 大きさ（jpy で 1,000 万円以上）も含める。
 */
describe("残高・ロック額は正確な値を 0 方向へ切り捨てる", () => {
  const orderArb = fc.record({
    side: fc.constantFrom("buy" as const, "sell" as const),
    amount: fc.bigInt({ min: 1n, max: 5_000n }),
    price: fc.bigInt({ min: 1n, max: 2_000_000n }),
    fill: fc.constantFrom("none" as const, "part" as const, "all" as const),
  });

  it("onhand / locked / free", async () => {
    await fc.assert(
      fc.asyncProperty(
        // jpy は小数 8 桁まで（手数料が作る格子と同じ細かさ）、btc も 8 桁まで。
        // jpy は 1 兆円未満、btc は 1 億未満。
        fc.oneof(
          fc.bigInt({ min: 0n, max: 999_999_999_999_999n }),
          fc.bigInt({ min: 0n, max: 99_999_999_999_999_999_999n }),
        ),
        fc.oneof(
          fc.bigInt({ min: 0n, max: 99_999_999_999n }),
          fc.bigInt({ min: 0n, max: 9_999_999_999_999_999n }),
        ),
        fc.array(orderArb, { maxLength: 6 }),
        async (jpyUnits, btcUnits, orders) => {
          const balances = new Map<string, Units>([
            ["jpy", fromScaled(jpyUnits, 8)],
            ["btc", fromScaled(btcUnits, 8)],
          ]);
          await withTestServer(
            buildState({
              balances: {
                jpy: toPlain(fromScaled(jpyUnits, 8)),
                btc: toPlain(fromScaled(btcUnits, 8)),
              },
              lastTickAt: START,
            }),
            {},
            { controlEnabled: true, fillMode: "manual", clockMode: "virtual" },
            async ({ fastify }) => {
              const bal = (a: string) => balances.get(a) ?? 0n;
              const active: { side: "buy" | "sell"; price: Units; remaining: Units }[] = [];
              const lockedOf = (asset: string) =>
                active.reduce((acc, o) => {
                  if (asset === "jpy" && o.side === "buy") {
                    return acc + mul(mul(o.price, o.remaining), ONE + FEE_RATE);
                  }
                  if (asset === "btc" && o.side === "sell") return acc + o.remaining;
                  return acc;
                }, 0n);

              for (const spec of orders) {
                const amount = amt(spec.amount);
                const price = px(spec.price);
                const needAsset = spec.side === "buy" ? "jpy" : "btc";
                const need = spec.side === "buy" ? mul(mul(price, amount), ONE + FEE_RATE) : amount;
                // 残高ちょうどの境界は別のテストが見る。ここでは十分に足りる注文だけを置く。
                if (need >= bal(needAsset) - lockedOf(needAsset)) continue;
                const placed = await call(fastify, "POST", "/v1/user/spot/order", {
                  pair: "btc_jpy",
                  side: spec.side,
                  type: "limit",
                  amount: formatDec(amount, AMOUNT_DIGITS),
                  price: formatDec(price, PRICE_DIGITS),
                });
                expect(placed.body.success, JSON.stringify(placed.body)).toBe(1);
                const id = (placed.body.data as Json).order_id as number;
                let filled = 0n;
                if (spec.fill === "all") filled = amount;
                if (spec.fill === "part" && amount > amt(1n))
                  filled = amount / 2n - ((amount / 2n) % amt(1n));
                if (filled > 0n) {
                  const body =
                    filled === amount ? {} : { amount: formatDec(filled, AMOUNT_DIGITS) };
                  const res = await call(fastify, "POST", `/_control/orders/${id}/fill`, body);
                  expect(res.status, JSON.stringify(res.body)).toBe(200);
                  const notional = mul(price, filled);
                  const fee = mul(notional, FEE_RATE);
                  if (spec.side === "buy") {
                    balances.set("jpy", bal("jpy") - notional - fee);
                    balances.set("btc", bal("btc") + filled);
                  } else {
                    balances.set("btc", bal("btc") - filled);
                    balances.set("jpy", bal("jpy") + notional - fee);
                  }
                }
                if (filled < amount)
                  active.push({ side: spec.side, price, remaining: amount - filled });
              }

              const res = await call(fastify, "GET", "/v1/user/assets");
              const list = (res.body.data as { assets: Json[] }).assets;
              for (const asset of ["jpy", "btc"]) {
                const digits = asset === "jpy" ? 4 : 8;
                const a = list.find((x) => x.asset === asset) as Json;
                const onhand = truncTo(bal(asset), digits);
                const locked = truncTo(lockedOf(asset), digits);
                const got = {
                  onhand: parseDec(a.onhand_amount as string),
                  locked: parseDec(a.locked_amount as string),
                  free: parseDec(a.free_amount as string),
                };
                // free = onhand − locked は文字列どうしで常に成り立つ。
                expect(got.free, `${asset} free`).toBe(got.onhand - got.locked);
                expect(a.onhand_amount, `${asset} onhand`).toBe(formatDec(onhand, digits));
                expect(a.locked_amount, `${asset} locked`).toBe(formatDec(locked, digits));
              }
            },
          );
        },
      ),
      fcParams(60),
    );
  }, 60_000);
});

/**
 * 要求額ちょうどの残高（`docs/fidelity.md` の「ロック額」節）。
 *
 * 残高を要求額 `price × amount × 1.0012` の 10 進の値ちょうどに置くと発注が通り、
 * `free_amount` は 0 になる。最小単位（`0.00000001`）でも足りなければ `60001` を返す。
 */
describe("要求額ちょうどの残高", () => {
  function placeWith(balance: Units, price: Units, amount: Units) {
    return withTestServer(
      buildState({ balances: { jpy: toPlain(balance) }, lastTickAt: START }),
      {},
      { controlEnabled: true, fillMode: "manual", clockMode: "virtual" },
      async ({ fastify }) => {
        const jpyOf = async () =>
          (
            (await call(fastify, "GET", "/v1/user/assets")).body.data as { assets: Json[] }
          ).assets.find((a) => a.asset === "jpy") as Json;
        const before = await jpyOf();
        const placed = await call(fastify, "POST", "/v1/user/spot/order", {
          pair: "btc_jpy",
          side: "buy",
          type: "limit",
          amount: formatDec(amount, AMOUNT_DIGITS),
          price: formatDec(price, PRICE_DIGITS),
        });
        return { before, placed, after: await jpyOf() };
      },
    );
  }

  it("残高 = price × amount × (1 + 手数料率) なら通り、その − 0.00000001 なら 60001", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 1n, max: 99_999_999n }),
        fc.bigInt({ min: 1n, max: 100_000_000n }),
        async (priceUnits, amountUnits) => {
          const price = px(priceUnits);
          const amount = amt(amountUnits);
          const need = mul(mul(price, amount), ONE + FEE_RATE);
          fc.pre(need <= fromScaled(1_000_000_000_000_000n, 0));

          const exact = await placeWith(need, price, amount);
          expect(exact.before.free_amount).toBe(formatDec(truncTo(need, 4), 4));
          expect(exact.placed.body.success, JSON.stringify(exact.placed.body)).toBe(1);
          expect(exact.after.free_amount).toBe("0.0000");
          expect(exact.after.locked_amount).toBe(formatDec(truncTo(need, 4), 4));

          const short = await placeWith(need - fromScaled(1n, 8), price, amount);
          expect(short.placed.body).toEqual({ success: 0, data: { code: 60001 } });
        },
      ),
      fcParams(60),
    );
  }, 60_000);
});
