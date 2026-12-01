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
  isExactHalf,
  mul,
  parseDec,
  toNumber,
  truncTo,
  type Units,
} from "./exact-decimal.ts";
import { KNOWN_BUGS } from "./read-model.ts";

/**
 * 数値の正確さ。数量・価格は倍精度で持ち、応答の文字列だけを桁に揃える作り
 * （`docs/fidelity.md` の「数量・価格の精度」節・「残高の桁」節・「平均約定価格の丸め」節）
 * なので、**倍精度のずれが文字列に出ないこと**を、ずれが出やすい形で狙って確かめる。
 *
 * - 格子（btc_jpy の数量 `0.0001`）に載った量で部分約定を何十回も重ねる
 * - 大きな数量（`8192` を超えると 1 ulp が `1e-12` を超える）と大きな価格
 * - 桁の境界（数量 4 桁・価格 0 桁のちょうど上下）
 * - 残高・拘束額の切り捨て（`docs/fidelity.md` の「残高の桁」節。正確な値を 0 方向へ）
 *
 * 期待値は `exact-decimal.ts` の bigint で計算し、`src/` の整形関数は使わない。
 * 見つかってまだ直していないずれは `KNOWN_BUGS`（`read-model.ts`）が持つ。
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

/**
 * 数量の上限（単位数）。`KNOWN_BUGS.largeAmountDigitsRejected` の間は、断られ得る `2^26` 単位
 * （`6710.8864`）の手前で止める。直したら `8192` BTC（`81_920_000` 単位。1 ulp が `1e-12` を
 * 超える大きさ）を跨いで `1e8` 単位まで振る。
 */
const MAX_UNITS = KNOWN_BUGS.largeAmountDigitsRejected ? 67_108_863n : 100_000_000n;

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
            buildState({ balances: { jpy: 0, btc: toNumber(start) }, lastTickAt: START }),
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
                const avg = divRoundHalfUp(notional, executed, PRICE_DIGITS);
                const half = isExactHalf(notional, executed, PRICE_DIGITS);
                const gotAvg = parseDec(o.average_price as string);
                expect(
                  gotAvg === avg ||
                    (KNOWN_BUGS.averagePriceHalfDown && half && gotAvg === avg - px(1n)),
                  `average ${o.average_price} vs ${formatDec(avg, PRICE_DIGITS)}`,
                ).toBe(true);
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

              // 最後に残量を全部約定させる。残量ちょうどを数量で渡す（直すまでは省く）。
              const remaining = start - executed;
              const body: Json = KNOWN_BUGS.fillExactRemainingRejected
                ? {}
                : { amount: formatDec(remaining, AMOUNT_DIGITS) };
              const last = await call(fastify, "POST", `/_control/orders/${id}/fill`, body);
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
 * なる。倍精度の割り算はこれを半分の手前に落とすことがあり（`p = 1000, u = 0.0023` で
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
            buildState({ balances: { jpy: 0, btc: toNumber(half * 2n) }, lastTickAt: START }),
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
 * 残量ちょうどを数量で指定した約定。倍精度の残量は `0.3 − 0.1 = 0.19999999999999998` のように
 * 正確な値より小さくなることがあり、「残量超過」と取り違えられる。
 *
 * `KNOWN_BUGS.fillExactRemainingRejected` が立っている間は、いまの挙動（断られる）を固定する。
 */
describe("残量ちょうどの数量指定", () => {
  const build = setupBuildTestServer();

  it.each([
    { start: "0.3000", first: "0.1000", rest: "0.2000" },
    // 大きな数量では倍精度の残量のずれが `1e-12` を超える（`9000.3 − 0.1 = 9000.199999999999`）。
    { start: "9000.3000", first: "0.1000", rest: "9000.2000" },
  ])("$start から $first を約定した後の $rest", async ({ start, first, rest }) => {
    const { fastify } = await build(
      buildState({ balances: { jpy: 0, btc: Number(start) }, lastTickAt: START }),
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
    if (KNOWN_BUGS.fillExactRemainingRejected) {
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("INVALID_AMOUNT");
      return;
    }
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body.order as Json).status).toBe("FULLY_FILLED");
    expect((res.body.order as Json).remaining_amount).toBe("0.0000");
    expect((res.body.trade as Json).amount).toBe(rest);
  });
});

/**
 * 残高と拘束額の切り捨て（`docs/fidelity.md` の「残高の桁」節）。
 *
 * 初期残高を 15 桁以内の 10 進で置き（倍精度へ往復しても値が変わらない範囲）、指値を何本か
 * 置いて一部を約定させた後、`GET /v1/user/assets` の 3 値を正確な値の切り捨てと比べる。
 * jpy は 1,000 万円未満、btc は 1 万未満に収める——その外は倍精度が小数 8 桁を持てない
 * 大きさで、正確な切り捨てを約束できる範囲の外（`docs/fidelity.md` の同じ節）。
 */
describe("残高・拘束額は正確な値を 0 方向へ切り捨てる", () => {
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
        fc.bigInt({ min: 0n, max: 999_999_999_999_999n }),
        fc.bigInt({ min: 0n, max: 99_999_999_999n }),
        fc.array(orderArb, { maxLength: 6 }),
        async (jpyUnits, btcUnits, orders) => {
          const balances = new Map<string, Units>([
            ["jpy", fromScaled(jpyUnits, 8)],
            ["btc", fromScaled(btcUnits, 8)],
          ]);
          await withTestServer(
            buildState({
              balances: {
                jpy: toNumber(fromScaled(jpyUnits, 8)),
                btc: toNumber(fromScaled(btcUnits, 8)),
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
                const step = fromScaled(1n, digits);
                // 正確な値が 0 のとき（残高も拘束も無い）は倍精度のずれが起きないので、許さない。
                const near = (x: Units, want: Units, exact: Units) =>
                  x === want ||
                  (KNOWN_BUGS.assetTruncationOffByOne &&
                    exact !== 0n &&
                    (x - want === step || want - x === step));
                expect(
                  near(got.onhand, onhand, bal(asset)),
                  `${asset} onhand ${a.onhand_amount} vs ${formatDec(onhand, digits)}`,
                ).toBe(true);
                expect(
                  near(got.locked, locked, lockedOf(asset)),
                  `${asset} locked ${a.locked_amount} vs ${formatDec(locked, digits)}`,
                ).toBe(true);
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
 * 要求額ちょうどの残高（`docs/fidelity.md` の「拘束額」節）。
 *
 * 残高を要求額 `price × amount × 1.0012` の 10 進の値ちょうどに置く（15 桁以内なので倍精度へ
 * 往復しても値は変わらない）。`free_amount` はその額ちょうどを出す。
 *
 * **発注が通るとは限らない**——同じ節が書くとおり、ガードは倍精度で比べるので、倍精度の要求額が
 * 1 ulp 大きければ `60001` で断られる（Phase 2 まで直さないと決めた挙動）。ここで固定するのは
 * (1) 通るか `60001` のどちらかで、通ったなら `free_amount` が 0 になること、
 * (2) **表示桁 1 単位（`0.0001`）の余白があれば通る**こと（同じ節が利用側に勧める余白。この範囲〔1,000 万円
 * 未満〕では必ず通る。約 1,000 億円以上では倍精度の間隔が近づいて保証できない）。
 */
describe("要求額ちょうどの残高と、表示桁 1 単位の余白", () => {
  function placeWith(balance: Units, price: Units, amount: Units) {
    return withTestServer(
      buildState({ balances: { jpy: toNumber(balance) }, lastTickAt: START }),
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

  it("残高 = price × amount × (1 + 手数料率)、およびその + 0.0001", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 1n, max: 9_000_000n }),
        fc.bigInt({ min: 1n, max: 10_000n }),
        async (priceUnits, amountUnits) => {
          const price = px(priceUnits);
          const amount = amt(amountUnits);
          const need = mul(mul(price, amount), ONE + FEE_RATE);
          // 1,000 万円未満（小数 8 桁で 15 桁以内）に限る。
          fc.pre(need < fromScaled(9_999_999n, 0));

          const exact = await placeWith(need, price, amount);
          expect(exact.before.free_amount).toBe(formatDec(truncTo(need, 4), 4));
          if (exact.placed.body.success === 1) {
            expect(exact.after.free_amount).toBe("0.0000");
          } else {
            expect(exact.placed.body).toEqual({ success: 0, data: { code: 60001 } });
          }

          const margin = await placeWith(need + fromScaled(1n, 4), price, amount);
          expect(margin.placed.body.success, `need ${formatDec(need, 8)} + 0.0001`).toBe(1);
          expect(margin.after.locked_amount).toBe(formatDec(truncTo(need, 4), 4));
        },
      ),
      fcParams(60),
    );
  }, 60_000);
});
