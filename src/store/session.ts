import type { Candle } from "../engine/candles.ts";
import { defaultFetchCandles } from "../engine/candles.ts";
import type { Decimal } from "../engine/decimal.ts";
import { ONE_MIN_MS, runTick, tickWindowFromMs } from "../engine/match.ts";
import { defaultStatePath, loadState, saveState } from "../engine/persist.ts";
import {
  activeOrders,
  DEFAULT_TAKER_FEE_RATE,
  freshState,
  nowIso,
  type PaperState,
  pairAssets,
} from "../engine/state.ts";
import type { FetchCandles, Logger, Result } from "../engine/types.ts";
import { noopLogger } from "../engine/types.ts";
import { type ClockMode, type FillMode, fillMode, persistFailureMode } from "../server/config.ts";
import type { PersistFailureMode } from "../server/degraded.ts";

const LATEST_LOOKBACK_MS = 5 * 60_000;

export type PersistHealth = {
  /** 成功しても消さない。一度でも失敗したなら、その実験の記録は疑う必要があるため。 */
  lastError: { at: string; message: string } | null;
  consecutiveFailures: number;
};

/** ペアごとに分けず store で 1 つ持つ。1 ペアの失敗は他ペアの成功で連続失敗数が 0 に戻る。 */
export type CandlesHealth = {
  lastError: { at: string; message: string } | null;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  /** manual では tick() が足を取りに行かないので、上の 3 つが初期値のままの理由を見分けるために持つ。 */
  fillMode: FillMode;
};

/** 並行に走る取得は開始の順に完了しないので、古い取得の結果で記録を巻き戻さない。 */
function isNotOlderThan(ms: number, recorded: string | null): boolean {
  return recorded === null || ms >= Date.parse(recorded);
}

/** `reset` は注文 id が 1 から配り直されるので、prev との差分として読まない。 */
export type StateChange = {
  prev: PaperState;
  next: PaperState;
  kind: "update" | "reset";
};

export type StateListener = (change: StateChange) => void;

export type SessionStoreOptions = {
  fetchCandles?: FetchCandles;
  path?: string | null;
  feeRate?: number;
  logger?: Logger;
  fillMode?: FillMode;
  persistFailureMode?: PersistFailureMode;
  now?: () => number;
  /** fillMode と違って環境変数から読まない。src/index.ts の組み合わせの検査を迂回させないため。 */
  clockMode?: ClockMode;
};

/** 要素まで凍結し終えた配列。変わらない配列は次の状態へそのまま引き継がれるので、差し替えのたびにたどり直さない。 */
const frozenLists = new WeakSet<readonly object[]>();

/** Object.isFrozen(list) では判定しない。配列だけ凍結され、要素は凍結されていないことがある。 */
function freezeList(list: readonly object[]): void {
  if (frozenLists.has(list)) return;
  for (const item of list) Object.freeze(item);
  Object.freeze(list);
  frozenLists.add(list);
}

/** state() の戻り値を直に書き換えると setState() を通らず stream に通知されないので、凍結して例外にする。 */
function freezeState(state: PaperState): PaperState {
  freezeList(state.orders);
  freezeList(state.trades);
  Object.freeze(state.balances);
  return Object.freeze(state);
}

export class SessionStore {
  private _state: PaperState;
  private readonly fetchCandles: FetchCandles;
  private readonly path: string | null;
  readonly feeRate: number;
  readonly fillMode: FillMode;
  readonly persistFailureMode: PersistFailureMode;
  readonly clockMode: ClockMode;
  private readonly logger: Logger;
  private readonly clock: () => number;
  private persistTail: Promise<void> = Promise.resolve();
  private persistPending: Promise<void> | null = null;
  private _persistHealth: PersistHealth = { lastError: null, consecutiveFailures: 0 };
  /** `fillMode` が決まってから組み立てる。 */
  private _candlesHealth: CandlesHealth;
  private readonly stateListeners = new Set<StateListener>();
  private resetCount = 0;

  constructor(state: PaperState, opts: SessionStoreOptions = {}) {
    this._state = freezeState(state);
    this.fetchCandles = opts.fetchCandles ?? defaultFetchCandles();
    this.path = opts.path === undefined ? defaultStatePath("default") : opts.path;
    this.feeRate = opts.feeRate ?? DEFAULT_TAKER_FEE_RATE;
    this.fillMode = opts.fillMode ?? fillMode();
    this.persistFailureMode = opts.persistFailureMode ?? persistFailureMode();
    this.logger = opts.logger ?? noopLogger;
    // Date.now を固定せず呼ぶたびに読む。後から vi.useFakeTimers() で差し替えたテストに追従させるため。
    this.clock = opts.now ?? (() => Date.now());
    this.clockMode = opts.clockMode ?? "real";
    if (this.clockMode === "virtual") assertVirtualClockUsable(state, this.fillMode);
    this._candlesHealth = {
      lastError: null,
      consecutiveFailures: 0,
      lastSuccessAt: null,
      fillMode: this.fillMode,
    };
  }

  state(): PaperState {
    return this._state;
  }

  /** 状態に記録する時刻はここから読む（ルートで Date.now() を直に呼ばない）。 */
  now(): number {
    if (this.clockMode === "virtual") return Date.parse(this._state.lastTickAt);
    return this.clock();
  }

  /** 書き出しはしない。テストが書き出しと切り離して差し替えるために公開している。 */
  replace(next: PaperState): void {
    this.setState(next, "update");
  }

  onStateChange(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /** 購読者の例外を外へ出さない。出すと発注が成立したまま 500 を返し、再送が二重注文になる。 */
  private setState(next: PaperState, kind: StateChange["kind"]): void {
    const prev = this._state;
    this._state = freezeState(next);
    if (prev === next) return;
    for (const listener of this.stateListeners) {
      try {
        listener({ prev, next, kind });
      } catch (e) {
        try {
          const message = e instanceof Error ? e.message : String(e);
          this.logger.warn(`state listener failed: ${JSON.stringify(message)}`);
        } catch {
          // ログに出せなくても状態は既に差し替わっている。ここで投げる先は無い。
        }
      }
    }
  }

  /** 状態を変えるルートは必ずこれを通す。書き出しに失敗しても投げない。 */
  async commit(next: PaperState): Promise<void> {
    // 入口の検査の後、待っている間に別の要求の書き出しが失敗して劣化することがある。
    if (this.isDegraded()) return;
    this.replace(next);
    await this.persist();
  }

  async reset(next: PaperState): Promise<void> {
    this.resetCount += 1;
    this.setState(next, "reset");
    await this.persist();
  }

  persistHealth(): PersistHealth {
    return this._persistHealth;
  }

  candlesHealth(): CandlesHealth {
    return this._candlesHealth;
  }

  /** this.fetchCandles を直に呼ばず、ここを通す（health への記録を漏らさないため）。 */
  private async fetchCandlesTracked(
    pair: string,
    fromMs: number,
    toMs: number,
  ): Promise<Result<Candle[]>> {
    const r = await this.fetchCandles(pair, fromMs, toMs);
    const at = new Date(toMs).toISOString();
    const health = this._candlesHealth;
    if (r.success) {
      this._candlesHealth = {
        ...health,
        consecutiveFailures: 0,
        lastSuccessAt: isNotOlderThan(toMs, health.lastSuccessAt) ? at : health.lastSuccessAt,
      };
      return r;
    }
    this._candlesHealth = {
      ...health,
      lastError: isNotOlderThan(toMs, health.lastError?.at ?? null)
        ? { at, message: r.error }
        : health.lastError,
      // 連続失敗数は時刻で間引かない。間引くと失敗が 1 件も記録されない経路ができる。
      consecutiveFailures: health.consecutiveFailures + 1,
    };
    return r;
  }

  /** 連続失敗数ではなく lastError で見る。一度でも書けなければ、その実験は続けさせない。 */
  isDegraded(): boolean {
    return this.persistFailureMode === "degrade" && this._persistHealth.lastError !== null;
  }

  async tick(nowMs: number = this.now()): Promise<Map<string, Candle[]>> {
    const result = new Map<string, Candle[]>();
    if (this.fillMode === "manual") return result;
    // 読み取りルートからも呼ばれるので、劣化中に進めるとメモリだけが状態ファイルから離れていく。
    if (this.isDegraded()) return result;
    const resetCountAtStart = this.resetCount;
    const pairs = new Set(activeOrders(this._state).map((o) => o.pair));
    const lastMs = Date.parse(this._state.lastTickAt);
    const tickFrom = this._state.lastTickAt;
    // lastTickAt が nowMs より先だと判定の窓が空になるので、足の取得を飛ばして警告だけ出す。
    const clockAhead = lastMs > nowMs;
    if (clockAhead && pairs.size > 0) {
      // ログの値は改行で行を割らせないよう JSON で包む。エラーメッセージもパスや URL を生のまま含む。
      this.logger.warn(
        `tick: lastTickAt ${JSON.stringify(tickFrom)} is ahead of now ` +
          `${JSON.stringify(new Date(nowMs).toISOString())}; skipping candle fetch`,
      );
      for (const pair of pairs) result.set(pair, []);
    }
    // 取得を待つ間に他の tick や /_control/ が進めた lastTickAt と updatedAt を、遅れて終わった tick で戻さない。
    const keepNewerClock = (next: PaperState): PaperState => {
      if (clockAhead) return next;
      const current = this._state;
      const updatedAt =
        Date.parse(current.updatedAt) > Date.parse(next.updatedAt)
          ? current.updatedAt
          : next.updatedAt;
      const lastTickAt =
        Date.parse(current.lastTickAt) > nowMs ? current.lastTickAt : next.lastTickAt;
      if (updatedAt === next.updatedAt && lastTickAt === next.lastTickAt) return next;
      return { ...next, lastTickAt, updatedAt };
    };
    let totalFilled = 0;
    for (const pair of clockAhead ? [] : pairs) {
      // 状態ファイル由来のペアは文字種が未検証で、不正なものは runTick ごと失敗させるので飛ばす。
      if (!pairAssets(pair)) {
        this.logger.warn(`tick: skipping malformed pair ${JSON.stringify(pair)}`);
        result.set(pair, []);
        continue;
      }
      // 判定するのは終わりが (fromMs, nowMs] に入る足なので、始まりの 1 分前から取る。起点は runTick() とそろえる。
      const { fromMs } = tickWindowFromMs(tickFrom, nowMs);
      const r = await this.fetchCandlesTracked(pair, fromMs - ONE_MIN_MS, nowMs);
      // 取得を待つ間に劣化や reset が起きていたら、古い前提で状態を書き換えない。
      if (this.isDegraded() || this.resetCount !== resetCountAtStart) return result;
      if (!r.success) {
        // 失敗した窓は意図して取り直さない（この後 lastTickAt を nowMs へ進める）。
        this.logger.warn(
          `tick: fetchCandles failed for ${JSON.stringify(pair)}: ${JSON.stringify(r.error)}`,
        );
        result.set(pair, []);
        continue;
      }
      result.set(pair, r.data);
      const sr = runTick(
        { ...this._state, lastTickAt: tickFrom },
        {
          candles: r.data,
          nowMs,
          closedOnly: true,
          pair,
          feeRate: this.feeRate,
          logger: this.logger,
        },
      );
      if (!sr.success) {
        this.logger.warn(
          `tick: runTick failed for ${JSON.stringify(pair)}: ${JSON.stringify(sr.error)}`,
        );
        continue;
      }
      totalFilled += sr.data.filled.length;
      this.setState(keepNewerClock(sr.data.state), "update");
    }
    const ts = new Date(nowMs).toISOString();
    this.setState(keepNewerClock({ ...this._state, lastTickAt: ts, updatedAt: ts }), "update");
    // 毎要求の書き込みを避けるため約定が無ければ書かない。clockAhead の回は戻した時計を残すため書く。
    if (totalFilled > 0 || clockAhead) await this.persist();
    return result;
  }

  /** 窓の既定は now() ではなく実時刻。仮想時計を先へ進めても足が取れるようにするため。 */
  async getLatestPrice(pair: string, nowMs: number = this.clock()): Promise<Decimal | null> {
    const r = await this.fetchCandlesTracked(pair, nowMs - LATEST_LOOKBACK_MS, nowMs);
    if (!r.success || r.data.length === 0) return null;
    return r.data.reduce((a, b) => (a.timestamp >= b.timestamp ? a : b)).close;
  }

  /** 重なった書き込みを直列化して 1 本にまとめる。並行の rename で古い状態が後から着地しないため。 */
  async persist(): Promise<void> {
    if (!this.path) return;
    // 予約済みの書き込みがあるなら、それを待てば自分より新しい状態が書かれる。
    if (this.persistPending) return this.persistPending;
    // write() は reject しないが、万一 reject しても直列化の連鎖を止めない。
    const pending = this.persistTail
      .catch(() => {})
      .then(() => {
        // 実書き込みへ移る前に予約を解除する。以降の persist() は次の 1 本を予約する。
        if (this.persistPending === pending) this.persistPending = null;
        return this.write();
      });
    this.persistPending = pending;
    this.persistTail = pending;
    return pending;
  }

  /** persist() からだけ呼ぶ。失敗しても投げない（投げるとルートが共通形式でない 500 を返す）。 */
  private async write(): Promise<void> {
    if (!this.path) return;
    // saveState は同期的に JSON 化するので、ここで読んだ状態がそのまま着地する。
    const r = await saveState(this.path, this._state, { logger: this.logger });
    if (r.success) {
      this._persistHealth = { ...this._persistHealth, consecutiveFailures: 0 };
      return;
    }
    // 記録は warn より先に行う。warn は閉じた標準出力で EPIPE を投げ得る（npm run dev | head）。
    this._persistHealth = {
      // now() ではなく実時刻。診断用で、時計を動かしていても実時刻で読めるべきため。
      lastError: { at: nowIso(), message: r.error },
      consecutiveFailures: this._persistHealth.consecutiveFailures + 1,
    };
    try {
      this.logger.warn(`persist failed: ${JSON.stringify(r.error)}`);
    } catch {
      // 失敗は既に `_persistHealth` へ記録済みなので、ログに出せなくても見る手段は残る。
    }
  }
}

/** src/index.ts の検査を通らない組み立て（テストなど）への歯止め。 */
function assertVirtualClockUsable(state: PaperState, mode: FillMode): void {
  if (mode !== "manual") {
    throw new Error(`virtual clock requires fillMode "manual" (got ${JSON.stringify(mode)})`);
  }
  if (Number.isNaN(Date.parse(state.lastTickAt))) {
    throw new Error(
      `virtual clock requires a parseable lastTickAt (got ${JSON.stringify(state.lastTickAt)})`,
    );
  }
}

export async function loadOrInitDefault(
  initialJpy: Decimal,
  opts: SessionStoreOptions = {},
): Promise<SessionStore> {
  const path = opts.path === undefined ? defaultStatePath("default") : opts.path;
  let state: PaperState;
  if (path) {
    // 不変量 6 は手数料込みのロック額を見るので、SessionStore と同じ手数料率で検査する。
    const r = await loadState(path, { feeRate: opts.feeRate, logger: opts.logger });
    if (!r.success) throw new Error(r.error);
    state = r.data ?? freshState(initialJpy);
  } else {
    state = freshState(initialJpy);
  }
  return new SessionStore(state, opts);
}
