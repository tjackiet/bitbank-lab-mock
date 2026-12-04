import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { decimalFromNumber, decimalPlaces, roundDecimal } from "./decimal.ts";
import {
  invariantViolations,
  quantityLimitViolations,
  startAmountViolations,
  structuralViolations,
  unfillableOrderViolations,
} from "./invariants.ts";
import { balanceDigitsOf, precisionOf } from "./precision.ts";
import {
  DEFAULT_TAKER_FEE_RATE,
  issuedSeqOf,
  OrderRecordSchema,
  type PaperState,
  PaperStateSchema,
  TradeRecordSchema,
} from "./state.ts";
import { type Logger, noopLogger, type Result } from "./types.ts";

const PaperHistoryEntrySchemaV2 = z.object({
  id: z.string(),
  pair: z.string(),
  side: z.enum(["buy", "sell"]),
  type: z.enum(["market", "limit"]),
  amount: z.number(),
  fillPrice: z.number(),
  feeJpy: z.number(),
  filledAt: z.string(),
});

const OpenOrderSchemaV2 = z.object({
  id: z.string(),
  pair: z.string(),
  side: z.enum(["buy", "sell"]),
  type: z.literal("limit"),
  price: z.number(),
  amount: z.number(),
  createdAt: z.string(),
});

const PaperStateSchemaV1 = z.object({
  version: z.literal(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  initialJpy: z.number(),
  balances: z.record(z.string(), z.number()),
  history: z.array(PaperHistoryEntrySchemaV2),
});

const PaperStateSchemaV2 = z.object({
  version: z.literal(2),
  createdAt: z.string(),
  updatedAt: z.string(),
  initialJpy: z.number(),
  balances: z.record(z.string(), z.number()),
  history: z.array(PaperHistoryEntrySchemaV2),
  lastTickAt: z.string(),
  openOrders: z.array(OpenOrderSchemaV2),
});

/** v3 は数量を倍精度の数で持つ。数量以外のフィールドは v4 と同じ。 */
const PaperStateSchemaV3 = PaperStateSchema.extend({
  version: z.literal(3),
  initialJpy: z.number(),
  balances: z.record(z.string(), z.number()),
  orders: z.array(
    OrderRecordSchema.extend({
      price: z.number().nullable(),
      startAmount: z.number(),
      executedAmount: z.number(),
      executedNotional: z.number(),
    }),
  ),
  trades: z.array(
    TradeRecordSchema.extend({
      amount: z.number(),
      price: z.number(),
      feeQuote: z.number(),
    }),
  ),
});

const PaperStateAnySchema = z.discriminatedUnion("version", [
  PaperStateSchemaV1,
  PaperStateSchemaV2,
  PaperStateSchemaV3,
  PaperStateSchema,
]);

type PaperStateV2 = z.infer<typeof PaperStateSchemaV2>;
type PaperStateV3 = z.infer<typeof PaperStateSchemaV3>;

function migrateToV2(parsed: z.infer<typeof PaperStateSchemaV1>): PaperStateV2 {
  return {
    version: 2,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    initialJpy: parsed.initialJpy,
    balances: parsed.balances,
    history: parsed.history,
    lastTickAt: parsed.updatedAt,
    openOrders: [],
  };
}

/** 1 から探すのは、入力の id が大きくても採番を安全整数に収めるため。 */
function makeOrderIdAssigner(v2: PaperStateV2): (id: string) => string {
  // まだ通していない入力の id も避ける。避けないと後から来る id と重なる。
  const reserved = new Set<string>([
    ...v2.openOrders.map((o) => o.id),
    ...v2.history.map((h) => h.id),
  ]);
  const used = new Set<string>();
  let next = 1;
  return (id) => {
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
    let fresh = String(next);
    while (reserved.has(fresh) || used.has(fresh)) {
      next += 1;
      fresh = String(next);
    }
    next += 1;
    used.add(fresh);
    return fresh;
  };
}

function migrateToV3(v2: PaperStateV2): PaperStateV3 {
  const orders: PaperStateV3["orders"] = [];
  const trades: PaperStateV3["trades"] = [];
  const assignOrderId = makeOrderIdAssigner(v2);

  // id を保つのは先に通した方なので、取消に使う openOrders を history より先に通す。
  for (const o of v2.openOrders) {
    orders.push({
      id: assignOrderId(o.id),
      pair: o.pair,
      side: o.side,
      type: "limit",
      price: o.price,
      startAmount: o.amount,
      executedAmount: 0,
      executedNotional: 0,
      status: "UNFILLED",
      orderedAt: o.createdAt,
      canceledAt: null,
      updatedAt: o.createdAt,
    });
  }

  let tradeSeq = 1;
  for (const h of v2.history) {
    const orderId = assignOrderId(h.id);
    orders.push({
      id: orderId,
      pair: h.pair,
      side: h.side,
      type: h.type,
      price: h.type === "limit" ? h.fillPrice : null,
      startAmount: h.amount,
      executedAmount: h.amount,
      executedNotional: h.fillPrice * h.amount,
      status: "FULLY_FILLED",
      orderedAt: h.filledAt,
      canceledAt: null,
      updatedAt: h.filledAt,
    });
    trades.push({
      tradeId: String(tradeSeq),
      orderId,
      pair: h.pair,
      side: h.side,
      type: h.type,
      amount: h.amount,
      price: h.fillPrice,
      feeQuote: h.feeJpy,
      makerTaker: h.type === "limit" ? "maker" : "taker",
      executedAt: h.filledAt,
    });
    tradeSeq += 1;
  }

  // preconditionViolations() と同じ issuedSeqOf() で数える。ずれると移行の出力が自分の検査に落ちる。
  const maxIssued = orders.reduce((max, o) => {
    const n = issuedSeqOf(o.id);
    return n != null && n > max ? n : max;
  }, 0);

  return {
    version: 3,
    createdAt: v2.createdAt,
    updatedAt: v2.updatedAt,
    initialJpy: v2.initialJpy,
    lastTickAt: v2.lastTickAt,
    balances: v2.balances,
    orders,
    trades,
    nextOrderSeq: maxIssued + 1,
    nextTradeSeq: tradeSeq,
  };
}

/**
 * v3 の手数料を丸める桁で、代金の桁に足す分。状態ファイルは手数料を作った料率を持たず、起動時の料率と
 * 同じとは限らないので、料率に依らない値にする。小数 8 桁までの料率で作った手数料は、丸める桁が
 * 18 以下なら値が変わらない（decimal.ts の roundDecimal() は 18 桁を上限にする）。
 */
const V3_FEE_RATE_DIGITS = 8;

/**
 * 倍精度の誤差を除くため、各数量をそのフィールドが持ちうる桁へ四捨五入する。成行の約定価格は足の終値なので丸めない。
 * 代金は価格と数量の桁の和、手数料はさらに V3_FEE_RATE_DIGITS を足した桁へ丸める。
 */
function migrateToV4(v3: PaperStateV3): PaperState {
  const round = (n: number, digits: number) => roundDecimal(decimalFromNumber(n), digits);
  const notionalDigits = new Map<string, number>();
  const trades = v3.trades.map((t) => {
    const { amountDigits, priceDigits } = precisionOf(t.pair);
    const price = t.type === "limit" ? round(t.price, priceDigits) : decimalFromNumber(t.price);
    const digits = decimalPlaces(price) + amountDigits;
    notionalDigits.set(t.orderId, Math.max(notionalDigits.get(t.orderId) ?? 0, digits));
    return {
      ...t,
      amount: round(t.amount, amountDigits),
      price,
      feeQuote: round(t.feeQuote, digits + V3_FEE_RATE_DIGITS),
    };
  });
  const orders = v3.orders.map((o) => {
    const { amountDigits, priceDigits } = precisionOf(o.pair);
    return {
      ...o,
      price: o.price === null ? null : round(o.price, priceDigits),
      startAmount: round(o.startAmount, amountDigits),
      executedAmount: round(o.executedAmount, amountDigits),
      executedNotional: round(
        o.executedNotional,
        notionalDigits.get(o.id) ?? priceDigits + amountDigits,
      ),
    };
  });
  return {
    ...v3,
    version: 4,
    initialJpy: round(v3.initialJpy, balanceDigitsOf("jpy")),
    balances: Object.fromEntries(
      Object.entries(v3.balances).map(([asset, n]) => [asset, round(n, balanceDigitsOf(asset))]),
    ),
    orders,
    trades,
  };
}

export function migrateToLatest(parsed: z.infer<typeof PaperStateAnySchema>): PaperState {
  if (parsed.version === 4) return parsed;
  const v3 =
    parsed.version === 3
      ? parsed
      : migrateToV3(parsed.version === 1 ? migrateToV2(parsed) : parsed);
  return { ...migrateToV4(v3), migratedFrom: parsed.version };
}

// 空文字は未設定として扱う（?? ではなく真偽で見て、src/server/config.ts の読み取りと揃える）。
export function defaultStatePath(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.BITBANK_MOCK_STATE_PATH) return env.BITBANK_MOCK_STATE_PATH;
  const root = env.BITBANK_MOCK_HOME || join(homedir(), ".bitbank-mock");
  return join(root, "sessions", sessionId, "state.json");
}

export type LoadStateOptions = {
  /** SessionStore が使う値と揃える（買いのロックは手数料込みのため）。 */
  feeRate?: number;
  logger?: Logger;
};

/**
 * ID の一意性と採番の違反は、来歴に依らず読み込まない。startAmount > 0 の違反は v1 / v2 から移行したものだけ、
 * 上限と不変量の違反は移行したものすべてで、warn を出して読み込む。移行は数量を丸めるので、丸めた分だけずれ得る。
 * ただし v3 から移行したものは、約定させられない未約定の注文（unfillableOrderViolations()）があれば読み込まない。
 * 移行した状態を v4 で書き出したファイルは、migratedFrom が示す移行前の version の規則で検査する。
 */
export async function loadState(
  path: string,
  opts: LoadStateOptions = {},
): Promise<Result<PaperState | null>> {
  try {
    const buf = await readFile(path, "utf-8");
    const parsed = PaperStateAnySchema.safeParse(JSON.parse(buf));
    if (!parsed.success) {
      return { success: false, error: `invalid paper state: ${parsed.error.message}` };
    }
    const feeRate = opts.feeRate ?? DEFAULT_TAKER_FEE_RATE;
    const state = migrateToLatest(parsed.data);
    const origin = state.migratedFrom ?? 4;
    const logger = opts.logger ?? noopLogger;

    // 前提は 3 つに分けて扱う。ID と採番は来歴に依らず拒否する。startAmount > 0 は v1 / v2 由来だけ、
    // 上限は移行した状態すべてで warn にとどめる（どちらも移行の丸めで破れ得る）。
    // v3 の上限の違反のうち、約定させられない未約定の注文は拒否する。足が当たるたびにそのペアの tick が失敗し、
    // market モードではその窓のほかの注文の約定も失われるため。v1 / v2 は以前から warn で読み込んでいるので変えない。
    const startAmount = startAmountViolations(state);
    const quantityLimit = quantityLimitViolations(state);
    const rejected = [
      ...structuralViolations(state),
      ...(origin >= 3 ? startAmount : []),
      ...(origin === 4 ? quantityLimit : []),
      ...(origin === 3 ? unfillableOrderViolations(state) : []),
    ];
    if (rejected.length > 0) {
      const detail = `${rejected.length} violation(s): ${rejected.join("; ")}`;
      return { success: false, error: `paper state violates invariant preconditions: ${detail}` };
    }
    const tolerated = [...(origin < 3 ? startAmount : []), ...(origin < 4 ? quantityLimit : [])];
    if (tolerated.length > 0) {
      const detail = `${tolerated.length} violation(s): ${tolerated.join("; ")}`;
      // id に含まれる改行でログの行が分かれないよう、warn では JSON 文字列にして出す。
      logger.warn(
        `migrated paper state violates invariant preconditions: ${JSON.stringify(detail)}`,
      );
    }

    const violations = invariantViolations(state, feeRate);
    if (violations.length > 0) {
      const detail = `${violations.length} violation(s): ${violations.join("; ")}`;
      if (origin === 4) {
        return { success: false, error: `paper state violates invariants: ${detail}` };
      }
      logger.warn(`migrated paper state violates invariants: ${JSON.stringify(detail)}`);
    }
    return { success: true, data: state };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { success: true, data: null };
    const msg = e instanceof Error ? e.message : String(e);
    return { success: false, error: `failed to read paper state: ${msg}` };
  }
}

export type SaveStateOptions = {
  logger?: Logger;
};

/** mkdir -p が新しく作った段は、そのエントリが残るよう親まで fsync する。 */
function dirsToSync(path: string, created: string | undefined): string[] {
  const dirs = [dirname(path)];
  if (created === undefined) return dirs;
  let dir = dirs[0];
  while (dir !== created) {
    const parent = dirname(dir);
    // created が祖先でないときの保険。
    if (parent === dir) return dirs;
    dirs.push(parent);
    dir = parent;
  }
  dirs.push(dirname(created));
  return dirs;
}

/** fsync できない環境もあるので、失敗を書き込みの失敗にしない。 */
async function syncDirectory(dir: string): Promise<Result<true>> {
  try {
    const dh = await open(dir, "r");
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
    return { success: true, data: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { success: false, error: msg };
  }
}

/** orphanTempPattern() と対になっている。片方だけ変えると掃除が黙って効かなくなる。 */
function tempFilePath(path: string): string {
  // Math.random() が 0 を返すと乱数の段が空になり、掃除が拾えない名前になる。
  const rand = Math.random().toString(36).slice(2, 10) || "0";
  return `${path}.${process.pid}.${rand}.tmp`;
}

/** 利用者のファイルを消さないよう、tempFilePath() が作りうる形だけに一致させる。 */
function orphanTempPattern(path: string): RegExp {
  const escaped = basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped}\\.[1-9]\\d*\\.[a-z0-9]{1,8}\\.tmp$`);
}

function finiteNumbersOnly(key: string, value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`state has a non-finite number at ${JSON.stringify(key)}`);
  }
  return value;
}

/** 戻り値は状態ファイルが置かれたかだけを表す。ディレクトリの fsync やログの失敗では失敗にしない。 */
export async function saveState(
  path: string,
  state: PaperState,
  opts: SaveStateOptions = {},
): Promise<Result<true>> {
  // JSON は NaN / Infinity を null と書き、次の起動で読めなくなるので、含む状態は書かない。
  let data: string;
  try {
    data = `${JSON.stringify(state, finiteNumbersOnly, 2)}\n`;
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
  const tmp = tempFilePath(path);
  // warn は try を出てから呼ぶ。logger が投げても、成立した書き込みを失敗として返さないため。
  let dirSyncFailure: { dir: string; error: string } | null = null;
  try {
    const created = await mkdir(dirname(path), { recursive: true });
    // "wx" で、置かれていたファイル（シンボリックリンクを含む）を上書きしない。
    const fh = await open(tmp, "wx", 0o600);
    try {
      try {
        await fh.writeFile(data);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmp, path);
    } catch (e) {
      // 自分で作った一時ファイルだけ片付ける。open に失敗した時点では消さない。
      await unlink(tmp).catch(() => {});
      throw e;
    }
    for (const dir of dirsToSync(path, created)) {
      const synced = await syncDirectory(dir);
      if (!synced.success && dirSyncFailure === null) {
        dirSyncFailure = { dir, error: synced.error };
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { success: false, error: `failed to write paper state: ${msg}` };
  }
  // パスもエラーメッセージも利用者の入力を含むので、改行でログの行を割られないよう JSON で包む。
  if (dirSyncFailure !== null) {
    try {
      (opts.logger ?? noopLogger).warn(
        `state dir fsync failed for ${JSON.stringify(dirSyncFailure.dir)}: ` +
          `${JSON.stringify(dirSyncFailure.error)}; the rename may not survive an OS crash`,
      );
    } catch {
      // 標準出力が閉じた後の console.warn は EPIPE で投げるが、書き込みは成立しているので無視する。
    }
  }
  return { success: true, data: true };
}

export type SweepOrphanTempFilesOptions = {
  logger?: Logger;
};

/** ロックファイルを持ってから呼ぶ。他のプロセスが書いている途中の一時ファイルを消さないため。 */
export async function sweepOrphanTempFiles(
  path: string,
  opts: SweepOrphanTempFilesOptions = {},
): Promise<number> {
  const dir = dirname(path);
  const pattern = orphanTempPattern(path);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    warnQuietly(
      opts.logger,
      `failed to list ${JSON.stringify(dir)} for orphan temp files: ` +
        `${JSON.stringify(e instanceof Error ? e.message : String(e))}`,
    );
    return 0;
  }

  let removed = 0;
  const failures: string[] = [];
  for (const name of entries) {
    if (!pattern.test(name)) continue;
    try {
      await unlink(join(dir, name));
      removed++;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      failures.push(name);
    }
  }

  if (failures.length > 0) {
    warnQuietly(
      opts.logger,
      `failed to remove ${failures.length} orphan temp file(s) in ${JSON.stringify(dir)}`,
    );
  }
  return removed;
}

function warnQuietly(logger: Logger | undefined, message: string): void {
  try {
    (logger ?? noopLogger).warn(message);
  } catch {
    /* ログに出せなくても続ける */
  }
}
