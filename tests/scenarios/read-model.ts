import {
  divRoundHalfUp,
  formatDec,
  fromScaled,
  mul,
  parseDec,
  truncTo,
  type Units,
} from "./exact-decimal.ts";

/**
 * 取得系の応答の期待値を、**テスト側の正確なモデル**から組み立てる。
 *
 * モデルは「テストが送った注文・約定の値（10 進の文字列）」だけから状態を積み上げ、
 * `src/` の関数を一切呼ばない。応答の各フィールドの期待値も、`docs/fidelity.md` に書いた
 * 約束をここで直に書き下す（桁・丸め・出す条件）。実装の整形関数（`src/routes/format.ts`）が
 * ずれたとき、期待値が一緒にずれないようにするためである。
 *
 * 数量・価格の桁はペアごとに `PAIR_SPECS` が持つ。**`src/engine/precision.ts` からは引かない**
 * （同じ理由。数量 4 桁・価格 0 桁は `docs/fidelity.md` の「数量・価格の精度」節の値）。
 */

/**
 * **見つかったがまだ直していない実装の不具合。** このテスト群が見つけたもので、直す PR は
 * テストを足す PR とは分けている（依頼の約束）。フラグが `true` の間は、その不具合が出す
 * ずれ**だけ**を許し、それ以外は完全一致を求める。直す PR がフラグを `false` にして
 * 許容を外し、同じ PR に再現テストを足す。
 *
 * 許す幅はどれも「不具合がそのとき実際に出す値」に限ってある。広く許すと、別の誤りまで
 * 素通りさせてしまうため。
 */
export const KNOWN_BUGS = {
  /**
   * 平均約定価格がちょうど価格桁の半分のとき、倍精度の割り算（例: `1000.4999999999999`）で
   * 小さい側へ倒れていた。**直した**（半分から相対 `2^-46` 以内を半分とみなす。
   * `src/routes/format.ts` の `formatAveragePrice()`）。
   */
  averagePriceHalfDown: false,

  /**
   * `GET /v1/user/assets` の切り捨てが 1 単位ずれる。`toMinimumUnits()` が `toPrecision(15)` で
   * 塵を落としてから切り捨てるため、(a) 誤差が 15 桁目の半分を超えると下へ
   * （`126.0936 − 56.0426 − 60.0510` が `9.99999999`）、(b) 正確な値が 15 桁を超えると上へ
   * （1,000 万円以上で小数 8 桁を持つ金額）ずれる。`docs/fidelity.md` の「残高の桁」節は
   * 正確な値の切り捨てを約束している。**直した**（本物の端数の間隔より細かい絶対値の幅で
   * 塵を格子点へ戻し、それより遠ければ切り捨てる。`src/routes/format.ts` の `toMinimumUnits()`）。
   */
  assetTruncationOffByOne: false,

  /**
   * `POST /_control/orders/:id/fill` に残量ちょうどの `amount` を渡すと、倍精度の残量
   * （`0.3 − 0.1 = 0.19999999999999998`）より大きいとして `INVALID_AMOUNT` で断られていた。
   * **直した**（残量との比較を数量の格子の上で行う。`src/routes/control.ts`）。
   */
  fillExactRemainingRejected: false,

  /**
   * 数量の格子（4 桁）に載った数量でも、`6710.8864`（スケール後 `2^26`）以上だと `40001` で
   * 断られることがある（`9988.8399` など）。`fitsDigits()` の許容幅 `1e-8` をスケール後に当てて
   * いて、その大きさでは 1 ulp（`1.49e-8`）が幅を超えるため。xrp_jpy も同じ 4 桁なので、
   * 1 万 XRP 程度の普通の数量で起きる。`docs/fidelity.md` の「数量・価格の精度」節が断るのは
   * 桁に収まらない数量だけ。**直した**（許容幅にスケール後の値に比例する側を足した。
   * `src/engine/precision.ts` の `fitsDigits()`）。
   */
  largeAmountDigitsRejected: false,
};

export type Side = "buy" | "sell";
export type OrderType = "limit" | "market";
export type Status =
  | "UNFILLED"
  | "PARTIALLY_FILLED"
  | "FULLY_FILLED"
  | "CANCELED_UNFILLED"
  | "CANCELED_PARTIALLY_FILLED"
  | "REJECTED";

export type PairSpec = {
  pair: string;
  base: string;
  quote: string;
  amountDigits: number;
  priceDigits: number;
};

/** `docs/fidelity.md` の「数量・価格の精度」節: 登録済みは btc_jpy だけで、他も同じ桁を仮置きする。 */
export const PAIR_SPECS: Record<string, PairSpec> = {
  btc_jpy: { pair: "btc_jpy", base: "btc", quote: "jpy", amountDigits: 4, priceDigits: 0 },
  xrp_jpy: { pair: "xrp_jpy", base: "xrp", quote: "jpy", amountDigits: 4, priceDigits: 0 },
};

/** `docs/fidelity.md` の「残高の桁」節: jpy は 4 桁、他の資産は 8 桁。 */
export function assetDigits(asset: string): number {
  return asset === "jpy" ? 4 : 8;
}

/** `docs/fidelity.md` の「数量・価格の精度」節: trade の `fee_amount_quote` は JPY 4 桁。 */
const FEE_DIGITS = 4;

export type ModelOrder = {
  id: string;
  pair: string;
  side: Side;
  type: OrderType;
  /** 指値の注文価格。成行は null。 */
  price: Units | null;
  start: Units;
  executed: Units;
  /** 約定代金の合計（Σ 約定価格 × 約定数量）。 */
  notional: Units;
  status: Status;
  orderedAt: number;
  canceledAt: number | null;
};

export type ModelTrade = {
  id: string;
  orderId: string;
  pair: string;
  side: Side;
  type: OrderType;
  amount: Units;
  price: Units;
  fee: Units;
  executedAt: number;
};

export function isActiveStatus(s: Status): boolean {
  return s === "UNFILLED" || s === "PARTIALLY_FILLED";
}

/**
 * 正確なモデル。状態を変える操作は `place` / `fill` / `cancel` / `reject` の 4 つだけで、
 * それぞれが `docs/fidelity.md` に書いた遷移を直に書き下したもの。
 */
export class ExactModel {
  orders: ModelOrder[] = [];
  trades: ModelTrade[] = [];
  balances = new Map<string, Units>();
  nextOrderSeq = 1;
  nextTradeSeq = 1;

  constructor(
    initial: Record<string, Units>,
    public clock: number,
    /** 手数料率（`0.0012` なら `parseDec("0.0012")`）。 */
    public readonly feeRate: Units,
  ) {
    for (const [asset, units] of Object.entries(initial)) this.balances.set(asset, units);
  }

  balance(asset: string): Units {
    return this.balances.get(asset) ?? 0n;
  }

  active(): ModelOrder[] {
    return this.orders.filter((o) => isActiveStatus(o.status));
  }

  /** `docs/fidelity.md` の「拘束額」節: 買いは `price × 残量 × (1 + 手数料率)`、売りは残量。 */
  locked(asset: string): Units {
    let sum = 0n;
    for (const o of this.active()) {
      const spec = PAIR_SPECS[o.pair];
      const remaining = o.start - o.executed;
      if (o.side === "buy" && spec.quote === asset && o.price !== null) {
        sum += mul(mul(o.price, remaining), fromScaled(1n, 0) + this.feeRate);
      }
      if (o.side === "sell" && spec.base === asset) sum += remaining;
    }
    return sum;
  }

  available(asset: string): Units {
    return this.balance(asset) - this.locked(asset);
  }

  /** 発注に要る量（`placeOrder` の残高ガードと同じ基準。買いは手数料込み）。 */
  need(pair: string, side: Side, amount: Units, refPrice: Units): { asset: string; units: Units } {
    const spec = PAIR_SPECS[pair];
    if (side === "buy") {
      return {
        asset: spec.quote,
        units: mul(mul(refPrice, amount), fromScaled(1n, 0) + this.feeRate),
      };
    }
    return { asset: spec.base, units: amount };
  }

  place(pair: string, side: Side, type: OrderType, amount: Units, price: Units): ModelOrder {
    const order: ModelOrder = {
      id: String(this.nextOrderSeq++),
      pair,
      side,
      type,
      price: type === "limit" ? price : null,
      start: amount,
      executed: 0n,
      notional: 0n,
      status: "UNFILLED",
      orderedAt: this.clock,
      canceledAt: null,
    };
    this.orders.push(order);
    // 成行はその場で全量約定する（`docs/fidelity.md` の「成行注文の記録」節）。
    if (type === "market") this.fill(order, amount, price, this.clock);
    return order;
  }

  fill(order: ModelOrder, amount: Units, price: Units, at: number): ModelTrade {
    const spec = PAIR_SPECS[order.pair];
    const notional = mul(price, amount);
    const fee = mul(notional, this.feeRate);
    if (order.side === "buy") {
      this.balances.set(spec.quote, this.balance(spec.quote) - notional - fee);
      this.balances.set(spec.base, this.balance(spec.base) + amount);
    } else {
      this.balances.set(spec.base, this.balance(spec.base) - amount);
      this.balances.set(spec.quote, this.balance(spec.quote) + notional - fee);
    }
    order.executed += amount;
    order.notional += notional;
    order.status = order.executed === order.start ? "FULLY_FILLED" : "PARTIALLY_FILLED";
    const trade: ModelTrade = {
      id: String(this.nextTradeSeq++),
      orderId: order.id,
      pair: order.pair,
      side: order.side,
      type: order.type,
      amount,
      price,
      fee,
      executedAt: at,
    };
    this.trades.push(trade);
    return trade;
  }

  cancel(order: ModelOrder, at: number): void {
    order.status =
      order.status === "PARTIALLY_FILLED" ? "CANCELED_PARTIALLY_FILLED" : "CANCELED_UNFILLED";
    order.canceledAt = at;
  }

  reject(order: ModelOrder): void {
    order.status = "REJECTED";
  }
}

/** 注文の平均約定価格。`docs/fidelity.md` の「平均約定価格の丸め」節: 価格桁へ四捨五入、未約定は `"0"`。 */
export function expectedAveragePrice(o: ModelOrder): string {
  if (o.executed === 0n) return "0";
  const digits = PAIR_SPECS[o.pair].priceDigits;
  return formatDec(divRoundHalfUp(o.notional, o.executed, digits), digits);
}

/**
 * 平均約定価格（約定代金 ÷ 約定量）として受ける値。原則は四捨五入した 1 つだけで、次の 2 つの
 * 場合だけ隣も受ける。
 *
 * - **ちょうど半分**: `KNOWN_BUGS.averagePriceHalfDown` の間は、小さい側も受ける
 * - **半分から平均の `2^-46` 倍以内（ちょうど半分を除く）**: 実装は約定代金と約定量を倍精度で
 *   割る（`docs/fidelity.md` の「平均約定価格の丸め」節: 内部は倍精度のまま）。この帯では
 *   10 進の平均と倍精度の商が半分の別の側に落ち得るので、両隣を受ける。例: 3355.4431 BTC を
 *   1 億円、3355.4432 BTC を 99,999,999 円で約定させると、10 進の平均は 99,999,999.4999999925… で
 *   四捨五入は 99,999,999 だが、倍精度の商はちょうど 99,999,999.5 になる。帯に入るのは、
 *   約定量の単位数 × 平均（価格単位）が `2^45` を超えるときだけ。帯は実装と同じく 0.25 価格単位で頭打ち
 */
export function acceptableAverages(notional: Units, executed: Units, digits: number): Units[] {
  const nearest = divRoundHalfUp(notional, executed, digits);
  const step = fromScaled(1n, digits);
  const scale = 10n ** BigInt(digits);
  // x = 平均 × 10^digits = notional × scale / executed。r = 2 × (notional × scale mod executed) と
  // おくと、x の小数部と半分の距離は |r − executed| / (2 × executed)。
  const r = (2n * notional * scale) % (2n * executed);
  const gap = r > executed ? r - executed : executed - r;
  if (gap === 0n) {
    return KNOWN_BUGS.averagePriceHalfDown ? [nearest, nearest - step] : [nearest];
  }
  // 距離 ≤ x × 2^-46  ⇔  gap × 2^46 ≤ 2 × notional × scale。実装は帯を 0.25 価格単位で
  // 頭打ちにするので、距離 ≤ 0.25  ⇔  2 × gap ≤ executed も求める。
  if (gap * 2n ** 46n <= 2n * notional * scale && 2n * gap <= executed) {
    // 半分より下なら四捨五入は切り下げなので上も、上なら切り上げなので下も受ける。
    return [nearest, r < executed ? nearest + step : nearest - step];
  }
  return [nearest];
}

/** 注文の平均約定価格として受ける文字列（`acceptableAverages()`）。未約定は `"0"` だけ。 */
export function acceptableAveragePrices(o: ModelOrder): string[] {
  if (o.executed === 0n) return ["0"];
  const digits = PAIR_SPECS[o.pair].priceDigits;
  return acceptableAverages(o.notional, o.executed, digits).map((u) => formatDec(u, digits));
}

/**
 * 注文オブジェクトの期待値。出す条件は `docs/fidelity.md` の「注文の固定フィールド」節と
 * 「注文の `canceled_at`」節をそのまま書き下す。
 */
export function expectedOrder(o: ModelOrder): Record<string, unknown> {
  const spec = PAIR_SPECS[o.pair];
  const shape: Record<string, unknown> = {
    order_id: Number(o.id),
    pair: o.pair,
    side: o.side,
    type: o.type,
    start_amount: formatDec(o.start, spec.amountDigits),
    remaining_amount: formatDec(o.start - o.executed, spec.amountDigits),
    executed_amount: formatDec(o.executed, spec.amountDigits),
    user_cancelable: isActiveStatus(o.status),
    average_price: expectedAveragePrice(o),
    ordered_at: o.orderedAt,
    expire_at: null,
    status: o.status,
  };
  if (o.type === "limit" && o.price !== null) shape.price = formatDec(o.price, spec.priceDigits);
  if (o.type === "limit") shape.post_only = false;
  if (o.canceledAt !== null) shape.canceled_at = o.canceledAt;
  return shape;
}

/** 手数料を `FEE_DIGITS` 桁へ四捨五入した値と、ちょうど半分かどうか。 */
export function feeRounding(fee: Units): { nearest: string; half: boolean; down: string } {
  const step = fromScaled(1n, FEE_DIGITS);
  const down = truncTo(fee, FEE_DIGITS);
  const rest = fee - down;
  const half = rest * 2n === step;
  const nearest = rest * 2n >= step ? down + step : down;
  return {
    nearest: formatDec(nearest, FEE_DIGITS),
    half,
    down: formatDec(down, FEE_DIGITS),
  };
}

/** 約定オブジェクトの期待値（`docs/fidelity.md` の「約定の固定フィールド」節）。 */
export function expectedTrade(t: ModelTrade): Record<string, unknown> {
  const spec = PAIR_SPECS[t.pair];
  const fee = feeRounding(t.fee).nearest;
  return {
    trade_id: Number(t.id),
    order_id: Number(t.orderId),
    pair: t.pair,
    side: t.side,
    type: t.type,
    amount: formatDec(t.amount, spec.amountDigits),
    price: formatDec(t.price, spec.priceDigits),
    // `docs/fidelity.md` の「maker / taker 表示」節: 指値は maker、成行は taker と決め打つ。
    maker_taker: t.type === "limit" ? "maker" : "taker",
    fee_amount_base: "0",
    fee_amount_quote: fee,
    fee_occurred_amount_quote: fee,
    executed_at: t.executedAt,
  };
}

/** 資産 1 つ分の金額 3 つの期待値（`docs/fidelity.md` の「残高の桁」節: 0 方向へ切り捨て、free は差）。 */
export function expectedAssetAmounts(
  model: ExactModel,
  asset: string,
): { onhand_amount: string; locked_amount: string; free_amount: string } {
  const digits = assetDigits(asset);
  const onhand = truncTo(model.balance(asset), digits);
  const locked = truncTo(model.locked(asset), digits);
  return {
    onhand_amount: formatDec(onhand, digits),
    locked_amount: formatDec(locked, digits),
    free_amount: formatDec(onhand - locked, digits),
  };
}

/** 注文の文字列 3 つと約定の文字列から、REST の値どうしの整合を確かめるための集計。 */
export function sumDec(values: string[]): Units {
  return values.reduce((acc, v) => acc + parseDec(v), 0n);
}
