import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invariantViolations, preconditionViolations } from "../../src/engine/invariants.ts";
import {
  defaultStatePath,
  loadState,
  saveState,
  sweepOrphanTempFiles,
} from "../../src/engine/persist.ts";
import { type PaperState, remainingOf } from "../../src/engine/state.ts";
import { fillOrder, placeOrder } from "../../src/engine/transitions.ts";
import type { Logger } from "../../src/engine/types.ts";
import { loadOrInitDefault } from "../../src/store/session.ts";
import { buildOrder, buildState, buildTrade } from "./helpers.ts";

// `rename` の後のディレクトリの fsync を観測する入れ物。既定は素通しで、
// 失敗させるテストだけが dirFsync.fail を立てる。
const dirFsync = vi.hoisted(() => ({ synced: [] as string[], fail: false, failOpen: false }));
// `saveState` が実際に開いた一時ファイルのパス。掃除の正規表現が、生成側の名前と
// 本当に対になっているかを見るために使う（名前を手で書くとその検査にならない）。
const tempOpens = vi.hoisted(() => ({ paths: [] as string[] }));
// 状態ディレクトリが読めない場合。root ではパーミッションが効かないので差し替える。
const readdirFail = vi.hoisted(() => ({ code: null as string | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    /**
     * `open` を包み、ディレクトリの handle の `sync()` だけを観測・失敗させる。
     *
     * 包むのは `"r"` で開いたときだけである。`saveState` はディレクトリを `"r"`、
     * 一時ファイルを `"wx"` で開き、状態の読み込みは `readFile` を通るので混ざらない。
     *
     * **観測と `dirFsync.fail` の注入は `sync()` の側で行う。** `open` の時点で拾うと、
     * fsync を呼ばずに `open` と `close` だけする退行をテストが素通しする（実際に
     * `syncDirectory()` から `dh.sync()` を外して 40 件すべて通ることを確認した）。
     * 固定したいのは「ディレクトリを開いたこと」ではなく「fsync したこと」である。
     *
     * `dirFsync.failOpen` だけは `open` の側で投げる。実際の fs のエラーは**対象のパスを
     * 生のまま含む**（`ENOENT: ..., open '/a\nb'`）ので、ログの組み立てがそれを包んで
     * いるかは、パス入りのメッセージが出る経路でしか検査できない。
     */
    open: async (p: Parameters<typeof actual.open>[0], flags?: unknown, mode?: unknown) => {
      if (flags === "r" && dirFsync.failOpen) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${String(p)}'`), {
          code: "ENOENT",
        });
      }
      const fh = await actual.open(p, flags as never, mode as never);
      if (flags === "wx") tempOpens.paths.push(String(p));
      if (flags !== "r") return fh;
      return new Proxy(fh, {
        get(target, prop) {
          if (prop === "sync") {
            return async () => {
              dirFsync.synced.push(String(p));
              if (dirFsync.fail) {
                throw Object.assign(new Error("EINVAL: invalid argument, fsync"), {
                  code: "EINVAL",
                });
              }
              return target.sync();
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      if (readdirFail.code !== null) {
        throw Object.assign(new Error(`${readdirFail.code}: cannot read dir`), {
          code: readdirFail.code,
        });
      }
      return actual.readdir(...args);
    },
  };
});

const V1_STATE = {
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  initialJpy: 1_000_000,
  balances: { jpy: 994_000, btc: 0.001 },
  history: [
    {
      id: "7",
      pair: "btc_jpy",
      side: "buy",
      type: "market",
      amount: 0.001,
      fillPrice: 5_000_000,
      feeJpy: 6,
      filledAt: "2026-01-01T12:00:00.000Z",
    },
  ],
};

// 売り注文の量は btc 残高（0.001）以下でなければならない。v2 のエンジンも発注時に
// availableOf でロックを見ていたので、これを超える openOrders は v2 では作れない。
// 超えていると移行後に不変量 6（locked <= 残高）を破り、書き戻した v4 が読めなくなる。
const V2_STATE = {
  ...V1_STATE,
  version: 2,
  lastTickAt: "2026-01-02T00:00:00.000Z",
  openOrders: [
    {
      id: "9",
      pair: "btc_jpy",
      side: "sell",
      type: "limit",
      price: 6_000_000,
      amount: 0.001,
      createdAt: "2026-01-02T00:00:00.000Z",
    },
  ],
};

// スキーマは通るが不変量を破る v4 の状態。注文 1 件で executedAmount > startAmount、
// status は UNFILLED、trades は空、jpy 残高は負。不変量 1 / 2 / 5 / 5 / 6 / 6 を破る。
const INVARIANT_BREAKING = buildState({
  balances: { jpy: -500_000 },
  orders: [buildOrder({ executedAmount: 0.005, executedNotional: 25_000 })],
  trades: [],
});

// 移行の結果が不変量を破る v2。売り 0.002 btc に対し btc 残高は 0.001 しかない。
// v2 のエンジンはこの発注を INSUFFICIENT_FUNDS で断ったので、v2 が書いた state には
// 現れないが、手で書かれた state や別実装が書いた state では起こり得る。
const V2_OVERSOLD = {
  ...V2_STATE,
  openOrders: [
    {
      id: "9",
      pair: "btc_jpy",
      side: "sell",
      type: "limit",
      price: 6_000_000,
      amount: 0.002,
      createdAt: "2026-01-02T00:00:00.000Z",
    },
  ],
};

/** warn を配列へ溜めるロガー。移行時の警告を検査するために使う。 */
function collectingLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  return { logger: { warn: (m) => warnings.push(m), info: () => {} }, warnings };
}

describe("loadState", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-load-"));
    path = join(dir, "state.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("ファイルが無ければ null を返す（新規セッション）", async () => {
    const r = await loadState(path);
    expect(r).toEqual({ success: true, data: null });
  });

  // 壊れた state を黙って初期化すると、受理済みの注文が消えたまま起動してしまう。
  // 読めない state は必ず失敗として返し、loadOrInitDefault は throw する。
  const broken: Array<[string, string]> = [
    ["不正な JSON", "{ orders: [] "],
    ["空ファイル", ""],
    ["スキーマ違反（未知の version）", JSON.stringify({ version: 99, orders: [] })],
    ["スキーマ違反（必須フィールド欠落）", JSON.stringify({ version: 4, orders: [] })],
    ["v4 の数量が数値", JSON.stringify({ ...buildState(), balances: { jpy: 1_000_000 } })],
    ["v4 の数量が指数表記", JSON.stringify({ ...buildState(), balances: { jpy: "1e6" } })],
    [
      "v4 の数量の小数部が 19 桁",
      JSON.stringify({ ...buildState(), balances: { jpy: "0.0000000000000000001" } }),
    ],
    [
      "途中で切れたファイル",
      `${JSON.stringify(buildState({ orders: [buildOrder()] }), null, 2)}\n`.slice(0, 120),
    ],
  ];

  for (const [name, content] of broken) {
    it(`${name} では fail-closed になり、初期状態へ戻さない`, async () => {
      await writeFile(path, content, "utf-8");
      const r = await loadState(path);
      expect(r.success).toBe(false);

      await expect(loadOrInitDefault("1000000", { path })).rejects.toThrow();
      // 起動に失敗しても壊れたファイルはそのまま残す（調査できるように）。
      expect(await readFile(path, "utf-8")).toBe(content);
    });
  }
});

describe("読み込み時の不変量検査", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-invariants-"));
    path = join(dir, "state.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // スキーマだけでは負の remaining_amount を持つ状態が通ってしまう。壊れた JSON と
  // 同じ fail-closed に揃え、不変量を破る状態では起動させない。
  it("不変量を破る v4 の state では fail-closed になる", async () => {
    const content = `${JSON.stringify(INVARIANT_BREAKING, null, 2)}\n`;
    await writeFile(path, content, "utf-8");

    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("paper state violates invariants");
    // どの不変量のどの注文かが分かること（invariantViolations の文字列をそのまま出す）。
    expect(r.error).toContain("6 violation(s)");
    expect(r.error).toContain("1: order 1 executedAmount=0.005 startAmount=0.001");
    expect(r.error).toContain("2: order 1 status=UNFILLED executedAmount=0.005");
    expect(r.error).toContain("5: order 1 trades=0 executedAmount=0.005");
    expect(r.error).toContain("5: order 1 tradeNotional=0 executedNotional=25000");
    expect(r.error).toContain("6: balance[jpy]=-500000 is negative");
    expect(r.error).toContain("6: locked[jpy]=");

    // 起動も失敗し、違反の内容はそのまま throw されるメッセージに乗る。
    await expect(loadOrInitDefault("1000000", { path })).rejects.toThrow(
      /1: order 1 executedAmount=0.005 startAmount=0.001/,
    );
    // 壊れたファイルは直さず、消さずに残す。
    expect(await readFile(path, "utf-8")).toBe(content);
  });

  // 不変量 6 の検査は資産キーで残高とロックを引く。`constructor` という資産名では
  // Object.prototype の継承値を掴んで比較が NaN になり、この state が素通りしていた。
  it("資産名が Object.prototype のキーでも fail-closed になる", async () => {
    const state = buildState({
      balances: { jpy: 1_000_000 },
      orders: [
        buildOrder({
          id: "1",
          side: "sell",
          pair: "constructor_jpy",
          price: 100,
          startAmount: 999,
        }),
      ],
    });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("6: locked[constructor]=999 exceeds balance=0");
    await expect(loadOrInitDefault("1000000", { path })).rejects.toThrow(/locked\[constructor\]/);
  });

  it("不変量を満たす v4 の state では起動する", async () => {
    const state = buildState({
      balances: { jpy: 9_995_000, btc: 0.001 },
      orders: [
        buildOrder({ status: "FULLY_FILLED", executedAmount: 0.001, executedNotional: 5_000 }),
        buildOrder({ id: "2", side: "sell", price: 6_000_000, startAmount: 0.001 }),
      ],
      trades: [buildTrade()],
      nextOrderSeq: 3,
      nextTradeSeq: 2,
    });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    expect(await loadState(path)).toEqual({ success: true, data: state });
    const store = await loadOrInitDefault("1000000", { path, fillMode: "manual" });
    expect(store.state()).toEqual(state);
  });

  // 残高は約定のたびに代金を引いた結果で、ロックは残量から計算し直す。残高を使い切る買いを
  // 部分約定させても、ロックは残高とちょうど等しく、書き出した状態を次の起動で読める。
  it("残高を使い切る買いを部分約定させた状態を書き出して読み戻せる", async () => {
    const placed = placeOrder(
      buildState({ balances: { jpy: 8_410_080 } }),
      { pair: "btc_jpy", side: "buy", type: "limit", amount: "8.4", price: "1000000" },
      "2026-01-01T00:00:00.000Z",
    );
    if (!placed.success) throw new Error(placed.error);
    const filled = fillOrder(placed.data.state, "1", "1000000", "0.1", "2026-01-01T00:01:00.000Z");
    if (!filled.success) throw new Error(filled.error);
    expect(filled.data.state.balances.jpy).toBe("8309960");

    expect(await saveState(path, filled.data.state)).toEqual({ success: true, data: true });
    expect(await loadState(path)).toEqual({ success: true, data: filled.data.state });
    const store = await loadOrInitDefault("1000000", { path, fillMode: "manual" });
    expect(store.state()).toEqual(filled.data.state);
  });

  // 不変量 6 のロック額は手数料込みなので、SessionStore と同じ手数料率で判定しないと
  // 境界の注文で結果が変わる。loadOrInitDefault は opts.feeRate をそのまま渡す。
  it("不変量 6 の判定には呼び出し側の手数料率を使う", async () => {
    const state = buildState({
      balances: { jpy: 10_000 },
      orders: [buildOrder({ price: 5_000_000, startAmount: 0.002 })],
    });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    // 既定の手数料率では手数料の分だけロックが残高を超える。
    const withFee = await loadState(path);
    expect(withFee.success).toBe(false);
    if (withFee.success) throw new Error("unreachable");
    expect(withFee.error).toContain("6: locked[jpy]=");
    await expect(loadOrInitDefault("1000000", { path })).rejects.toThrow();

    // 手数料 0 の store ではロックはちょうど残高に等しく、違反ではない。
    expect(await loadState(path, { feeRate: 0 })).toEqual({ success: true, data: state });
    const store = await loadOrInitDefault("1000000", { path, feeRate: 0, fillMode: "manual" });
    expect(store.state()).toEqual(state);
  });

  // 移行の入力は本モックが書いたとは限らない。ここで落とすと旧 state の利用者が
  // 起動できなくなるので、移行の結果が破っている場合は warn だけ出して起動する。
  it("移行の結果が不変量を破るときは warn を出して起動する", async () => {
    await writeFile(path, `${JSON.stringify(V2_OVERSOLD, null, 2)}\n`, "utf-8");

    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    expect(r.success).toBe(true);
    if (!r.success || !r.data) throw new Error("unreachable");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("migrated paper state violates invariants");
    expect(warnings[0]).toContain("6: locked[btc]=0.002 exceeds balance=0.001");

    // 移行後の v4 を書き戻しても、移行前の v2 の規則で検査するので、次の起動も warn にとどまる。
    expect(r.data.migratedFrom).toBe(2);
    expect(await saveState(path, r.data)).toEqual({ success: true, data: true });
    const second = await loadState(path, { logger });
    expect(second.success).toBe(true);
    if (!second.success || !second.data) throw new Error("unreachable");
    expect(second.data).toEqual(r.data);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("6: locked[btc]=0.002 exceeds balance=0.001");
  });

  // ID の重複や採番の不整合は移行の出力に現れない。手で書いた migratedFrom で検査を緩めると、
  // 取消や約定が同じ ID の別の記録まで書き換えるので、来歴に依らず起動しない。
  it.each([1, 2, 3])(
    "migratedFrom: %s でも、ID の重複と採番の不整合では起動しない",
    async (from) => {
      const duplicated = buildState({
        orders: [
          buildOrder(),
          buildOrder({ status: "CANCELED_UNFILLED", canceledAt: "2026-01-01T00:00:00.000Z" }),
        ],
        migratedFrom: from as 1 | 2 | 3,
      });
      await writeFile(path, `${JSON.stringify(duplicated, null, 2)}\n`, "utf-8");
      const dup = await loadState(path);
      expect(dup.success).toBe(false);
      if (dup.success) throw new Error("unreachable");
      expect(dup.error).toContain("order-id: duplicate order id 1 (2 records)");

      const stale = buildState({
        orders: [
          buildOrder({ status: "CANCELED_UNFILLED", canceledAt: "2026-01-01T00:00:00.000Z" }),
        ],
        nextOrderSeq: 1,
        migratedFrom: from as 1 | 2 | 3,
      });
      await writeFile(path, `${JSON.stringify(stale, null, 2)}\n`, "utf-8");
      const seq = await loadState(path);
      expect(seq.success).toBe(false);
      if (seq.success) throw new Error("unreachable");
      expect(seq.error).toContain("order-seq: nextOrderSeq=1 <= existing order id 1");
    },
  );

  // migratedFrom の無い v4 は、v4 で作った状態として不変量の違反で起動しない。
  it("migratedFrom を消した v4 は、不変量の違反で起動しない", async () => {
    await writeFile(path, `${JSON.stringify(V2_OVERSOLD, null, 2)}\n`, "utf-8");
    const r = await loadState(path);
    if (!r.success || !r.data) throw new Error("unreachable");
    const { migratedFrom: _, ...native } = r.data;
    expect(await saveState(path, native)).toEqual({ success: true, data: true });
    const second = await loadState(path);
    expect(second.success).toBe(false);
    if (second.success) throw new Error("unreachable");
    expect(second.error).toContain("paper state violates invariants");
  });

  it("不変量を満たす v2 の移行では warn を出さない", async () => {
    await writeFile(path, `${JSON.stringify(V2_STATE, null, 2)}\n`, "utf-8");
    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    expect(r.success).toBe(true);
    expect(warnings).toEqual([]);
  });
});

describe("読み込み時の前提の検査", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-precond-"));
    path = join(dir, "state.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // 同じ id が 2 件あると replaceOrder が id 一致の全件を置き換えるので、active な方への
  // 約定が終端レコードまで書き換える（不変量 4 が破れる）。runTick は同じ id を 2 回
  // applyFill へ渡すので、2 件目が失敗してその tick が丸ごと断られる。
  // 読み込みで落として、起動させない。
  it("注文 id が重複する v4 の state では fail-closed になる", async () => {
    const content = `${JSON.stringify(
      buildState({ orders: [buildOrder(), buildOrder({ status: "REJECTED" })] }),
      null,
      2,
    )}\n`;
    await writeFile(path, content, "utf-8");

    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("paper state violates invariant preconditions");
    // どの id が重なっているかがメッセージに出ること。
    expect(r.error).toContain("order-id: duplicate order id 1 (2 records)");

    await expect(loadOrInitDefault("1000000", { path })).rejects.toThrow(
      /order-id: duplicate order id 1 \(2 records\)/,
    );
    // 壊れたファイルは直さず、消さずに残す。
    expect(await readFile(path, "utf-8")).toBe(content);
  });

  // trade id の重複は trade_history に同じ trade_id の 2 行として出る。
  it("trade id が重複する v4 の state では fail-closed になる", async () => {
    const state = buildState({
      orders: [
        buildOrder({ status: "FULLY_FILLED", executedAmount: 0.002, executedNotional: 10_000 }),
      ],
      trades: [buildTrade(), buildTrade()],
    });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("trade-id: duplicate trade id 1 (2 records)");
    await expect(loadOrInitDefault("1000000", { path })).rejects.toThrow(
      /trade-id: duplicate trade id 1/,
    );
  });

  // この state 自身に重複は無いが、採番が id 5 に追いつく発注で重複が生まれる。
  // 重複してから落とすのでは遅いので、採番と既存 id の食い違いを読み込みで落とす。
  it("nextOrderSeq が既存の注文 id 以下の state では fail-closed になる", async () => {
    const state = buildState({
      balances: { jpy: 10_000_000, btc: 1 },
      orders: [buildOrder({ id: "5", side: "sell" })],
      nextOrderSeq: 3,
    });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    // どのフィールドがどの id と食い違っているかが出ること。
    expect(r.error).toContain("order-seq: nextOrderSeq=3 <= existing order id 5");
    await expect(loadOrInitDefault("1000000", { path })).rejects.toThrow(
      /order-seq: nextOrderSeq=3 <= existing order id 5/,
    );
  });

  it("nextTradeSeq が既存の trade id 以下の state でも fail-closed になる", async () => {
    const state = buildState({
      orders: [
        buildOrder({ status: "FULLY_FILLED", executedAmount: 0.001, executedNotional: 5_000 }),
      ],
      trades: [buildTrade({ tradeId: "2" })],
      nextTradeSeq: 2,
    });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("trade-seq: nextTradeSeq=2 <= existing trade id 2");
  });

  // 採番の飽和は配る側（transitions.ts の canIssue）が止めるので、読み込みでは落とさない。
  // ここで落とすと、遷移関数だけを通って作った状態が次の起動で読めなくなる。
  // `nextOrderSeq = Number.MAX_SAFE_INTEGER` の state は id 9007199254740991 を 1 件配れて、
  // そのとき書き出される採番は 9007199254740992 になるため。
  it("採番を使い切った直後の状態を書き出して読み戻せる", async () => {
    const seed = buildState({
      balances: { jpy: 1_000_000_000_000, btc: 1_000_000 },
      nextOrderSeq: Number.MAX_SAFE_INTEGER,
    });
    const placed = placeOrder(
      seed,
      { pair: "btc_jpy", side: "sell", type: "limit", amount: "0.001", price: "6000000" },
      "2026-01-01T00:00:00.000Z",
      undefined,
      0,
    );
    if (!placed.success) throw new Error(placed.error);
    expect(placed.data.order.id).toBe("9007199254740991");
    expect(placed.data.state.nextOrderSeq).toBe(Number.MAX_SAFE_INTEGER + 1);

    expect(await saveState(path, placed.data.state)).toEqual({ success: true, data: true });
    expect(await loadState(path, { feeRate: 0 })).toEqual({
      success: true,
      data: placed.data.state,
    });
    // 起動もでき、以後の発注だけが断られる（重複 id は配らない）。
    const store = await loadOrInitDefault("1000000", { path, feeRate: 0, fillMode: "manual" });
    expect(store.state().nextOrderSeq).toBe(Number.MAX_SAFE_INTEGER + 1);
  });

  it("trade の採番を使い切った直後の状態も読み戻せる", async () => {
    const seed = buildState({
      balances: { jpy: 1_000_000_000_000, btc: 1_000_000 },
      orders: [buildOrder({ side: "sell" })],
      nextTradeSeq: Number.MAX_SAFE_INTEGER,
    });
    const filled = fillOrder(seed, "1", "5000000", "0.001", "2026-01-01T00:01:00.000Z", 0);
    if (!filled.success) throw new Error(filled.error);
    expect(filled.data.trade?.tradeId).toBe("9007199254740991");
    expect(filled.data.state.nextTradeSeq).toBe(Number.MAX_SAFE_INTEGER + 1);

    expect(await saveState(path, filled.data.state)).toEqual({ success: true, data: true });
    expect(await loadState(path, { feeRate: 0 })).toEqual({
      success: true,
      data: filled.data.state,
    });
  });

  // 残量 0 のまま永遠に active で、fillOrder が非正の量を断るので約定させる手段が無い。
  it("startAmount == 0 の UNFILLED 注文を含む state では fail-closed になる", async () => {
    const state = buildState({ orders: [buildOrder({ startAmount: 0 })] });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("start-amount: order 1 startAmount=0");
    await expect(loadOrInitDefault("1000000", { path })).rejects.toThrow(
      /start-amount: order 1 startAmount=0/,
    );
  });

  // 発注が受け付けない数量を手で書いた状態。約定させると代金が上限を超えるので、
  // `fillOrder` が毎回失敗して注文が残り続ける。
  it("数量が上限を超える注文を含む state では fail-closed になる", async () => {
    const state = buildState({
      balances: { jpy: 10_000_000, btc: 1e16 },
      orders: [buildOrder({ side: "sell", startAmount: 1e16, price: 1 })],
    });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("paper state violates invariant preconditions");
    expect(r.error).toContain("quantity-limit: order 1 startAmount=10000000000000000");
  });

  // 残高は検査しない。上限を超える残高は約定の積み重ねでも生じるので、読めないと困る。
  it("残高が上限を超えていても読める", async () => {
    const state = buildState({ balances: { jpy: 2e15 } });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
    expect(await loadState(path)).toEqual({ success: true, data: state });
  });

  // 前提を落とすときは不変量の違反を並べない（id が重複していると `5: order 1 ...` が
  // どちらのレコードの話か定まらないため）。
  it("前提が破れているときは不変量の違反を並べない", async () => {
    const state = buildState({
      balances: { jpy: -1 },
      orders: [buildOrder(), buildOrder({ status: "REJECTED" })],
    });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("order-id: duplicate order id 1");
    expect(r.error).not.toContain("6: balance[jpy]");
  });

  it("前提を満たす v4 の state では引き続き起動する", async () => {
    const state = buildState({
      balances: { jpy: 9_995_000, btc: 0.001 },
      orders: [
        buildOrder({ status: "FULLY_FILLED", executedAmount: 0.001, executedNotional: 5_000 }),
        buildOrder({ id: "2", side: "sell", price: 6_000_000 }),
      ],
      trades: [buildTrade()],
    });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf-8");

    expect(await loadState(path)).toEqual({ success: true, data: state });
    const store = await loadOrInitDefault("1000000", { path, fillMode: "manual" });
    expect(store.state()).toEqual(state);
  });
});

/** v4 の状態を、数量を倍精度の数で持つ v3 の形にする。 */
function toV3(state: PaperState) {
  return {
    ...state,
    version: 3,
    initialJpy: Number(state.initialJpy),
    balances: Object.fromEntries(Object.entries(state.balances).map(([k, v]) => [k, Number(v)])),
    orders: state.orders.map((o) => ({
      ...o,
      price: o.price === null ? null : Number(o.price),
      startAmount: Number(o.startAmount),
      executedAmount: Number(o.executedAmount),
      executedNotional: Number(o.executedNotional),
    })),
    trades: state.trades.map((t) => ({
      ...t,
      amount: Number(t.amount),
      price: Number(t.price),
      feeQuote: Number(t.feeQuote),
    })),
  };
}

const V3_ORDER = {
  id: "1",
  pair: "btc_jpy",
  side: "buy",
  type: "limit",
  status: "FULLY_FILLED",
  orderedAt: "2026-01-01T00:00:00.000Z",
  canceledAt: null,
  updatedAt: "2026-01-01T00:02:00.000Z",
};

const V3_TRADE = {
  orderId: "1",
  pair: "btc_jpy",
  side: "buy",
  type: "limit",
  makerTaker: "maker",
  executedAt: "2026-01-01T00:01:00.000Z",
};

describe("v3 からの移行", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-v3-"));
    path = join(dir, "state.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("倍精度の誤差を、フィールドごとの桁へ四捨五入して取り除く", async () => {
    const v3 = {
      ...toV3(buildState()),
      initialJpy: 1_000_000,
      // 999984.982 から倍精度の誤差ほどずれた値。リテラルで書くと lint が桁落ちとみなすので、差で作る。
      balances: { jpy: 999_984.982 - 1e-10, btc: 0.1 + 0.2 },
      orders: [
        {
          ...V3_ORDER,
          price: 49.999999999,
          startAmount: 0.1 + 0.2,
          executedAmount: 0.1 + 0.2,
          executedNotional: 15.000000000000002,
        },
      ],
      trades: [
        { ...V3_TRADE, tradeId: "1", amount: 0.1, price: 50, feeQuote: 0.006 },
        { ...V3_TRADE, tradeId: "2", amount: 0.2, price: 50, feeQuote: 0.012000000000000002 },
      ],
      nextOrderSeq: 2,
      nextTradeSeq: 3,
    };
    await writeFile(path, `${JSON.stringify(v3, null, 2)}\n`, "utf-8");

    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    if (!r.success || !r.data) throw new Error("移行に失敗した");
    expect(warnings).toEqual([]);
    expect(r.data.version).toBe(4);
    expect(r.data.initialJpy).toBe("1000000");
    expect(r.data.balances).toEqual({ jpy: "999984.982", btc: "0.3" });
    expect(r.data.orders[0]).toMatchObject({
      price: "50",
      startAmount: "0.3",
      executedAmount: "0.3",
      executedNotional: "15",
    });
    expect(r.data.trades.map((t) => [t.amount, t.price, t.feeQuote])).toEqual([
      ["0.1", "50", "0.006"],
      ["0.2", "50", "0.012"],
    ]);

    // 書き戻すと v4 になり、読み直しても変わらない。
    expect(await saveState(path, r.data)).toEqual({ success: true, data: true });
    expect(JSON.parse(await readFile(path, "utf-8")).version).toBe(4);
    expect(await loadState(path)).toEqual({ success: true, data: r.data });
  });

  // 成行の約定価格は足の終値で、ペアの価格の桁に載るとは限らない（桁を登録していないペア）。
  it("成行の約定価格は丸めず、代金と手数料はその桁に合わせる", async () => {
    const v3 = {
      ...toV3(buildState()),
      initialJpy: 1_000_000,
      balances: { jpy: 999_914.7748524, xrp: 1 },
      orders: [
        {
          ...V3_ORDER,
          pair: "xrp_jpy",
          type: "market",
          price: null,
          startAmount: 1,
          executedAmount: 1,
          executedNotional: 85.123,
        },
      ],
      trades: [
        {
          ...V3_TRADE,
          tradeId: "1",
          pair: "xrp_jpy",
          type: "market",
          makerTaker: "taker",
          amount: 1,
          price: 85.123,
          feeQuote: 0.10214759999999999,
        },
      ],
      nextOrderSeq: 2,
      nextTradeSeq: 2,
    };
    await writeFile(path, `${JSON.stringify(v3, null, 2)}\n`, "utf-8");

    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    if (!r.success || !r.data) throw new Error("移行に失敗した");
    expect(warnings).toEqual([]);
    expect(r.data.orders[0]?.executedNotional).toBe("85.123");
    expect(r.data.trades[0]).toMatchObject({ price: "85.123", feeQuote: "0.1021476" });
    expect(r.data.balances).toEqual({ jpy: "999914.7748524", xrp: "1" });
  });

  // 状態ファイルは手数料を作った料率を持たない。起動時の料率が違っても、手数料を消さない。
  it.each([0, 0.0012])("手数料は起動時の料率（%s）に依らない桁へ丸める", async (feeRate) => {
    const v3 = {
      ...toV3(buildState()),
      balances: { jpy: 9_999_999.994994, btc: 0.0001 },
      orders: [
        {
          ...V3_ORDER,
          price: 50,
          startAmount: 0.0001,
          executedAmount: 0.0001,
          executedNotional: 0.005,
        },
      ],
      trades: [{ ...V3_TRADE, tradeId: "1", amount: 0.0001, price: 50, feeQuote: 0.000006 }],
      nextOrderSeq: 2,
      nextTradeSeq: 2,
    };
    await writeFile(path, `${JSON.stringify(v3, null, 2)}\n`, "utf-8");

    const r = await loadState(path, { feeRate });
    if (!r.success || !r.data) throw new Error("移行に失敗した");
    expect(r.data.trades[0]?.feeQuote).toBe("0.000006");
    expect(r.data.balances.jpy).toBe("9999999.994994");
  });

  // 丸めた分だけ等式がずれ得るので、v3 の不変量の違反は v1 / v2 と同じく warn にとどめる。
  it("不変量の違反は warn を出して読み込む", async () => {
    await writeFile(path, `${JSON.stringify(toV3(INVARIANT_BREAKING), null, 2)}\n`, "utf-8");
    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    expect(r.success).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("migrated paper state violates invariants");
    expect(warnings[0]).toContain("6: balance[jpy]=-500000 is negative");
  });

  // v3 の不変量の検査は許容差を持つので、v3 では違反でなかった差が、丸めた後の正確な比較で違反になり得る。
  // 移行後に一度書き出しただけで起動できなくならないよう、書き出した後も v3 の規則で読む。
  it("丸めで生じた不変量の違反は、v4 で書き出した後も warn にとどまる", async () => {
    const v3 = {
      ...toV3(buildState()),
      // ロック額 5006000 を 1.5e-8 下回る。v3 の許容差の内なので、v3 では違反でなかった。
      balances: { jpy: 5_005_999.999999985, btc: 0 },
      orders: [
        {
          ...V3_ORDER,
          status: "UNFILLED",
          price: 5_000_000,
          startAmount: 1,
          executedAmount: 0,
          executedNotional: 0,
        },
      ],
      trades: [],
      nextOrderSeq: 2,
      nextTradeSeq: 1,
    };
    await writeFile(path, `${JSON.stringify(v3, null, 2)}\n`, "utf-8");

    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    if (!r.success || !r.data) throw new Error("移行に失敗した");
    expect(r.data.migratedFrom).toBe(3);
    expect(warnings).toEqual([
      expect.stringContaining("6: locked[jpy]=5006000 exceeds balance=5005999.99999999"),
    ]);

    expect(await saveState(path, r.data)).toEqual({ success: true, data: true });
    const written = JSON.parse(await readFile(path, "utf-8"));
    expect(written.version).toBe(4);
    expect(written.migratedFrom).toBe(3);
    const second = await loadState(path, { logger });
    expect(second).toEqual({ success: true, data: r.data });
    expect(warnings).toHaveLength(2);
  });

  it("v3 から移行した v4 でも、前提の違反では起動しない", async () => {
    const duplicated = buildState({
      orders: [buildOrder(), buildOrder({ status: "REJECTED" })],
      migratedFrom: 3,
    });
    await writeFile(path, `${JSON.stringify(duplicated, null, 2)}\n`, "utf-8");
    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("order-id: duplicate order id 1 (2 records)");
  });

  // v3 は倍精度で上限を判定していた。43478260869565.22 × 23 は倍精度では 1e15 ちょうどだが、
  // 正確には 1000000000000000.06 になる。v3 のモックが書けた状態なので、終端状態の記録なら起動を止めない。
  const OVER_LIMIT_V3_ORDER = {
    ...V3_ORDER,
    side: "sell",
    price: 23,
    startAmount: 43_478_260_869_565.22,
  };

  function overLimitV3(order: Record<string, unknown>, trades: unknown[] = []) {
    return {
      ...toV3(buildState()),
      balances: { jpy: 0, btc: 1e15 },
      orders: [{ ...OVER_LIMIT_V3_ORDER, ...order }],
      trades,
      nextOrderSeq: 2,
      nextTradeSeq: trades.length + 1,
    };
  }

  it("正確な積で初めて上限を超える v3 は、終端状態の注文なら warn を出して読み込む", async () => {
    const v3 = overLimitV3({
      status: "CANCELED_UNFILLED",
      canceledAt: "2026-01-01T00:02:00.000Z",
      executedAmount: 0,
      executedNotional: 0,
    });
    await writeFile(path, `${JSON.stringify(v3, null, 2)}\n`, "utf-8");

    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    if (!r.success || !r.data) throw new Error("移行に失敗した");
    expect(warnings).toEqual([
      expect.stringContaining("quantity-limit: order 1 price=23 startAmount=43478260869565.22"),
    ]);

    expect(await saveState(path, r.data)).toEqual({ success: true, data: true });
    expect(await loadState(path, { logger })).toEqual({ success: true, data: r.data });
    expect(warnings).toHaveLength(2);
  });

  // 未約定のまま残ると fillOrder() が代金の上限で受け付けず、足が当たるたびにそのペアの tick が失敗する。
  it("残量の代金が上限を超える未約定の注文を持つ v3 は、v4 で書き出した後も読み込まない", async () => {
    const v3 = overLimitV3({ status: "UNFILLED", executedAmount: 0, executedNotional: 0 });
    await writeFile(path, `${JSON.stringify(v3, null, 2)}\n`, "utf-8");
    const message = "quantity-limit: active order 1 price=23 remaining=43478260869565.22";
    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain(message);

    // 手で v4 に書き換えても、migratedFrom: 3 が残っていれば同じく読み込まない。
    const migrated = {
      ...buildState({
        balances: { jpy: 0, btc: 1e15 },
        orders: [buildOrder({ side: "sell", price: 23, startAmount: "43478260869565.22" })],
      }),
      migratedFrom: 3,
    };
    await writeFile(path, `${JSON.stringify(migrated, null, 2)}\n`, "utf-8");
    const again = await loadState(path);
    expect(again.success).toBe(false);
    if (again.success) throw new Error("unreachable");
    expect(again.error).toContain(message);
  });

  // 判定は残量の代金で行う。部分約定で残量の代金が上限以下になった注文は約定させられる。
  it("残量の代金が上限以下の部分約定済みの注文を持つ v3 は、warn を出して読み込む", async () => {
    const v3 = overLimitV3(
      {
        status: "PARTIALLY_FILLED",
        executedAmount: 43_478_260_869_564.22,
        executedNotional: 23 * 43_478_260_869_564.22,
      },
      [
        {
          ...V3_TRADE,
          side: "sell",
          tradeId: "1",
          amount: 43_478_260_869_564.22,
          price: 23,
          feeQuote: 0,
        },
      ],
    );
    await writeFile(path, `${JSON.stringify(v3, null, 2)}\n`, "utf-8");

    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    if (!r.success || !r.data) throw new Error("移行に失敗した");
    expect(warnings).toContainEqual(
      expect.stringContaining("quantity-limit: order 1 price=23 startAmount=43478260869565.22"),
    );
    expect(warnings.join("\n")).not.toContain("active order");
    expect(remainingOf(r.data.orders[0]!)).toBe("1");
  });

  it("v4 で作った状態は、上限の違反で起動しない", async () => {
    const over = buildState({
      balances: { jpy: 0, btc: 1e15 },
      orders: [buildOrder({ side: "sell", price: 23, startAmount: "43478260869565.22" })],
    });
    await writeFile(path, `${JSON.stringify(over, null, 2)}\n`, "utf-8");
    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("quantity-limit: order 1 price=23 startAmount=43478260869565.22");
  });

  it("前提の違反は読み込まない", async () => {
    const duplicated = buildState({ orders: [buildOrder(), buildOrder({ status: "REJECTED" })] });
    await writeFile(path, `${JSON.stringify(toV3(duplicated), null, 2)}\n`, "utf-8");
    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("order-id: duplicate order id 1 (2 records)");
  });

  // 移行で数量 0 へ丸まった注文は前提（startAmount > 0）を破るので読み込まない。
  it("数量が 0 へ丸まる注文は読み込まない", async () => {
    const tiny = toV3(buildState({ orders: [buildOrder()] }));
    tiny.orders[0]!.startAmount = 0.00004;
    await writeFile(path, `${JSON.stringify(tiny, null, 2)}\n`, "utf-8");
    const r = await loadState(path);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("start-amount: order 1 startAmount=0");
  });
});

describe("v4 の数量の形", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-v4-"));
    path = join(dir, "state.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("末尾の 0 を持つ数量も読み、正規形に直す", async () => {
    const state = buildState({ balances: { jpy: 9_995_000 }, orders: [buildOrder()] });
    const padded = {
      ...state,
      initialJpy: "10000000.00",
      balances: { jpy: "9995000.0000" },
      orders: [{ ...state.orders[0], price: "5000000.0", startAmount: "0.0010" }],
    };
    await writeFile(path, `${JSON.stringify(padded, null, 2)}\n`, "utf-8");
    expect(await loadState(path)).toEqual({ success: true, data: state });
  });

  it("書き出す数量は正規形の文字列", async () => {
    const state = buildState({ balances: { jpy: 0.5, btc: 1 }, orders: [] });
    expect(await saveState(path, state)).toEqual({ success: true, data: true });
    const written = JSON.parse(await readFile(path, "utf-8"));
    expect(written.version).toBe(4);
    expect(written.initialJpy).toBe("10000000");
    expect(written.balances).toEqual({ jpy: "0.5", btc: "1" });
  });
});

describe("状態の移行", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-migrate-"));
    path = join(dir, "state.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // 移行は冪等でなければならない。v1 / v2 を読んで v4 として書き戻し、
  // もう一度読んだときに結果が変わると、再起動のたびに状態が動いてしまう。
  for (const [name, legacy] of [
    ["v1", V1_STATE],
    ["v2", V2_STATE],
  ] as const) {
    it(`${name} → v4 の移行は冪等`, async () => {
      await writeFile(path, `${JSON.stringify(legacy, null, 2)}\n`, "utf-8");

      const first = await loadState(path);
      if (!first.success || !first.data) throw new Error("移行に失敗した");
      expect(first.data.version).toBe(4);

      // 同じファイルをもう一度読んでも同じ結果（読み取り自体が決定的）。
      const again = await loadState(path);
      if (!again.success) throw new Error(again.error);
      expect(again.data).toEqual(first.data);

      // v4 として書き戻して読み直しても同じ（書き戻しが移行を二重適用しない）。
      expect(await saveState(path, first.data)).toEqual({ success: true, data: true });
      const second = await loadState(path);
      if (!second.success) throw new Error(second.error);
      expect(second.data).toEqual(first.data);
    });
  }

  // 移行は openOrders → history の順に積むだけで、かつては id の衝突を見ていなかった。
  // 重複を抱えたまま起動すると replaceOrder が id 一致の全件を置き換えて 500 や
  // 「取消も約定もできない注文」に化けるので、移行の側で衝突しない id を振り直す。
  // これは壊れた状態の自動修復とは別で、積み直しを決める移行そのものの一部である。
  it("移行は重複した注文 id を振り直す（openOrders 同士も history との衝突も）", async () => {
    const dup = {
      ...V2_STATE,
      balances: { jpy: 994_000, btc: 0.01 },
      openOrders: [
        { ...V2_STATE.openOrders[0], id: "9", price: 6_000_000 },
        { ...V2_STATE.openOrders[0], id: "9", price: 7_000_000 },
      ],
      history: [{ ...V1_STATE.history[0], id: "9" }],
    };
    await writeFile(path, `${JSON.stringify(dup, null, 2)}\n`, "utf-8");

    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    if (!r.success || !r.data) throw new Error("移行に失敗した");

    // 先に積まれる openOrders が id を保つ（生きている注文の id は取消に使うため）。
    expect(r.data.orders.map((o) => [o.id, o.status, o.price])).toEqual([
      ["9", "UNFILLED", "6000000"],
      ["1", "UNFILLED", "7000000"],
      ["2", "FULLY_FILLED", null],
    ]);
    // trade は振り直した後の注文を指す（不変量 5 の孤児 trade にしない）。
    expect(r.data.trades.map((t) => [t.tradeId, t.orderId])).toEqual([["1", "2"]]);
    // 採番は振り直した後の全 id より大きい。
    expect(r.data.nextOrderSeq).toBe(10);
    expect(r.data.nextTradeSeq).toBe(2);

    // 重複が残っていないので warn は出ず、そのまま起動できる。
    expect(warnings).toEqual([]);
    expect(preconditionViolations(r.data)).toEqual([]);
    expect(invariantViolations(r.data)).toEqual([]);
    const store = await loadOrInitDefault("1000000", { path, fillMode: "manual" });
    expect(store.state()).toEqual(r.data);

    // 書き戻した v4 も読める（移行の出力が自分の検査に落ちない）。
    expect(await saveState(path, r.data)).toEqual({ success: true, data: true });
    const second = await loadState(path, { logger });
    expect(second.success).toBe(true);
    expect(warnings).toEqual([]);
  });

  it("v1 の history 内の重複も振り直す", async () => {
    const dup = {
      ...V1_STATE,
      history: [V1_STATE.history[0], { ...V1_STATE.history[0], id: "7" }],
      balances: { jpy: 988_000, btc: 0.002 },
    };
    await writeFile(path, `${JSON.stringify(dup, null, 2)}\n`, "utf-8");

    const r = await loadState(path);
    if (!r.success || !r.data) throw new Error("移行に失敗した");
    expect(r.data.orders.map((o) => o.id)).toEqual(["7", "1"]);
    expect(r.data.trades.map((t) => [t.tradeId, t.orderId])).toEqual([
      ["1", "7"],
      ["2", "1"],
    ]);
    expect(preconditionViolations(r.data)).toEqual([]);
  });

  // 振り直しは重複した id にだけ効く。衝突していない id は移行の前後で変わらない。
  it("重複していない id は移行で変えない", async () => {
    await writeFile(path, `${JSON.stringify(V2_STATE, null, 2)}\n`, "utf-8");
    const r = await loadState(path);
    if (!r.success || !r.data) throw new Error("移行に失敗した");
    expect(r.data.orders.map((o) => o.id)).toEqual(["9", "7"]);
  });

  // 違反の文字列には状態ファイル由来の id が入る。改行を含む id でログの行が分かれないこと。
  it("移行の warn は、id に改行があっても 1 行で出す", async () => {
    const forged = {
      ...V2_STATE,
      openOrders: [{ ...V2_STATE.openOrders[0], id: "9\nWARN forged", amount: 0 }],
    };
    await writeFile(path, `${JSON.stringify(forged, null, 2)}\n`, "utf-8");

    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    expect(r.success).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("\n");
    expect(warnings[0]).toContain("start-amount: order 9\\nWARN forged startAmount=0");
  });

  // id の重複以外の前提の破れは移行では直せない（数量を書き換えるのは変換ではなく修復）。
  // 不変量と同じく warn で起動する。v4 として書き戻した後も、移行前の v2 の規則で warn にとどめる。
  it("移行の結果が前提を破るときは warn を出して起動する", async () => {
    const zeroAmount = {
      ...V2_STATE,
      openOrders: [{ ...V2_STATE.openOrders[0], amount: 0 }],
    };
    await writeFile(path, `${JSON.stringify(zeroAmount, null, 2)}\n`, "utf-8");

    const { logger, warnings } = collectingLogger();
    const r = await loadState(path, { logger });
    expect(r.success).toBe(true);
    if (!r.success || !r.data) throw new Error("unreachable");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("migrated paper state violates invariant preconditions");
    expect(warnings[0]).toContain("start-amount: order 9 startAmount=0");

    expect(await saveState(path, r.data)).toEqual({ success: true, data: true });
    const second = await loadState(path, { logger });
    expect(second.success).toBe(true);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("start-amount: order 9 startAmount=0");
  });

  it("v2 の openOrders と history が v4 の orders / trades になる", async () => {
    await writeFile(path, `${JSON.stringify(V2_STATE, null, 2)}\n`, "utf-8");
    const r = await loadState(path);
    if (!r.success || !r.data) throw new Error("移行に失敗した");
    expect(r.data.orders.map((o) => [o.id, o.status])).toEqual([
      ["9", "UNFILLED"],
      ["7", "FULLY_FILLED"],
    ]);
    expect(r.data.trades).toHaveLength(1);
    expect(r.data.nextOrderSeq).toBe(10);
    expect(r.data.nextTradeSeq).toBe(2);
  });
});

describe("saveState", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-save-"));
    path = join(dir, "nested", "state.json");
    // 他の describe も saveState を呼ぶので、観測は各テストの開始時に空にする。
    dirFsync.synced = [];
    dirFsync.fail = false;
    dirFsync.failOpen = false;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    dirFsync.synced = [];
    dirFsync.fail = false;
    dirFsync.failOpen = false;
  });

  // JSON は NaN と Infinity を null と書く。書いてしまうと、次の起動で読めないファイルが残る。
  // 数量は文字列なので、数で持つのは採番だけ。
  it.each([
    ["NaN の採番", buildState({ nextOrderSeq: Number.NaN })],
    ["Infinity の採番", buildState({ nextTradeSeq: Number.POSITIVE_INFINITY })],
  ])("%s を含む状態は書かずに失敗を返し、前のファイルを残す", async (_name, broken) => {
    const good = buildState({ balances: { jpy: 123 } });
    expect(await saveState(path, good)).toEqual({ success: true, data: true });
    const r = await saveState(path, broken);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("unreachable");
    expect(r.error).toContain("non-finite");
    expect(await loadState(path)).toMatchObject({
      success: true,
      data: { balances: { jpy: "123" } },
    });
    // 一時ファイルも残さない。
    expect(await readdir(join(dir, "nested"))).toEqual(["state.json"]);
  });

  // rename はディレクトリの更新なので、親を fsync しないと OS ごと落ちたときに
  // 差し替えが失われる（ファイルの中身は fh.sync() で落ちている）。
  it("rename の後に状態ファイルの親ディレクトリを fsync する", async () => {
    expect(await saveState(path, buildState())).toEqual({ success: true, data: true });
    // "nested" は saveState が作るので、その親（mkdtemp が作った dir）まで遡る。
    expect(dirFsync.synced).toEqual([join(dir, "nested"), dir]);
  });

  // ディレクトリの fsync はどの環境でも通るとは限らない。ここで失敗を書き込みの失敗へ
  // 昇格させると、今まで書けていた環境が書けなくなる。警告だけ出して成功のまま返す。
  // 葉だけ fsync しても、mkdir -p が新しく作った段のエントリが親に残っていなければ
  // OS クラッシュで階層ごと消え、state.json も一緒に失われる。
  it("新しく作った階層は、その親まで遡って fsync する", async () => {
    const deep = join(dir, "a", "b", "c", "state.json");
    expect(await saveState(deep, buildState())).toEqual({ success: true, data: true });
    // 葉 → 中間 → 作った段の親（= dir。mkdtemp が作ったので saveState は作っていない）。
    expect(dirFsync.synced).toEqual([
      join(dir, "a", "b", "c"),
      join(dir, "a", "b"),
      join(dir, "a"),
      dir,
    ]);
  });

  it("階層が既に在るなら葉だけ fsync する", async () => {
    await saveState(path, buildState());
    dirFsync.synced = [];
    // 2 回目は mkdir が何も作らないので、遡る先が無い。
    expect(await saveState(path, buildState())).toEqual({ success: true, data: true });
    expect(dirFsync.synced).toEqual([join(dir, "nested")]);
  });

  it("ディレクトリの fsync が失敗しても書き込みは成功し、警告だけ出す", async () => {
    const state = buildState();
    const warnings: string[] = [];
    dirFsync.fail = true;

    const r = await saveState(path, state, {
      logger: { warn: (m) => warnings.push(m), info: () => {} },
    });

    expect(r).toEqual({ success: true, data: true });
    // 状態ファイルは置かれていて、そのまま読み戻せる。
    expect(await loadState(path)).toEqual({ success: true, data: state });
    expect(await readdir(join(dir, "nested"))).toEqual(["state.json"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(JSON.stringify(join(dir, "nested")));
    expect(warnings[0]).toContain("EINVAL");
    // 失敗したのは fsync であって open ではない（handle は開けている）。
    // 1 段落ちても遡るのをやめない（最初の 1 件だけ覚えて残りも試す）。列全体を見ないと、
    // 最初の失敗で break する実装を素通しする。
    expect(dirFsync.synced).toEqual([join(dir, "nested"), dir]);
  });

  // この戻り値は呼び出し側が状態の扱いを決める根拠になるので、ログの副作用で
  // 反転してはいけない（成立した書き込みを失敗として報告させない）。
  it("warn が投げても書き込みは成功のまま返す", async () => {
    dirFsync.fail = true;
    const r = await saveState(path, buildState(), {
      logger: {
        warn: () => {
          throw new Error("logger が壊れている");
        },
        info: () => {},
      },
    });
    expect(r).toEqual({ success: true, data: true });
    expect(existsSync(path)).toBe(true);
  });

  // fs のエラーは対象のパスを生のまま含む（`ENOENT: ..., open '/a\nb'`）。パスは
  // BITBANK_MOCK_STATE_PATH 由来なので、包まないと改行で偽のログ行を差し込める。
  it("改行を含むパスでも警告が 1 行に収まる", async () => {
    const evil = join(dir, "a\n2026-01-01 FAKE LOG LINE", "state.json");
    const warnings: string[] = [];
    dirFsync.failOpen = true;

    const r = await saveState(evil, buildState(), {
      logger: { warn: (m) => warnings.push(m), info: () => {} },
    });

    expect(r).toEqual({ success: true, data: true });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.split("\n")).toHaveLength(1);
    expect(warnings[0]).toContain("FAKE LOG LINE");
  });

  it("logger を渡さなければディレクトリの fsync が失敗しても黙って成功する", async () => {
    dirFsync.fail = true;
    expect(await saveState(path, buildState())).toEqual({ success: true, data: true });
    expect(existsSync(path)).toBe(true);
  });

  it("書き出した状態をそのまま読み戻せて、一時ファイルを残さない", async () => {
    // 注文と trade は揃える（trade の合計 == executedAmount。不変量 5）。
    // 読み込みが不変量を検査するので、食い違った状態は読み戻せない。
    const state = buildState({
      orders: [
        buildOrder({ status: "FULLY_FILLED", executedAmount: 0.001, executedNotional: 5_000 }),
      ],
      trades: [buildTrade()],
    });
    expect(await saveState(path, state)).toEqual({ success: true, data: true });
    const r = await loadState(path);
    expect(r).toEqual({ success: true, data: state });
    expect(await readdir(join(dir, "nested"))).toEqual(["state.json"]);
  });

  // open(tmp, "wx") は既存ファイルを開かない。Math.random を固定して
  // 一時ファイル名を先に作り、上書きも削除もされないことを見る。
  it("一時ファイル名が既に埋まっていれば、上書きも削除もせず失敗する", async () => {
    const spy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      const suffix = (0.5).toString(36).slice(2, 10);
      const tmp = `${path}.${process.pid}.${suffix}.tmp`;
      await saveState(path, buildState());
      await rm(path);
      await writeFile(tmp, "先客", "utf-8");

      const r = await saveState(path, buildState());
      expect(r.success).toBe(false);
      expect(await readFile(tmp, "utf-8")).toBe("先客");
      expect(existsSync(path)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("defaultStatePath", () => {
  it("BITBANK_MOCK_STATE_PATH を最優先で使う", () => {
    const env = { BITBANK_MOCK_STATE_PATH: "/tmp/x/state.json", BITBANK_MOCK_HOME: "/tmp/y" };
    expect(defaultStatePath("default", env)).toBe("/tmp/x/state.json");
  });

  it("BITBANK_MOCK_HOME 配下のセッションディレクトリへ解決する", () => {
    expect(defaultStatePath("s1", { BITBANK_MOCK_HOME: "/tmp/y" })).toBe(
      "/tmp/y/sessions/s1/state.json",
    );
  });

  // 空文字の env は「未設定」。`BITBANK_MOCK_HOME` をここで値として受けると
  // join("", ...) が相対パスになり、起動した作業ディレクトリごとに別の状態ファイルを掴む。
  it("空文字の BITBANK_MOCK_HOME は未設定として既定のホームへ落ちる", () => {
    const path = defaultStatePath("default", { BITBANK_MOCK_HOME: "" });
    expect(isAbsolute(path)).toBe(true);
    expect(path).toBe(join(homedir(), ".bitbank-mock", "sessions", "default", "state.json"));
  });

  it("空文字の BITBANK_MOCK_STATE_PATH は未設定として BITBANK_MOCK_HOME へ落ちる", () => {
    expect(
      defaultStatePath("s1", { BITBANK_MOCK_STATE_PATH: "", BITBANK_MOCK_HOME: "/tmp/y" }),
    ).toBe("/tmp/y/sessions/s1/state.json");
  });

  // 相対パスはどちらの env でも通す（明示的に渡した値を黙って書き換えない）。
  // docs/fidelity.md の「状態ファイルのパス解決」節がこの形を正とする。
  it("相対パスは STATE_PATH でも HOME でもそのまま相対パスとして解決する", () => {
    expect(defaultStatePath("s1", { BITBANK_MOCK_STATE_PATH: "rel.json" })).toBe("rel.json");
    expect(defaultStatePath("s1", { BITBANK_MOCK_HOME: "rel" })).toBe("rel/sessions/s1/state.json");
  });

  it("env 未指定なら process.env を読む", () => {
    const before = process.env.BITBANK_MOCK_STATE_PATH;
    process.env.BITBANK_MOCK_STATE_PATH = "/tmp/z/state.json";
    try {
      expect(defaultStatePath("default")).toBe("/tmp/z/state.json");
    } finally {
      if (before === undefined) delete process.env.BITBANK_MOCK_STATE_PATH;
      else process.env.BITBANK_MOCK_STATE_PATH = before;
    }
  });
});

describe("sweepOrphanTempFiles", () => {
  let dir: string;
  let statePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-sweep-"));
    statePath = join(dir, "state.json");
    tempOpens.paths.length = 0;
    readdirFail.code = null;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("自分が作りうる形の一時ファイルだけ消す", async () => {
    // 状態ディレクトリは利用者が指す場所なので、`.tmp` で終わるだけのファイルは消さない。
    const orphans = ["state.json.9999.ab12cd34.tmp", "state.json.8888.zz99yy88.tmp"];
    const keep = [
      "memo.txt",
      "state.json",
      "state.json.tmp", // pid も乱数も無い
      "state.json.lock",
      "other.json.1234.abcd.tmp", // 別の状態ファイルのもの
      "state.json.abc.ab12cd34.tmp", // pid が数字でない
    ];
    for (const name of [...orphans, ...keep]) await writeFile(join(dir, name), "x", "utf8");

    expect(await sweepOrphanTempFiles(statePath)).toBe(2);
    for (const name of orphans) expect(existsSync(join(dir, name))).toBe(false);
    for (const name of keep) expect(existsSync(join(dir, name))).toBe(true);
  });

  it("saveState が実際に使う名前に一致する", async () => {
    // 名前を手で書くと、生成側と掃除側が食い違っても気づけない。実際に書かせて、
    // そのとき開かれた一時ファイルのパスをそのまま使う。
    const r = await saveState(statePath, buildState({ balances: { jpy: 1 } }));
    expect(r.success).toBe(true);
    const tmp = tempOpens.paths.at(-1);
    expect(tmp).toBeDefined();
    expect(existsSync(tmp!)).toBe(false); // rename で消えている

    // rename の前に落ちた場合と同じ状態を作る。
    await writeFile(tmp!, '{"partial":', "utf8");
    expect(await sweepOrphanTempFiles(statePath)).toBe(1);
    expect(existsSync(tmp!)).toBe(false);
    expect(existsSync(statePath)).toBe(true);
  });

  it("状態ディレクトリがまだ無ければ 0 を返す", async () => {
    // 初回起動。掃除するものも無い。
    const nested = join(dir, "sessions", "default", "state.json");
    expect(await sweepOrphanTempFiles(nested)).toBe(0);
  });

  it("Math.random() が 0 でも掃除が拾える名前になる", async () => {
    // `Math.random()` は 0 を返しうる仕様で、そのとき slice(2, 10) は空文字になる。
    // 名前が `<状態ファイル>.<pid>..tmp` になると掃除が拾えず、**黙って効かなくなる**。
    vi.spyOn(Math, "random").mockReturnValue(0);
    const r = await saveState(statePath, buildState({ balances: { jpy: 1 } }));
    expect(r.success).toBe(true);
    vi.restoreAllMocks();

    const tmp = tempOpens.paths.at(-1);
    expect(tmp).toBeDefined();
    expect(tmp).not.toMatch(/\.\.tmp$/); // 乱数の段が空になっていない

    await writeFile(tmp!, '{"partial":', "utf8");
    expect(await sweepOrphanTempFiles(statePath)).toBe(1);
    expect(existsSync(tmp!)).toBe(false);
  });

  it("pid の段がゼロ詰め・ゼロのものは消さない", async () => {
    // `${process.pid}` は正の整数をそのまま文字列にしたもので、`0` もゼロ詰めも作らない。
    // 状態ディレクトリは利用者が指す場所なので、自分が作れない形は残す。
    const keep = ["state.json.00123.a.tmp", "state.json.0.a.tmp"];
    for (const name of keep) await writeFile(join(dir, name), "x", "utf8");
    expect(await sweepOrphanTempFiles(statePath)).toBe(0);
    for (const name of keep) expect(existsSync(join(dir, name))).toBe(true);
  });

  it("乱数の段が 9 文字以上のものは消さない", async () => {
    // `tempFilePath()` は slice(2, 10) で 8 文字までしか作らない。それより長いものは
    // 自分の残骸ではないので、利用者が置いたファイルとして残す。
    const keep = join(dir, "state.json.123.abcdefghi.tmp");
    await writeFile(keep, "x", "utf8");
    expect(await sweepOrphanTempFiles(statePath)).toBe(0);
    expect(existsSync(keep)).toBe(true);
  });

  it("ディレクトリが読めない理由が ENOENT 以外なら warn に出す", async () => {
    // ENOENT は初回起動なので黙って終わるが、権限が無い等は運用者が知るべき事情。
    const warnings: string[] = [];
    readdirFail.code = "EACCES";
    expect(
      await sweepOrphanTempFiles(statePath, {
        logger: { warn: (m) => warnings.push(m), info: () => {} },
      }),
    ).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(JSON.stringify(dir));

    // ENOENT は黙って 0。
    warnings.length = 0;
    readdirFail.code = "ENOENT";
    expect(
      await sweepOrphanTempFiles(statePath, {
        logger: { warn: (m) => warnings.push(m), info: () => {} },
      }),
    ).toBe(0);
    expect(warnings).toEqual([]);
  });

  it("logger が投げても掃除は止まらない", async () => {
    // `npm run dev | head` のように標準出力が閉じた後の console.warn は EPIPE で投げる。
    readdirFail.code = "EACCES";
    await expect(
      sweepOrphanTempFiles(statePath, {
        logger: {
          warn: () => {
            throw Object.assign(new Error("EPIPE: broken pipe"), { code: "EPIPE" });
          },
          info: () => {},
        },
      }),
    ).resolves.toBe(0);
  });
});
