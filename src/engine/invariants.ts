import {
  activeOrders,
  amountOf,
  computeLocked,
  DEFAULT_TAKER_FEE_RATE,
  issuedSeqOf,
  isTerminal,
  type PaperState,
  pairAssets,
} from "./state.ts";
import { MAX_QUANTITY } from "./transitions.ts";

/** transitions.ts の AMOUNT_EPS と同じ値だが連動しない（クランプは両辺を同じ値で動かすため）。 */
const AMOUNT_ABS_TOL = 1e-12;

const NOTIONAL_ABS_TOL = 1e-6;

/** 遷移関数だけを通った状態のずれは約定件数に依らず 1 ulp 以内なので、その 4 倍を許す。 */
const SUM_REL_TOL = 4 * Number.EPSILON;

const BALANCE_ABS_TOL = 1e-9;

const BALANCE_REL_TOL = 4 * Number.EPSILON;

/** 絶対値の許容差だけでは、大きな数量で遷移関数が作った状態まで違反になる。 */
function sumMismatch(sum: number, expected: number, absTol: number): boolean {
  const scale = Math.max(Math.abs(sum), Math.abs(expected));
  return Math.abs(sum - expected) > absTol + SUM_REL_TOL * scale;
}

/** 残高と executedNotional は見ない。遷移関数だけを通っても、約定を重ねると上限を超え得るため。 */
function quantityLimitViolations(state: PaperState): string[] {
  const violations: string[] = [];
  for (const o of state.orders) {
    const amountOver = o.startAmount > MAX_QUANTITY;
    const priceOver = o.price !== null && o.price > MAX_QUANTITY;
    if (amountOver) {
      violations.push(`quantity-limit: order ${o.id} startAmount=${o.startAmount}`);
    }
    if (priceOver) violations.push(`quantity-limit: order ${o.id} price=${o.price}`);
    if (!amountOver && !priceOver && o.price !== null && o.price * o.startAmount > MAX_QUANTITY) {
      violations.push(
        `quantity-limit: order ${o.id} price=${o.price} startAmount=${o.startAmount}`,
      );
    }
  }
  for (const t of state.trades) {
    const amountOver = t.amount > MAX_QUANTITY;
    const priceOver = t.price > MAX_QUANTITY;
    if (amountOver) violations.push(`quantity-limit: trade ${t.tradeId} amount=${t.amount}`);
    if (priceOver) violations.push(`quantity-limit: trade ${t.tradeId} price=${t.price}`);
    if (!amountOver && !priceOver && t.price * t.amount > MAX_QUANTITY) {
      violations.push(`quantity-limit: trade ${t.tradeId} price=${t.price} amount=${t.amount}`);
    }
  }
  return violations;
}

/** 丸め誤差は過去に扱った金額の大きさで決まるので、その資産を動かした約定の合計も大きさに含める。 */
function balanceTolerances(
  state: PaperState,
  locked: Record<string, number>,
  feeRate: number,
): (asset: string) => number {
  const moved = new Map<string, number>();
  const count = new Map<string, number>();
  const add = (asset: string, amount: number) => {
    moved.set(asset, (moved.get(asset) ?? 0) + Math.abs(amount));
    count.set(asset, (count.get(asset) ?? 0) + 1);
  };
  for (const t of state.trades) {
    const assets = pairAssets(t.pair);
    if (!assets) continue;
    add(assets[0], t.amount);
    add(assets[1], t.amount * t.price * (1 + Math.abs(feeRate)));
  }
  for (const o of activeOrders(state)) {
    const assets = pairAssets(o.pair);
    if (!assets) continue;
    // computeLocked() と同じ条件で数える。金額は locked の側で足すので 0 を渡す。
    if (o.side === "sell") add(assets[0], 0);
    else if (o.price != null) add(assets[1], 0);
  }
  return (asset) => {
    const scale =
      Math.abs(amountOf(state.balances, asset)) +
      Math.abs(amountOf(locked, asset)) +
      (moved.get(asset) ?? 0);
    const relative = BALANCE_REL_TOL * ((count.get(asset) ?? 0) + 1) * scale;
    // 許容差が Infinity や NaN だと比較が偽になって違反を見逃すので、そのときは絶対項だけにする。
    return Number.isFinite(relative) ? BALANCE_ABS_TOL + relative : BALANCE_ABS_TOL;
  };
}

/** 不変量 4 は 2 つの状態の比較なので見ない。注文数 × 約定数に比例するので書き込みのたびには呼ばない。 */
export function invariantViolations(
  state: PaperState,
  feeRate: number = DEFAULT_TAKER_FEE_RATE,
): string[] {
  const violations: string[] = [];

  for (const o of state.orders) {
    if (!(o.executedAmount >= 0 && o.executedAmount <= o.startAmount)) {
      violations.push(
        `1: order ${o.id} executedAmount=${o.executedAmount} startAmount=${o.startAmount}`,
      );
    }

    if (o.status === "INACTIVE" || o.status === "UNFILLED") {
      if (o.executedAmount !== 0 || isTerminal(o)) {
        violations.push(`2: order ${o.id} status=${o.status} executedAmount=${o.executedAmount}`);
      }
    }
    if (o.executedAmount === 0 && !isTerminal(o)) {
      if (o.status !== "INACTIVE" && o.status !== "UNFILLED") {
        violations.push(`2: order ${o.id} zero-exec non-terminal status=${o.status}`);
      }
    }
    if (o.status === "REJECTED" && o.executedAmount !== 0) {
      violations.push(`2: order ${o.id} REJECTED with executedAmount=${o.executedAmount}`);
    }
    if (o.status === "CANCELED_UNFILLED" && o.executedAmount !== 0) {
      violations.push(`2: order ${o.id} CANCELED_UNFILLED with executedAmount=${o.executedAmount}`);
    }
    if (o.status === "CANCELED_PARTIALLY_FILLED" && o.executedAmount <= 0) {
      violations.push(
        `2: order ${o.id} CANCELED_PARTIALLY_FILLED with executedAmount=${o.executedAmount}`,
      );
    }

    if (o.status === "FULLY_FILLED" && o.executedAmount !== o.startAmount) {
      violations.push(`3: order ${o.id} FULLY_FILLED executedAmount=${o.executedAmount}`);
    }
    if (o.executedAmount === o.startAmount && o.startAmount > 0 && o.status !== "FULLY_FILLED") {
      violations.push(`3: order ${o.id} fully executed but status=${o.status}`);
    }

    const fills = state.trades.filter((t) => t.orderId === o.id);
    const tradeSum = fills.reduce((sum, t) => sum + t.amount, 0);
    if (sumMismatch(tradeSum, o.executedAmount, AMOUNT_ABS_TOL)) {
      violations.push(`5: order ${o.id} trades=${tradeSum} executedAmount=${o.executedAmount}`);
    }
    const notionalSum = fills.reduce((sum, t) => sum + t.amount * t.price, 0);
    if (sumMismatch(notionalSum, o.executedNotional, NOTIONAL_ABS_TOL)) {
      violations.push(
        `5: order ${o.id} tradeNotional=${notionalSum} executedNotional=${o.executedNotional}`,
      );
    }
  }

  const orderIds = new Set(state.orders.map((o) => o.id));
  for (const t of state.trades) {
    if (!orderIds.has(t.orderId)) {
      violations.push(`5: trade ${t.tradeId} has no order ${t.orderId}`);
    }
  }

  const locked = computeLocked(state, feeRate);
  const toleranceOf = balanceTolerances(state, locked, feeRate);
  const keys = new Set([...Object.keys(state.balances), ...Object.keys(locked)]);
  for (const k of keys) {
    const total = amountOf(state.balances, k);
    const lockedAmount = amountOf(locked, k);
    const tolerance = toleranceOf(k);
    if (total < -tolerance) {
      violations.push(`6: balance[${k}]=${total} is negative`);
    }
    if (lockedAmount - total > tolerance) {
      violations.push(`6: locked[${k}]=${lockedAmount} exceeds balance=${total}`);
    }
  }

  return violations;
}

function duplicateIds(ids: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return new Map([...counts].filter(([, n]) => n > 1));
}

/** 安全整数を超えた採番は違反にしない（canIssue() が配らないので重複しない）。 */
function seqViolations(kind: "order" | "trade", seq: number, ids: string[]): string[] {
  const field = kind === "order" ? "nextOrderSeq" : "nextTradeSeq";
  const violations: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const n = issuedSeqOf(id);
    if (n == null || n < seq || seen.has(id)) continue;
    seen.add(id);
    violations.push(`${kind}-seq: ${field}=${seq} <= existing ${kind} id ${id}`);
  }
  return violations;
}

/** 6 本の不変量が成り立つための前提を見る。不変量に混ぜて 7 本目にしない。 */
export function preconditionViolations(state: PaperState): string[] {
  const violations: string[] = [];

  for (const [id, count] of duplicateIds(state.orders.map((o) => o.id))) {
    violations.push(`order-id: duplicate order id ${id} (${count} records)`);
  }
  for (const [id, count] of duplicateIds(state.trades.map((t) => t.tradeId))) {
    violations.push(`trade-id: duplicate trade id ${id} (${count} records)`);
  }

  violations.push(
    ...seqViolations(
      "order",
      state.nextOrderSeq,
      state.orders.map((o) => o.id),
    ),
  );
  violations.push(
    ...seqViolations(
      "trade",
      state.nextTradeSeq,
      state.trades.map((t) => t.tradeId),
    ),
  );

  for (const o of state.orders) {
    // > 0 の否定なので 0・負・NaN をまとめて拾う。
    if (!(o.startAmount > 0)) {
      violations.push(`start-amount: order ${o.id} startAmount=${o.startAmount}`);
    }
  }

  violations.push(...quantityLimitViolations(state));

  return violations;
}
