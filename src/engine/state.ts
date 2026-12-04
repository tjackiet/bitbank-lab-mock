import { z } from "zod";
import {
  type Decimal,
  fromUnits,
  isPlainDecimal,
  mulUnits,
  normalizeDecimal,
  ONE,
  sub,
  toUnits,
  unitsFromNumber,
} from "./decimal.ts";

export const ORDER_STATUSES = [
  "INACTIVE",
  "UNFILLED",
  "PARTIALLY_FILLED",
  "FULLY_FILLED",
  "CANCELED_UNFILLED",
  "CANCELED_PARTIALLY_FILLED",
  "REJECTED",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

type StatusKind = "pending" | "active" | "terminal";

/** 状態を足したらここへ載せるまで typecheck が通らない。分類を別の一覧に分けて持たない。 */
const STATUS_KIND = {
  INACTIVE: "pending",
  UNFILLED: "active",
  PARTIALLY_FILLED: "active",
  FULLY_FILLED: "terminal",
  CANCELED_UNFILLED: "terminal",
  CANCELED_PARTIALLY_FILLED: "terminal",
  REJECTED: "terminal",
} as const satisfies Record<OrderStatus, StatusKind>;

/** 正規形で書くが、読むときは末尾の 0（"0.0010"）も受け付けて正規形に直す。 */
const decimalField = z
  .string()
  .refine(isPlainDecimal, { message: "expected a decimal string" })
  .transform(normalizeDecimal);

export const OrderRecordSchema = z.object({
  id: z.string(),
  pair: z.string(),
  side: z.enum(["buy", "sell"]),
  type: z.enum(["limit", "market"]),
  price: decimalField.nullable(),
  startAmount: decimalField,
  executedAmount: decimalField,
  executedNotional: decimalField,
  status: z.enum(ORDER_STATUSES),
  orderedAt: z.string(),
  canceledAt: z.string().nullable(),
  updatedAt: z.string(),
});

export const TradeRecordSchema = z.object({
  tradeId: z.string(),
  orderId: z.string(),
  pair: z.string(),
  side: z.enum(["buy", "sell"]),
  type: z.enum(["limit", "market"]),
  amount: decimalField,
  price: decimalField,
  feeQuote: decimalField,
  makerTaker: z.enum(["maker", "taker"]),
  executedAt: z.string(),
});

/** zod 4 の .int() は安全整数を超える採番（使い切った状態ファイル）を受け付けないので使わない。 */
const anyPositiveInteger = z
  .number()
  .positive()
  .refine((n) => Number.isInteger(n), { message: "expected an integer" });

export const PaperStateSchema = z.object({
  version: z.literal(4),
  createdAt: z.string(),
  updatedAt: z.string(),
  initialJpy: decimalField,
  lastTickAt: z.string(),
  balances: z.record(z.string(), decimalField),
  orders: z.array(OrderRecordSchema),
  trades: z.array(TradeRecordSchema),
  nextOrderSeq: anyPositiveInteger,
  nextTradeSeq: anyPositiveInteger,
  /**
   * 古い形式から移行した状態の、移行前の version。書き出した後も残し、読み込みの検査をその version の規則で行う。
   * 移行は数量を丸めるので不変量がずれ得る。v4 の規則で読むと、移行後に一度書き出しただけで起動できなくなる。
   */
  migratedFrom: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
});

export type OrderRecord = z.infer<typeof OrderRecordSchema>;
export type TradeRecord = z.infer<typeof TradeRecordSchema>;
export type PaperState = z.infer<typeof PaperStateSchema>;

// bitbank の公称テイカー手数料と揃える。
export const DEFAULT_TAKER_FEE_RATE = 0.0012;

/** SessionStore.now() に寄せない。初期状態と書き出し失敗の記録時刻は仮想時計でなく実時刻が正しい。 */
export function nowIso(): string {
  return new Date(Date.now()).toISOString();
}

export function freshState(initialJpy: Decimal): PaperState {
  const now = nowIso();
  return {
    version: 4,
    createdAt: now,
    updatedAt: now,
    initialJpy,
    balances: { jpy: initialJpy },
    lastTickAt: now,
    orders: [],
    trades: [],
    nextOrderSeq: 1,
    nextTradeSeq: 1,
  };
}

export function isActive(o: OrderRecord): boolean {
  return STATUS_KIND[o.status] === "active";
}

export function isTerminal(o: OrderRecord): boolean {
  return STATUS_KIND[o.status] === "terminal";
}

export function activeOrders(state: PaperState): OrderRecord[] {
  return state.orders.filter(isActive);
}

export function remainingOf(o: OrderRecord): Decimal {
  return sub(o.startAmount, o.executedAmount);
}

/** 外向き URL のパスに入るので記号は通さない。数字は公式のペアに無いが、将来のペアに備えて許す。 */
export const PAIR_SEGMENT_RE = /^[a-z0-9]+$/;

export function pairAssets(pair: string): [string, string] | null {
  const parts = pair.split("_");
  if (parts.length !== 2) return null;
  const [base, quote] = parts;
  if (!base || !quote || base === quote) return null;
  if (!PAIR_SEGMENT_RE.test(base) || !PAIR_SEGMENT_RE.test(quote)) return null;
  return [base, quote];
}

export function parseNumericId(id: string): number | null {
  if (!/^\d+$/.test(id)) return null;
  const n = Number(id);
  return Number.isFinite(n) ? n : null;
}

/** preconditionViolations() と migrateToV3() が共有する判定。ずれると移行の出力が自分の検査に落ちる。 */
export function issuedSeqOf(id: string): number | null {
  const n = parseNumericId(id);
  if (n == null || !Number.isSafeInteger(n) || n <= 0) return null;
  return String(n) === id ? n : null;
}

/** 素の {} は constructor のような資産名で継承値を返すので、自分のキーだけを見る。 */
export function amountOf(map: Record<string, Decimal>, asset: string): Decimal {
  return Object.hasOwn(map, asset) ? map[asset] : "0";
}

/** 買いのロック額。発注時の残高判定と約定の差し引きもこの式に揃える（ずれると不変量 6 が破れる）。 */
export function buyLockUnits(price: bigint, amount: bigint, feeRate: number): bigint {
  return mulUnits(mulUnits(price, amount), ONE + unitsFromNumber(feeRate));
}

/** computeLocked() の bigint 版。Map なので資産名で継承値を拾わない。 */
export function lockedUnits(state: PaperState, feeRate: number): Map<string, bigint> {
  const locked = new Map<string, bigint>();
  for (const o of activeOrders(state)) {
    const assets = pairAssets(o.pair);
    if (!assets) continue;
    const [base, quote] = assets;
    const remaining = toUnits(o.startAmount) - toUnits(o.executedAmount);
    if (o.side === "buy") {
      if (o.price == null) continue;
      const cost = buyLockUnits(toUnits(o.price), remaining, feeRate);
      locked.set(quote, (locked.get(quote) ?? 0n) + cost);
    } else {
      locked.set(base, (locked.get(base) ?? 0n) + remaining);
    }
  }
  return locked;
}

/** feeRate は SessionStore が使う値と揃える（買いのロックは手数料込みのため）。 */
export function computeLocked(
  state: PaperState,
  feeRate: number = DEFAULT_TAKER_FEE_RATE,
): Record<string, Decimal> {
  // 呼び出し側が locked[asset] と素で引いても継承値を拾わないよう、プロトタイプを持たせない。
  const locked: Record<string, Decimal> = Object.create(null);
  for (const [asset, units] of lockedUnits(state, feeRate)) locked[asset] = fromUnits(units);
  return locked;
}

export function availableUnits(state: PaperState, asset: string, feeRate: number): bigint {
  return toUnits(amountOf(state.balances, asset)) - (lockedUnits(state, feeRate).get(asset) ?? 0n);
}

export function availableOf(
  state: PaperState,
  asset: string,
  feeRate: number = DEFAULT_TAKER_FEE_RATE,
): Decimal {
  return fromUnits(availableUnits(state, asset, feeRate));
}

/** 仮想時計を記録より前へ戻さないための基準なので、updatedAt と lastTickAt は数えない。 */
export function latestRecordMs(state: PaperState): number | null {
  let latest: number | null = null;
  const consider = (at: string | null) => {
    if (at === null) return;
    const ms = Date.parse(at);
    if (Number.isNaN(ms)) return;
    if (latest === null || ms > latest) latest = ms;
  };
  for (const o of state.orders) {
    consider(o.orderedAt);
    consider(o.canceledAt);
  }
  for (const t of state.trades) consider(t.executedAt);
  return latest;
}
