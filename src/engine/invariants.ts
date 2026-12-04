import { fromUnits, mulUnits, toUnits } from "./decimal.ts";
import {
  amountOf,
  DEFAULT_TAKER_FEE_RATE,
  isActive,
  issuedSeqOf,
  isTerminal,
  lockedUnits,
  type PaperState,
  remainingOf,
} from "./state.ts";
import { MAX_QUANTITY_UNITS } from "./transitions.ts";

/**
 * 前提のうち上限を見る。残高と executedNotional は見ない。遷移関数だけを通っても、約定を重ねると上限を超え得るため。
 * v3 は倍精度で判定していたので、移行した状態は正確な積で初めて上限を超えることがある。
 */
export function quantityLimitViolations(state: PaperState): string[] {
  const violations: string[] = [];
  const over = (d: string) => toUnits(d) > MAX_QUANTITY_UNITS;
  const productOver = (a: string, b: string) =>
    mulUnits(toUnits(a), toUnits(b)) > MAX_QUANTITY_UNITS;
  for (const o of state.orders) {
    const amountOver = over(o.startAmount);
    const priceOver = o.price !== null && over(o.price);
    if (amountOver) {
      violations.push(`quantity-limit: order ${o.id} startAmount=${o.startAmount}`);
    }
    if (priceOver) violations.push(`quantity-limit: order ${o.id} price=${o.price}`);
    if (!amountOver && !priceOver && o.price !== null && productOver(o.price, o.startAmount)) {
      violations.push(
        `quantity-limit: order ${o.id} price=${o.price} startAmount=${o.startAmount}`,
      );
    }
  }
  for (const t of state.trades) {
    const amountOver = over(t.amount);
    const priceOver = over(t.price);
    if (amountOver) violations.push(`quantity-limit: trade ${t.tradeId} amount=${t.amount}`);
    if (priceOver) violations.push(`quantity-limit: trade ${t.tradeId} price=${t.price}`);
    if (!amountOver && !priceOver && productOver(t.price, t.amount)) {
      violations.push(`quantity-limit: trade ${t.tradeId} price=${t.price} amount=${t.amount}`);
    }
  }
  return violations;
}

/**
 * 前提の上限のうち、未約定の指値で、価格か残量の代金が上限を超えるものを見る。fillOrder() が受け付けないので約定させられず、
 * 足が当たると runTick() がそのペアの tick を丸ごと失敗にする。終端状態の注文と約定の記録は約定に使わないので見ない。
 */
export function unfillableOrderViolations(state: PaperState): string[] {
  const violations: string[] = [];
  for (const o of state.orders) {
    if (!isActive(o) || o.price === null) continue;
    const price = toUnits(o.price);
    const remaining = remainingOf(o);
    if (price > MAX_QUANTITY_UNITS || mulUnits(price, toUnits(remaining)) > MAX_QUANTITY_UNITS) {
      violations.push(
        `quantity-limit: active order ${o.id} price=${o.price} remaining=${remaining}`,
      );
    }
  }
  return violations;
}

/** 不変量 4 は 2 つの状態の比較なので見ない。注文数 × 約定数に比例するので書き込みのたびには呼ばない。 */
export function invariantViolations(
  state: PaperState,
  feeRate: number = DEFAULT_TAKER_FEE_RATE,
): string[] {
  const violations: string[] = [];

  for (const o of state.orders) {
    const start = toUnits(o.startAmount);
    const executed = toUnits(o.executedAmount);
    if (!(executed >= 0n && executed <= start)) {
      violations.push(
        `1: order ${o.id} executedAmount=${o.executedAmount} startAmount=${o.startAmount}`,
      );
    }

    const notStarted = o.status === "INACTIVE" || o.status === "UNFILLED";
    if (notStarted && executed !== 0n) {
      violations.push(`2: order ${o.id} status=${o.status} executedAmount=${o.executedAmount}`);
    }
    if (!notStarted && executed === 0n && !isTerminal(o)) {
      violations.push(`2: order ${o.id} zero-exec non-terminal status=${o.status}`);
    }
    if (o.status === "REJECTED" && executed !== 0n) {
      violations.push(`2: order ${o.id} REJECTED with executedAmount=${o.executedAmount}`);
    }
    if (o.status === "CANCELED_UNFILLED" && executed !== 0n) {
      violations.push(`2: order ${o.id} CANCELED_UNFILLED with executedAmount=${o.executedAmount}`);
    }
    if (o.status === "CANCELED_PARTIALLY_FILLED" && executed <= 0n) {
      violations.push(
        `2: order ${o.id} CANCELED_PARTIALLY_FILLED with executedAmount=${o.executedAmount}`,
      );
    }

    if (o.status === "FULLY_FILLED" && executed !== start) {
      violations.push(`3: order ${o.id} FULLY_FILLED executedAmount=${o.executedAmount}`);
    }
    if (executed === start && start > 0n && o.status !== "FULLY_FILLED") {
      violations.push(`3: order ${o.id} fully executed but status=${o.status}`);
    }

    const fills = state.trades.filter((t) => t.orderId === o.id);
    const tradeSum = fills.reduce((sum, t) => sum + toUnits(t.amount), 0n);
    if (tradeSum !== executed) {
      violations.push(
        `5: order ${o.id} trades=${fromUnits(tradeSum)} executedAmount=${o.executedAmount}`,
      );
    }
    const notionalSum = fills.reduce(
      (sum, t) => sum + mulUnits(toUnits(t.price), toUnits(t.amount)),
      0n,
    );
    if (notionalSum !== toUnits(o.executedNotional)) {
      violations.push(
        `5: order ${o.id} tradeNotional=${fromUnits(notionalSum)} ` +
          `executedNotional=${o.executedNotional}`,
      );
    }
  }

  const orderIds = new Set(state.orders.map((o) => o.id));
  for (const t of state.trades) {
    if (!orderIds.has(t.orderId)) {
      violations.push(`5: trade ${t.tradeId} has no order ${t.orderId}`);
    }
  }

  const locked = lockedUnits(state, feeRate);
  const keys = new Set([...Object.keys(state.balances), ...locked.keys()]);
  for (const k of keys) {
    const total = toUnits(amountOf(state.balances, k));
    const lockedAmount = locked.get(k) ?? 0n;
    if (total < 0n) {
      violations.push(`6: balance[${k}]=${fromUnits(total)} is negative`);
    }
    if (lockedAmount > total) {
      violations.push(
        `6: locked[${k}]=${fromUnits(lockedAmount)} exceeds balance=${fromUnits(total)}`,
      );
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

/**
 * 前提のうち ID の一意性と採番の整合を見る。v1 / v2 の移行は ID と採番を振り直すので、移行の出力は必ず満たす。
 * 破っていれば手で書いた状態で、取消や約定が別の記録を書き換えるので、来歴に依らず読み込まない。
 */
export function structuralViolations(state: PaperState): string[] {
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
  return violations;
}

/** 前提のうち startAmount > 0 を見る。v1 / v2 の数量は、移行で丸めると 0 になることがある。 */
export function startAmountViolations(state: PaperState): string[] {
  return state.orders
    .filter((o) => toUnits(o.startAmount) <= 0n)
    .map((o) => `start-amount: order ${o.id} startAmount=${o.startAmount}`);
}

/** 6 本の不変量が成り立つための前提を見る。不変量に混ぜて 7 本目にしない。 */
export function preconditionViolations(state: PaperState): string[] {
  return [
    ...structuralViolations(state),
    ...startAmountViolations(state),
    ...quantityLimitViolations(state),
  ];
}
