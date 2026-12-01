import * as fc from "fast-check";
import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import type { PaperState } from "../../src/engine/state.ts";
import type { FetchCandles } from "../../src/engine/types.ts";
import { buildState } from "../engine/helpers.ts";
import { fcParams } from "../fc-params.ts";
import { buildTestServer } from "../routes/helpers.ts";
import {
  closeTo,
  divRoundHalfUp,
  formatDec,
  fromScaled,
  mul,
  parseDec,
  toNumber,
  type Units,
} from "./exact-decimal.ts";
import {
  assetDigits,
  averageIsExactHalf,
  averagePriceRoundedDown,
  ExactModel,
  expectedAssetAmounts,
  expectedOrder,
  expectedTrade,
  feeRounding,
  isActiveStatus,
  KNOWN_BUGS,
  type ModelOrder,
  type ModelTrade,
  PAIR_SPECS,
  type Side,
  sumDec,
} from "./read-model.ts";

/**
 * 取得系の口が、**どんな操作の並びの後でも**状態と食い違わず、口どうしでも食い違わないことを
 * ランダムな操作列で確かめる。
 *
 * 見るのは 5 つの取得系の口（`GET /v1/user/assets`・`GET /v1/user/spot/order`・
 * `POST /v1/user/spot/orders_info`・`GET /v1/user/spot/active_orders`・
 * `GET /v1/user/spot/trade_history`）と `GET /_control/state` で、各ステップの後に次を見る。
 *
 * 1. **状態と食い違わない**: `/_control/state` の注文・約定・残高が、テスト側の正確なモデル
 *    （`read-model.ts`）と一致する（状態は倍精度なので許容幅つき）
 * 2. **口どうしで食い違わない**: 同じ注文を `GET order`・`orders_info`・`active_orders` と、
 *    その注文を変えた操作の応答で見て、同じオブジェクトが返る
 * 3. **数値が約束どおり**: 応答の文字列が、モデルから `docs/fidelity.md` の桁・丸めの約束で
 *    作った文字列と**完全に**一致する。約定の合計 = `executed_amount`、
 *    `remaining_amount` = `start_amount − executed_amount` を、応答の文字列どうしで正確に確かめる
 *
 * **期待値は `src/routes/format.ts` の関数から作らない。** 実装の整形がずれたとき期待値も
 * 一緒にずれて通ってしまうので、モデルが送った値（10 進の文字列）から bigint で計算する。
 *
 * 操作は互換ルート（発注・取消・一括取消）と `/_control/`（部分約定・全約定・tick・拒否・時計）
 * を混ぜる。時計は仮想時計にして、記録される時刻もモデルが正確に予測できるようにしてある。
 *
 * **再現のしかた**: 失敗すると fast-check が `seed` と `path` を出す。`FC_SEED` と `FC_PATH` を
 * 環境変数で渡すと同じ操作列から始める（`FC_NUM_RUNS` で回数も変えられる）。
 */

const FEE_RATE = parseDec("0.0012");
const START = Date.parse("2026-01-01T00:00:00.000Z");
/** 成行の価格を取る窓の基準（実時刻の時計）。仮想時計とは別に固定する。 */
const REAL_NOW = Date.parse("2026-06-01T00:00:00.000Z");

/**
 * 操作の大きさ。
 *
 * **jpy の残高・拘束額が 1,000 万円を超えない範囲に絞っている。** 1,000 万円以上で小数 8 桁
 * まで値を持つ金額は有効数字が 15 桁を超え、`GET /v1/user/assets` の切り捨てが 1 単位
 * ずれることがある（数値の正確さのテストが別に扱う）。ここでの狙いは口どうし・状態との
 * 整合なので、その境界には踏み込まない。
 *
 * 上限の見積もり: `/_control/` の約定は指値より最大 10% 有利な価格で起こすので、約定価格は
 * btc で 360 万〜550 万円、xrp で 45〜165 円に収まる。初期の資産は jpy ≤ 200 万円、
 * btc ≤ 0.5（≤ 275 万円）、xrp ≤ 1,000（≤ 16.5 万円）。安く買って高く売る 1 往復で増え得る jpy は
 * btc で 0.1 × 190 万円、xrp で 100 × 120 円なので、操作 30 回（15 往復）を重ねても
 * 合計は約 790 万円で、1,000 万円に届かない。
 */
const RANGES = {
  btc_jpy: { amountMax: 1000n, priceMin: 4_000_000n, priceMax: 5_000_000n },
  xrp_jpy: { amountMax: 1_000_000n, priceMin: 50n, priceMax: 150n },
} as const;
type Pair = keyof typeof RANGES;
const PAIRS = Object.keys(RANGES) as Pair[];

function pick<T>(list: readonly T[], n: number): T | undefined {
  return list.length === 0 ? undefined : list[n % list.length];
}

/** `[min, max]` の整数を `n` から選ぶ（`n` が 0 のとき `min`。縮約は小さい側へ寄る）。 */
function within(min: bigint, max: bigint, n: number): bigint {
  return min + (BigInt(n) % (max - min + 1n));
}

const opArb = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("place" as const),
      pair: fc.constantFrom(...PAIRS),
      side: fc.constantFrom<Side>("buy", "sell"),
      // 成行は 4 回に 1 回ほど。指値が板に残らないと、約定・取消の操作が空振りする。
      market: fc.nat({ max: 3 }).map((n) => n === 0),
      amount: fc.nat(),
      price: fc.nat(),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("fill" as const),
      pick: fc.nat(),
      // partial: 残量より少なく / full: `amount` を省く / explicit: 残量ちょうどを `amount` で渡す
      mode: fc.constantFrom("partial" as const, "full" as const, "explicit" as const),
      part: fc.nat(),
      // 指値からの改善幅。注文価格の 10% までに収める（`RANGES` の見積もりを参照）。
      improve: fc.oneof(fc.constant(0), fc.nat()),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("tick" as const),
      pair: fc.constantFrom(...PAIRS),
      price: fc.nat(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("cancel" as const), pick: fc.nat() }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("cancelMany" as const),
      pair: fc.constantFrom(...PAIRS),
      mask: fc.nat(),
      withTerminal: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reject" as const), pick: fc.nat() }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("advance" as const),
      ms: fc.integer({ min: 1, max: 2 * 60 * 60 * 1000 }),
    }),
  },
);
type Op = typeof opArb extends fc.Arbitrary<infer T> ? T : never;

const initArb = fc.record({
  jpy: fc.integer({ min: 0, max: 2_000_000 }),
  btcUnits: fc.integer({ min: 0, max: 5000 }),
  xrpUnits: fc.integer({ min: 0, max: 10_000_000 }),
});

type Harness = {
  fastify: FastifyInstance;
  model: ExactModel;
  marketPrice: Map<string, Units>;
  /** 直前の操作の応答が返した注文（id → 応答の注文）。次の `checkAll()` が単一照会と比べる。 */
  mutated: Map<string, unknown>;
  close: () => Promise<void>;
};

async function startHarness(init: {
  jpy: number;
  btcUnits: number;
  xrpUnits: number;
}): Promise<Harness> {
  const balances = {
    jpy: fromScaled(BigInt(init.jpy), 0),
    btc: fromScaled(BigInt(init.btcUnits), 4),
    xrp: fromScaled(BigInt(init.xrpUnits), 4),
  };
  const state: PaperState = buildState({
    initialJpy: init.jpy,
    balances: Object.fromEntries(Object.entries(balances).map(([k, v]) => [k, toNumber(v)])),
    lastTickAt: new Date(START).toISOString(),
  });
  const marketPrice = new Map<string, Units>();
  // 成行の価格。直近 5 分の窓（実時刻の時計 `REAL_NOW` 基準）に 1 本だけ足を返す。
  const fetchCandles: FetchCandles = async (pair, fromMs, toMs) => {
    const p = marketPrice.get(pair);
    const ts = toMs - 60_000;
    if (p === undefined || ts < fromMs) return { success: true, data: [] };
    const v = toNumber(p);
    return {
      success: true,
      data: [{ open: v, high: v, low: v, close: v, vol: 0, timestamp: ts }],
    };
  };
  const { fastify, close } = await buildTestServer(
    state,
    {},
    {
      controlEnabled: true,
      fillMode: "manual",
      clockMode: "virtual",
      now: () => REAL_NOW,
      fetchCandles,
    },
  );
  return {
    fastify,
    model: new ExactModel(balances, START, FEE_RATE),
    marketPrice,
    mutated: new Map(),
    close,
  };
}

type Json = Record<string, unknown>;

async function call(
  h: Harness,
  method: "GET" | "POST",
  url: string,
  payload?: unknown,
): Promise<{ status: number; body: Json }> {
  const res = await h.fastify.inject({ method, url, payload: payload as Json | undefined });
  return { status: res.statusCode, body: res.json() as Json };
}

/** 互換ルートの封筒。成功なら `{ success: 1, data }`。 */
function okBody(data: unknown) {
  return { success: 1, data };
}

function errBody(code: number) {
  return { success: 0, data: { code } };
}

/**
 * 平均約定価格がちょうど価格桁の半分に当たるとき、実装は倍精度の割り算で丸めるので
 * 小さい側へ倒れることがある（`docs/fidelity.md` の「平均約定価格の丸め」節）。ここでは
 * 半分のときに限り小さい側も受け、**それ以外は四捨五入の値と完全に一致**させる。
 */
function orderMatches(actual: unknown, m: ModelOrder): void {
  const expected = expectedOrder(m);
  const a = actual as Json;
  if (
    KNOWN_BUGS.averagePriceHalfDown &&
    averageIsExactHalf(m) &&
    a?.average_price === averagePriceRoundedDown(m)
  ) {
    expected.average_price = a.average_price;
  }
  expect(a, `order ${m.id}`).toEqual(expected);
}

/**
 * 状態を変えた操作の応答が返した注文を、モデルと照合したうえで覚えておく。次の `checkAll()` が
 * 同じ注文の単一照会と**同じオブジェクト**であることを見る（許容した不具合があっても、
 * 操作の応答と直後の照会で値が割れていれば落とす）。
 */
function recordOrder(h: Harness, actual: unknown, m: ModelOrder): void {
  orderMatches(actual, m);
  h.mutated.set(m.id, actual);
}

/**
 * 手数料（`fee_amount_quote`）は 4 桁の最近接へ丸める。ちょうど半分のときの向きは決めて
 * いない（`docs/fidelity.md` の「約定の固定フィールド」節）ので、そのときだけ両側を受ける。
 */
function tradeMatches(actual: unknown, t: ModelTrade): void {
  const expected = expectedTrade(t);
  const a = actual as Json;
  const fee = feeRounding(t.fee);
  if (fee.half && a?.fee_amount_quote === fee.down) {
    expected.fee_amount_quote = fee.down;
    expected.fee_occurred_amount_quote = fee.down;
  }
  expect(a, `trade ${t.id}`).toEqual(expected);
}

/**
 * 資産 1 つの金額 3 つ。`free = onhand − locked` は応答の文字列どうしで常に正確に見る。
 * `KNOWN_BUGS.assetTruncationOffByOne` の間だけ、onhand と locked の 1 単位のずれを許す。
 */
function assetMatches(a: Json, m: ExactModel): void {
  const asset = a.asset as string;
  const expected = expectedAssetAmounts(m, asset);
  const actual = { onhand: a.onhand_amount, locked: a.locked_amount, free: a.free_amount };
  expect(parseDec(actual.free as string), `free ${asset}`).toBe(
    parseDec(actual.onhand as string) - parseDec(actual.locked as string),
  );
  if (KNOWN_BUGS.assetTruncationOffByOne) {
    const digits = assetDigits(asset);
    const step = fromScaled(1n, digits);
    // 正確な値が 0 のとき（残高も拘束も無い）は倍精度のずれが起きないので、許さない。
    const exact = { onhand: m.balance(asset), locked: m.locked(asset) };
    for (const key of ["onhand", "locked"] as const) {
      const want = parseDec(expected[`${key}_amount`]);
      const got = parseDec(actual[key] as string);
      if (exact[key] !== 0n && (got - want === step || want - got === step)) {
        expected[`${key}_amount`] = actual[key] as string;
      }
    }
    // free は受けた onhand と locked の差を、表示桁で組み立て直す（桁の数も見る）。
    expected.free_amount = formatDec(
      parseDec(expected.onhand_amount) - parseDec(expected.locked_amount),
      digits,
    );
  }
  expect(actual, `asset ${asset}`).toEqual({
    onhand: expected.onhand_amount,
    locked: expected.locked_amount,
    free: expected.free_amount,
  });
}

async function runOp(h: Harness, op: Op): Promise<void> {
  const m = h.model;
  switch (op.kind) {
    case "place": {
      const range = RANGES[op.pair];
      const spec = PAIR_SPECS[op.pair];
      const amount = fromScaled(within(1n, range.amountMax, op.amount), spec.amountDigits);
      const price = fromScaled(within(range.priceMin, range.priceMax, op.price), spec.priceDigits);
      const type = op.market ? "market" : "limit";
      if (op.market) h.marketPrice.set(op.pair, price);
      const body: Json = {
        pair: op.pair,
        side: op.side,
        type,
        amount: formatDec(amount, spec.amountDigits),
      };
      if (!op.market) body.price = formatDec(price, spec.priceDigits);
      const res = await call(h, "POST", "/v1/user/spot/order", body);
      expect(res.status).toBe(200);
      // `docs/fidelity.md` の「同時未約定注文の上限」節: 30 本あれば残高より先に断る。
      if (m.active().length >= 30) {
        expect(res.body).toEqual(errBody(60011));
        return;
      }
      const need = m.need(op.pair, op.side, amount, price);
      const available = m.available(need.asset);
      if (need.units > available) {
        expect(res.body, `need ${toNumber(need.units)} ${need.asset}`).toEqual(errBody(60001));
        return;
      }
      // `docs/fidelity.md` の「拘束額」節: 10 進でちょうど等しい残高は、倍精度の要求額が 1 ulp
      // 大きくなって `60001` で断られることがある（記録した挙動）。そのときはモックも置かない。
      if (need.units === available && res.body.success === 0) {
        expect(res.body).toEqual(errBody(60001));
        return;
      }
      const order = m.place(op.pair, op.side, type, amount, price);
      expect(res.body.success, JSON.stringify(res.body)).toBe(1);
      recordOrder(h, res.body.data, order);
      return;
    }
    case "fill": {
      const target = pick(m.active(), op.pick);
      if (!target) return;
      const spec = PAIR_SPECS[target.pair];
      const remaining = target.start - target.executed;
      const unit = fromScaled(1n, spec.amountDigits);
      const body: Json = {};
      let amount = remaining;
      // 部分約定は残量より 1 単位以上少なくする。全約定は `amount` を省くか、残量ちょうどを
      // 渡す（後者は `KNOWN_BUGS.fillExactRemainingRejected` の間は省く側へ寄せる）。
      if (op.mode === "partial" && remaining > unit) {
        const units = remaining / unit;
        amount = (1n + (BigInt(op.part) % (units - 1n))) * unit;
        body.amount = formatDec(amount, spec.amountDigits);
      } else if (op.mode === "explicit" && !KNOWN_BUGS.fillExactRemainingRejected) {
        body.amount = formatDec(remaining, spec.amountDigits);
      }
      let price = target.price as Units;
      if (op.improve > 0) {
        // 指値より有利な価格（買いは安く、売りは高く）。幅は注文価格の 10% まで（最低 1 単位）。
        const priceUnit = fromScaled(1n, spec.priceDigits);
        const maxUnits = price / priceUnit / 10n;
        const delta = within(1n, maxUnits > 1n ? maxUnits : 1n, op.improve) * priceUnit;
        if (target.side === "sell") price += delta;
        else if (price - delta > 0n) price -= delta;
        body.price = formatDec(price, spec.priceDigits);
      }
      const res = await call(h, "POST", `/_control/orders/${target.id}/fill`, body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const trade = m.fill(target, amount, price, m.clock);
      recordOrder(h, res.body.order, target);
      tradeMatches(res.body.trade, trade);
      return;
    }
    case "tick": {
      const range = RANGES[op.pair];
      const spec = PAIR_SPECS[op.pair];
      // 範囲の少し外まで振り、どちらの側も当たらない tick も出す。
      const price = fromScaled(
        within((range.priceMin * 9n) / 10n, (range.priceMax * 11n) / 10n, op.price),
        spec.priceDigits,
      );
      const res = await call(h, "POST", "/_control/tick", {
        pair: op.pair,
        price: formatDec(price, spec.priceDigits),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      // `docs/fidelity.md` の「仮想時計」節: 足はいまの時刻から始まり、約定も時計も 1 分後。
      // 「指値の約定価格」節: 買いは安値 <= 指値、売りは高値 >= 指値で当たり、指値で約定する。
      const at = m.clock + 60_000;
      const filled: ModelTrade[] = [];
      for (const o of m.active()) {
        if (o.pair !== op.pair || o.price === null) continue;
        const hit = o.side === "buy" ? price <= o.price : price >= o.price;
        if (hit) filled.push(m.fill(o, o.start - o.executed, o.price, at));
      }
      m.clock = at;
      expect(res.body.lastTickAt).toBe(new Date(at).toISOString());
      const actual = res.body.filled as unknown[];
      expect(actual).toHaveLength(filled.length);
      filled.forEach((t, i) => {
        tradeMatches(actual[i], t);
      });
      return;
    }
    case "cancel": {
      const target = pick(m.orders, op.pick);
      if (!target) return;
      const res = await call(h, "POST", "/v1/user/spot/cancel_order", {
        pair: target.pair,
        order_id: Number(target.id),
      });
      // `docs/fidelity.md` の「取消済み・約定済みの取消」節。
      const terminal = terminalCancelCode(target);
      if (terminal !== null) {
        expect(res.body).toEqual(errBody(terminal));
        return;
      }
      m.cancel(target, m.clock);
      expect(res.body.success).toBe(1);
      recordOrder(h, res.body.data, target);
      return;
    }
    case "cancelMany": {
      const candidates = m.active().filter((o) => o.pair === op.pair);
      const chosen = candidates.filter((_, i) => (op.mask >> i) & 1);
      const terminal = m.orders.find((o) => o.pair === op.pair && !isActiveStatus(o.status));
      const ids = chosen.map((o) => o.id);
      if (op.withTerminal && terminal) ids.splice(op.mask % (ids.length + 1), 0, terminal.id);
      if (ids.length === 0) return;
      const res = await call(h, "POST", "/v1/user/spot/cancel_orders", {
        pair: op.pair,
        order_ids: ids.map(Number),
      });
      // 終端が 1 つでも混ざれば 1 件も取り消さない（同じ節）。
      if (op.withTerminal && terminal) {
        expect(res.body).toEqual(errBody(terminalCancelCode(terminal) as number));
        return;
      }
      for (const o of chosen) m.cancel(o, m.clock);
      expect(res.body.success).toBe(1);
      const orders = (res.body.data as { orders: unknown[] }).orders;
      expect(orders).toHaveLength(chosen.length);
      chosen.forEach((o, i) => {
        recordOrder(h, orders[i], o);
      });
      return;
    }
    case "reject": {
      const target = pick(m.orders, op.pick);
      if (!target) return;
      const res = await call(h, "POST", `/_control/orders/${target.id}/reject`);
      // `docs/fidelity.md` の「`/_control/`」節: 受けるのは UNFILLED だけ（INACTIVE は到達しない）。
      if (target.status !== "UNFILLED") {
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ error: "ORDER_NOT_ACTIVE", status: target.status });
        return;
      }
      m.reject(target);
      expect(res.status).toBe(200);
      recordOrder(h, res.body.order, target);
      return;
    }
    case "advance": {
      const res = await call(h, "POST", "/_control/clock", { advanceMs: op.ms });
      expect(res.status).toBe(200);
      m.clock += op.ms;
      expect(res.body.lastTickAt).toBe(new Date(m.clock).toISOString());
      return;
    }
  }
}

function terminalCancelCode(o: ModelOrder): number | null {
  if (o.status === "CANCELED_UNFILLED" || o.status === "CANCELED_PARTIALLY_FILLED") return 50026;
  if (o.status === "FULLY_FILLED") return 50027;
  if (o.status === "REJECTED") return 50009;
  return null;
}

/**
 * 1 ステップごとの検査。状態 → 単一照会 → 一括照会 → 未約定一覧 → 約定履歴 → 資産の順で、
 * 先に取った応答を後の比較の基準にする（口どうしの比較）。
 */
async function checkAll(h: Harness): Promise<void> {
  const m = h.model;

  // 1. 状態（`GET /_control/state`）とモデル。状態は倍精度なので許容幅つきで比べる。
  const state = (await call(h, "GET", "/_control/state")).body as unknown as PaperState;
  expect(state.lastTickAt).toBe(new Date(m.clock).toISOString());
  expect(state.orders.map((o) => o.id)).toEqual(m.orders.map((o) => o.id));
  state.orders.forEach((s, i) => {
    const o = m.orders[i];
    expect([s.pair, s.side, s.type, s.status], `state order ${o.id}`).toEqual([
      o.pair,
      o.side,
      o.type,
      o.status,
    ]);
    expect(closeTo(s.startAmount, o.start), `startAmount ${o.id}`).toBe(true);
    expect(closeTo(s.executedAmount, o.executed), `executedAmount ${o.id}`).toBe(true);
    expect(closeTo(s.executedNotional, o.notional), `executedNotional ${o.id}`).toBe(true);
    if (o.price === null) expect(s.price).toBeNull();
    else expect(closeTo(s.price as number, o.price), `price ${o.id}`).toBe(true);
    expect(Date.parse(s.orderedAt)).toBe(o.orderedAt);
    expect(s.canceledAt === null ? null : Date.parse(s.canceledAt)).toBe(o.canceledAt);
  });
  expect(state.trades.map((t) => [t.tradeId, t.orderId])).toEqual(
    m.trades.map((t) => [t.id, t.orderId]),
  );
  state.trades.forEach((s, i) => {
    const t = m.trades[i];
    expect(closeTo(s.amount, t.amount), `trade amount ${t.id}`).toBe(true);
    expect(closeTo(s.price, t.price), `trade price ${t.id}`).toBe(true);
    expect(closeTo(s.feeQuote, t.fee), `trade fee ${t.id}`).toBe(true);
    expect(Date.parse(s.executedAt)).toBe(t.executedAt);
  });
  const assets = new Set([...Object.keys(state.balances), ...m.balances.keys()]);
  for (const a of assets) {
    expect(closeTo(state.balances[a] ?? 0, m.balance(a)), `balance ${a}`).toBe(true);
  }

  // 2. 単一照会。全注文を引き、以後の口はこの応答と同じオブジェクトを返すことを見る。
  const byId = new Map<string, unknown>();
  for (const o of m.orders) {
    const res = await call(h, "GET", `/v1/user/spot/order?pair=${o.pair}&order_id=${o.id}`);
    expect(res.body.success, JSON.stringify(res.body)).toBe(1);
    orderMatches(res.body.data, o);
    byId.set(o.id, res.body.data);
  }
  // 直前の操作の応答と、その直後の単一照会は同じオブジェクト。
  for (const [id, response] of h.mutated) {
    expect(byId.get(id), `操作の応答と GET order（注文 ${id}）`).toEqual(response);
  }
  h.mutated.clear();
  // 別のペアを添えると見つからない（`docs/fidelity.md` の「存在しない単一注文 ID」節）。
  const first = m.orders[0];
  if (first) {
    const otherPair = PAIRS.find((p) => p !== first.pair);
    const res = await call(h, "GET", `/v1/user/spot/order?pair=${otherPair}&order_id=${first.id}`);
    expect(res.body).toEqual(errBody(50009));
  }

  for (const pair of PAIRS) {
    const own = m.orders.filter((o) => o.pair === pair);
    const other = m.orders.find((o) => o.pair !== pair);

    // 3. 一括照会。要求の順（ここでは逆順）で返り、存在しない id と別ペアの id は落ちる。
    if (own.length > 0) {
      const ids = own.map((o) => o.id).reverse();
      const request = [...ids, String(m.nextOrderSeq + 1000)];
      if (other) request.splice(1, 0, other.id);
      const res = await call(h, "POST", "/v1/user/spot/orders_info", {
        pair,
        order_ids: request.map(Number),
      });
      expect(res.body).toEqual(okBody({ orders: ids.map((id) => byId.get(id)) }));
    }

    // 4. 未約定一覧（ペア指定）。生成順で、未約定の注文だけ。
    const active = await call(h, "GET", `/v1/user/spot/active_orders?pair=${pair}`);
    expect(active.body).toEqual(
      okBody({
        orders: own.filter((o) => isActiveStatus(o.status)).map((o) => byId.get(o.id)),
      }),
    );
  }
  const allActive = await call(h, "GET", "/v1/user/spot/active_orders");
  expect(allActive.body).toEqual(okBody({ orders: m.active().map((o) => byId.get(o.id)) }));

  // 5. 約定履歴（既定は新しい順 = 生成順の逆）。
  const history = await call(h, "GET", "/v1/user/spot/trade_history");
  expect(history.body.success).toBe(1);
  const trades = (history.body.data as { trades: Json[] }).trades;
  expect(trades.map((t) => t.trade_id)).toEqual(m.trades.map((t) => Number(t.id)).reverse());
  [...m.trades].reverse().forEach((t, i) => {
    tradeMatches(trades[i], t);
  });

  // 応答の文字列どうしの整合（モデルを介さない）: 約定の合計 = executed_amount、
  // remaining = start − executed、平均 = Σ(価格 × 数量) / Σ 数量 の四捨五入。
  for (const o of m.orders) {
    const rest = byId.get(o.id) as Json;
    const own = trades.filter((t) => t.order_id === Number(o.id));
    const executed = parseDec(rest.executed_amount as string);
    expect(sumDec(own.map((t) => t.amount as string)), `Σ trade ${o.id}`).toBe(executed);
    expect(parseDec(rest.remaining_amount as string)).toBe(
      parseDec(rest.start_amount as string) - executed,
    );
    if (own.length > 0) {
      const notional = own.reduce(
        (acc, t) => acc + mul(parseDec(t.price as string), parseDec(t.amount as string)),
        0n,
      );
      const digits = PAIR_SPECS[o.pair].priceDigits;
      const avg = divRoundHalfUp(notional, executed, digits);
      const got = parseDec(rest.average_price as string);
      // ちょうど半分のときだけ小さい側も受ける（`orderMatches` と同じ扱い）。
      const half = KNOWN_BUGS.averagePriceHalfDown && averageIsExactHalf(o);
      expect(got === avg || (half && got === avg - fromScaled(1n, digits)), `avg ${o.id}`).toBe(
        true,
      );
    } else {
      expect(rest.average_price).toBe("0");
    }
  }

  // 6. 資産。モデルの残高と拘束額を 0 方向へ切り捨て、free は差で作る。
  const assetRes = await call(h, "GET", "/v1/user/assets");
  expect(assetRes.body.success).toBe(1);
  const list = (assetRes.body.data as { assets: Json[] }).assets;
  const listed = new Set(list.map((a) => a.asset as string));
  for (const a of list) {
    assetMatches(a, m);
  }
  // 残高か拘束を持つ資産は必ず一覧に出る（`docs/fidelity.md` の「assets に出る資産」節）。
  for (const [asset, units] of m.balances) {
    if (units !== 0n || m.locked(asset) !== 0n) expect(listed.has(asset), asset).toBe(true);
  }
}

describe("取得系の口の横断プロパティ", () => {
  it("どの操作列の後でも、状態・口どうし・桁の約束が食い違わない", async () => {
    await fc.assert(
      fc.asyncProperty(
        initArb,
        fc.array(opArb, { minLength: 1, maxLength: 30 }),
        async (init, ops) => {
          const h = await startHarness(init);
          try {
            await checkAll(h);
            for (const op of ops) {
              await runOp(h, op);
              await checkAll(h);
            }
          } finally {
            await h.close();
          }
        },
      ),
      fcParams(50),
    );
  }, 60_000);
});
