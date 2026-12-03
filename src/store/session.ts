import type { Candle } from "../engine/candles.ts";
import { defaultFetchCandles } from "../engine/candles.ts";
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

/**
 * 状態ファイルへの書き出しが今どうなっているか。`GET /_control/state` に添えて返す。
 *
 * 2xx だけでは書き込みの成否を判定できない（`write()` は失敗しても throw しない）ので、
 * 警告ログを読む以外に確かめる手段が無かった。実験中にここを見れば、応答を返した注文が
 * 再起動後に消える状態になっていないかを機械的に判定できる。
 *
 * `lastError` は**成功しても消さない**。一度でも失敗したなら、その実験で取った記録は
 * 疑ってかかる必要があるため。今まさに失敗し続けているかどうかは
 * `consecutiveFailures > 0` で見る。
 */
export type PersistHealth = {
  /** 直近の書き込み失敗。まだ一度も失敗していなければ `null`。 */
  lastError: { at: string; message: string } | null;
  /** 直近の書き込みが連続で失敗した回数。1 回でも成功すると 0 に戻る。 */
  consecutiveFailures: number;
};

/**
 * 足の取得が今どうなっているか。`GET /_control/state` に `persist` と並べて返す。
 *
 * 市場モード（`BITBANK_MOCK_FILL_MODE=market`）で足の取得に失敗しても、`tick()` はそれを
 * warn に落として先へ進み、互換ルートは通常どおり成功応答を返す。失敗した窓は取り直さない
 * ので、**約定が起きないという結果だけからは「価格が届いていない」と「足が取れていない」を
 * 区別できない。** ここを見れば機械的に区別できる。
 *
 * **ペアごとには分けず、store 全体で 1 つ持つ。** `tick()` はペアごとに取りに行くので分けることも
 * できたが、そうしない理由が 3 つある。
 *
 * - 取得先は `BITBANK_PUBLIC_BASE_URL` の 1 つで、失敗はふつう全ペアに同時に効く
 * - ペアごとにすると応答のキーが状態ファイル由来のペア名になる（`persist` と並べて読める
 *   固定のキーでなくなる）。注文が消えたペアの項目をいつ捨てるかも決めなければならない
 * - どのペアで失敗したかは `lastError.message` に入る URL から読める
 *
 * **代償は連続失敗数の意味が粗くなること**である。複数のペアのうち 1 つだけが失敗し続けて
 * いると、他のペアの成功で `consecutiveFailures` は 0 に戻る（`lastError` は消さないので
 * 「一度でも失敗したか」は残る）。
 */
export type CandlesHealth = {
  /**
   * 直近の取得失敗（時刻と理由）。まだ一度も失敗していなければ `null`。
   * **成功しても消さない**（`persist` と同じ。「一度でも失敗したか」が残る）。
   */
  lastError: { at: string; message: string } | null;
  /**
   * 取得が連続で失敗した回数。1 回でも成功すると 0 に戻る。
   *
   * 数えるのは**完了した順**である（互換ルートから並行に走る取得は、開始の順に完了すると
   * は限らない）。「最後に完了した取得が失敗だったか」は正しく出るが、開始の順に数えた
   * 回数とは限らない。下の 2 つの時刻はそうならないよう順序を見て記録する。
   */
  consecutiveFailures: number;
  /**
   * 直近に取得へ成功した時刻。まだ一度も成功していなければ `null`。
   *
   * `persist` には無いが、こちらには要る——「いつまでは足が取れていたか」が、約定が止まった
   * 時点の特定に直結する。`lastTickAt` と同じ時計で記録するので、並べて読める。
   */
  lastSuccessAt: string | null;
  /**
   * 約定のさせ方（`BITBANK_MOCK_FILL_MODE`）。**上の 3 つが初期値のままである理由を
   * 読み分けるために持つ。**
   *
   * `manual` のとき `tick()` は足を取りに行かないので、初期値は「取りに行ったが何も起きて
   * いない」ではなく「`tick()` は取りに行っていない」を意味する。これが無いと、`market` で
   * まだ active な注文が無いだけの状態と見分けが付かない。ただし `manual` でも成行の発注は
   * `getLatestPrice()` から取りに行くので、`manual` のまま失敗が記録されることはある。
   */
  fillMode: FillMode;
};

/**
 * 記録済みの時刻（まだ無ければ `null`）に対して、この取得のほうが古くないか。
 *
 * 足の取得は互換ルートから並行に走るので、**開始の順に完了するとは限らない**——遅い要求の
 * 応答が、後から始まって先に返った要求の後に着く。素直に上書きすると `lastSuccessAt` が
 * 巻き戻り（「いつまで足が取れていたか」を実際より手前に見せる）、`lastError` が古い失敗で
 * 塗り替わる。ここで弾けば、どちらも**実際にあった取得のうち最も新しいもの**を指したままに
 * なる。比べるのは取得範囲の終端（`toMs`）で、記録済みの側は自分で作った ISO 文字列なので
 * `Date.parse` は往復して一致する。
 *
 * 同じミリ秒なら通す（後から完了したほうの理由を載せる）。
 */
function isNotOlderThan(ms: number, recorded: string | null): boolean {
  return recorded === null || ms >= Date.parse(recorded);
}

/**
 * 状態の差し替え 1 回ぶん。`SessionStore.onStateChange()` の購読者へ渡す。
 *
 * **`prev` と `next` は差し替えの直前と直後の状態そのもの**で、途中を畳んでいない。
 * 状態を変える経路はどれも `SessionStore` の中の 1 か所（`setState()`）を通るので、
 * 購読者は経路ごとの戻り値を知らなくても「何が変わったか」を 2 つの状態の差から読める。
 * private stream（`src/stream/`）はこれを使う。
 *
 * - `update`: 遷移関数を通った変化（`commit()` と `tick()`）と、テストが使う `replace()`
 * - `reset`: 状態を丸ごと差し替えた（`POST /_control/reset`）。注文も約定も採番も捨てて
 *   やり直すので、**差分として読んではいけない**——注文 id が 1 から配り直され、
 *   消えた注文を表す手段も公式のメッセージに無い
 */
export type StateChange = {
  prev: PaperState;
  next: PaperState;
  kind: "update" | "reset";
};

/**
 * 状態の差し替えを受け取る関数。**同期に呼ばれ、戻るまで次の差し替えは起きない。**
 * 投げても状態の差し替えは取り消されない（`setState()` が握り潰して warn に落とす）。
 */
export type StateListener = (change: StateChange) => void;

export type SessionStoreOptions = {
  fetchCandles?: FetchCandles;
  path?: string | null;
  feeRate?: number;
  logger?: Logger;
  fillMode?: FillMode;
  persistFailureMode?: PersistFailureMode;
  /**
   * 実時刻の時計（エポックミリ秒を返す関数）。既定は呼ぶたびに `Date.now()` を読む。
   * 実時刻モードでは `SessionStore.now()` の中身そのもので、仮想時計のモードでは成行の価格を
   * 取りに行く窓の基準（`getLatestPrice()` の既定）にだけ使う。
   */
  now?: () => number;
  /**
   * 記録する時刻の出どころ。**既定は `real`**（`now` の時計）で、`virtual` のときは状態の
   * `lastTickAt` を仮想時計として読む（`SessionStore.now()`）。
   *
   * **`fillMode` と違って環境変数からは読まない。** 仮想時計は「control 有効かつ manual」の
   * ときだけ使える決まりで、その組み合わせを見て
   * 起動を断るのは `src/index.ts`（`virtualClockConflicts()`）である。store が env から勝手に
   * 拾うと、検査を通っていない経路（テストや別の組み立て）で黙って有効になる。
   */
  clockMode?: ClockMode;
};

export class SessionStore {
  private _state: PaperState;
  private readonly fetchCandles: FetchCandles;
  private readonly path: string | null;
  readonly feeRate: number;
  readonly fillMode: FillMode;
  readonly persistFailureMode: PersistFailureMode;
  /** 記録する時刻の出どころ（`SessionStoreOptions.clockMode`）。`/_control/` の時計の規則も変わる。 */
  readonly clockMode: ClockMode;
  private readonly logger: Logger;
  /** 実時刻の時計。実時刻モードでは `now()` がこれを読む。 */
  private readonly clock: () => number;
  /** 直列化した書き込みの末尾。次の書き込みはこれが解決してから始める。 */
  private persistTail: Promise<void> = Promise.resolve();
  /** 予約済みでまだ始まっていない書き込み。重なった persist() はここへ合流する。 */
  private persistPending: Promise<void> | null = null;
  /** 書き出しの失敗の記録。`persistHealth()` で読む。 */
  private _persistHealth: PersistHealth = { lastError: null, consecutiveFailures: 0 };
  /** 足の取得の成否の記録。`candlesHealth()` で読む。`fillMode` が決まってから組み立てる。 */
  private _candlesHealth: CandlesHealth;
  /** 状態の差し替えの購読者。`onStateChange()` で足し、戻り値の関数で外す。 */
  private readonly stateListeners = new Set<StateListener>();
  /** `reset()` を呼んだ回数。足の取得を待っていた `tick()` が、その間の reset に気づくために使う。 */
  private resetCount = 0;

  constructor(state: PaperState, opts: SessionStoreOptions = {}) {
    this._state = state;
    this.fetchCandles = opts.fetchCandles ?? defaultFetchCandles();
    this.path = opts.path === undefined ? defaultStatePath("default") : opts.path;
    this.feeRate = opts.feeRate ?? DEFAULT_TAKER_FEE_RATE;
    this.fillMode = opts.fillMode ?? fillMode();
    this.persistFailureMode = opts.persistFailureMode ?? persistFailureMode();
    this.logger = opts.logger ?? noopLogger;
    // `Date.now` の参照をここで固定せず、呼ぶたびに読む。固定すると、store を作った後に
    // `vi.useFakeTimers()` で `Date` を差し替えたテストで、この時計だけが実時刻のまま残る。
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

  /**
   * いまの時刻（エポックミリ秒）。**状態に記録する時刻の出どころはここ 1 か所に寄せる**。
   *
   * - 実時刻モード（既定）: 実時刻の時計（`SessionStoreOptions.now`）
   * - 仮想時計（`clockMode: "virtual"`）: 状態の `lastTickAt`。**自分では
   *   進まない**——動くのは `POST /_control/clock` と `POST /_control/tick` だけで、
   *   `POST /_control/reset` で実時刻に戻る。状態ファイルに残るので再起動しても続く
   *
   * ここから読むもの:
   *
   * - 互換ルートの発注・取消の時刻（`ordered_at` / `canceled_at`。`src/routes/create-order.ts`・
   *   `src/routes/cancel-order.ts`）
   * - `/_control/` の fill の約定時刻と reject の時刻（`src/routes/control.ts`）
   * - 仮想時計の `POST /_control/tick` / `POST /_control/clock` の基準（上限・下限・足の既定の時刻）
   * - `tick()` の `nowMs` の既定値
   *
   * **ここから読まないもの**（実時刻のまま）:
   *
   * - `POST /_control/tick` と `POST /_control/clock` の `realNowMs`。実時刻モードの上限
   *   （実時刻 + 24 時間）・tick の前進の下限・clock の本文を省いたときの行き先と、両モードの
   *   clock の `updatedAt` に使う（`src/routes/control.ts`）
   * - `getLatestPrice()` の窓（成行の価格）。仮想時計を実時刻より先へ進めても足が取れるよう、
   *   実時刻の窓で取る（`docs/fidelity.md` の「仮想時計」節）
   * - `freshState()` の時刻（状態ファイルが無いときと `POST /_control/reset`）。reset で時計は
   *   実時刻に戻る
   * - 書き出し失敗の記録時刻（`persistHealth()` の `lastError.at`）。診断用なので実時刻が正しい
   *
   * `src/routes/` が `Date.now()` / `new Date()` を直に呼ばないことは
   * `tests/routes/time-source.test.ts` が見る。
   */
  now(): number {
    if (this.clockMode === "virtual") return Date.parse(this._state.lastTickAt);
    return this.clock();
  }

  /**
   * 状態を差し替える（書き出しはしない）。購読者（`onStateChange()`）には通知する。
   */
  replace(next: PaperState): void {
    this.setState(next, "update");
  }

  /**
   * 状態の差し替えを購読する。戻り値の関数を呼ぶと外れる。
   *
   * **状態を変える経路はすべてここへ通知される**——`commit()`（互換ルートと `/_control/` の
   * fill / tick / clock）、`reset()`（`POST /_control/reset`）、`tick()`（market モードの
   * 約定と時計の前進）。経路ごとに通知を足す形にしないのは `commit()` と同じ理屈で、
   * 新しい経路が通知を書き忘れても**黙って抜ける**ことが無いようにするためである
   * （経路ごとの戻り値では、一括取消と `tick()` の個々の変化を復元できない）。
   *
   * 通知は**メモリへ反映した直後**に同期で行う。書き出し（`persist()`）の成否を待たない。
   */
  onStateChange(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /**
   * `_state` を書き換える唯一の口。書き換えてから購読者へ通知する。
   *
   * **購読者の例外で状態の差し替えを止めない。** 差し替えは既に済んでおり、ここで投げると
   * `commit()` が `persist()` へ進まずにルートが封筒でない 500 を返す——発注はメモリ上で
   * 成立しているのに失敗が返り、再送が二重注文になる（`write()` が EPIPE を握り潰すのと
   * 同じ理由）。warn に落とし、warn 自体が投げても握り潰す。
   */
  private setState(next: PaperState, kind: StateChange["kind"]): void {
    const prev = this._state;
    this._state = next;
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

  /**
   * 状態を差し替えて状態ファイルへ書き出す。**状態を変えるルートは必ずこれを通す。**
   *
   * `replace()` と `persist()` を別々に呼ぶ形だと、書き出しを呼び忘れた経路が
   * 「応答は 2xx なのに再起動で消える」状態を作る。docs/fidelity.md の「状態の永続化」は
   * この非対称を記録しているが、記録しているのは persist が**失敗した**場合であって、
   * 呼び忘れはその対象ですらない（失敗なら `persistHealth()` と劣化モードで検知できるが、
   * 呼んでいなければどちらも動かない）。1 つの操作にしておけば呼び忘れようがない。
   *
   * `persist()` と同じく、書き出しに失敗しても throw しない（失敗は `_persistHealth` へ
   * 記録して warn に出すだけ）。したがって `await` が返ったことは書き出しの成功を意味しない。
   *
   * **`replace()` は公開のまま残す。** `SessionStore` の書き込みの直列化を検査するテストが、
   * 書き出しと切り離して状態だけを差し替える必要があるため（tests/store/session.test.ts）。
   */
  async commit(next: PaperState): Promise<void> {
    // 劣化状態では状態を変えない。劣化中のリクエストは入口（`src/server/http.ts` の
    // `preHandler`）で受け付けないが、入口を通った後に足の取得などを待っている間に、別の
    // リクエストの書き出しが失敗して劣化状態になることがある。待っていた側がここまで来ても、
    // 差し替えずに戻る。応答は `preSerialization` が劣化状態の失敗に差し替える。
    if (this.isDegraded()) return;
    this.replace(next);
    await this.persist();
  }

  /**
   * 状態を丸ごと差し替えて書き出す（`POST /_control/reset`）。書き出しの扱いは `commit()` と同じ。
   *
   * `commit()` と分けてあるのは購読者に `kind: "reset"` を渡すため**だけ**である。reset の後は
   * 注文 id が 1 から配り直されるので、差分として読むと「前の注文 1」と「新しい注文 1」が
   * 同じ注文に見える。private stream はこれを受けて接続を切る（`docs/fidelity.md` の
   * 「private stream と状態の初期化」）。
   */
  async reset(next: PaperState): Promise<void> {
    this.resetCount += 1;
    this.setState(next, "reset");
    await this.persist();
  }

  /**
   * 状態ファイルへの書き出しが今どうなっているか（`PersistHealth`）。
   *
   * `path` を持たない store（テストや `path: null`）は書き出し自体をしないので、
   * 初期値のまま動かない。
   */
  persistHealth(): PersistHealth {
    return this._persistHealth;
  }

  /**
   * 足の取得が今どうなっているか（`CandlesHealth`）。
   *
   * 取りに行かない設定（`fillMode: "manual"`）の store は `tick()` から取得しないので、
   * `getLatestPrice()`（成行の発注）を通らない限り初期値のまま動かない。初期値かどうかで
   * 判断を誤らないよう、`fillMode` を同じオブジェクトに入れてある。
   */
  candlesHealth(): CandlesHealth {
    return this._candlesHealth;
  }

  /**
   * 足を取りに行く唯一の口。成否を `_candlesHealth` へ記録してから、結果をそのまま返す。
   *
   * `this.fetchCandles` を直に呼ぶ経路を残さないのは `commit()` と同じ理屈で、記録の
   * 呼び忘れを構造的に無くすためである。取りに行く経路は 2 つある——`tick()` の窓ごとの
   * 取得と、成行の発注が使う `getLatestPrice()`——が、利用側の問いは「足が取れているか」で
   * あって「どちらの経路から取ったか」ではないので、同じ health へ記録する。
   *
   * **結果は書き換えない。** 失敗をどう扱うか（`tick()` は warn に落として先へ進む、
   * `getLatestPrice()` は `null` を返す）は呼び出し側のままで、ここは見えるようにするだけ。
   * 再取得もしない（失敗した窓を取り直すかは別に判断する。`docs/fidelity.md` の
   * 「足の取得の健全性」）。
   *
   * 記録する時刻は取得範囲の終端（`toMs`）。どちらの呼び出し側でもその回の `nowMs` なので、
   * `lastTickAt` と同じ基準になり、並べて読める。
   *
   * **時刻の 2 つは巻き戻さない**（`isNotOlderThan`）。互換ルートから並行に走る取得は開始の
   * 順に完了するとは限らないので、古い取得が後から着いても `lastSuccessAt` と `lastError` は
   * 最も新しいものを指したままにする。**連続失敗数には同じ番人を置かない**——「新しいほうが
   * 先に完了したら古い失敗を捨てる」形にすると、失敗を 1 件も記録しないまま
   * `lastError` が `null` のままになる経路ができ、「一度でも失敗したか」が残るという
   * この health の約束を破る。数えるのは完了した順のままでよい。
   */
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
      consecutiveFailures: health.consecutiveFailures + 1,
    };
    return r;
  }

  /**
   * 書き出しに失敗して劣化しているか。劣化中は状態を変える要求を断り、読み取りは生かす。
   *
   * 判定に使うのは `lastError`（**成功しても消さない**）であって連続失敗数ではない。
   * 一度でも書けなかったなら、そこから先の注文は状態ファイルと食い違い得るので、
   * その実験は続けさせない。**復帰手段は用意していない**（ディスクを直す →
   * `GET /_control/state` でシナリオを読み出す → 再起動）。
   *
   * `BITBANK_MOCK_PERSIST_FAILURE=ignore` なら常に偽（v0.1.0 の挙動）。
   */
  isDegraded(): boolean {
    return this.persistFailureMode === "degrade" && this._persistHealth.lastError !== null;
  }

  async tick(nowMs: number = this.now()): Promise<Map<string, Candle[]>> {
    const result = new Map<string, Candle[]>();
    if (this.fillMode === "manual") return result;
    // 劣化中は約定させない。読み取りは生かすが、tick は読み取りルートの先頭から呼ばれるので、
    // 止めないと「読むたびにメモリだけ進み、状態ファイルとの差が開く」ことになる。
    // lastTickAt / updatedAt の上書きも状態の変更なので、ここで丸ごと抜ける。
    if (this.isDegraded()) return result;
    const resetCountAtStart = this.resetCount;
    const pairs = new Set(activeOrders(this._state).map((o) => o.pair));
    const lastMs = Date.parse(this._state.lastTickAt);
    const tickFrom = this._state.lastTickAt;
    // `/_control/tick` で進めた lastTickAt が実時刻より先にあると、判定の窓（足の終わりが
    // min(lastTickAt, nowMs) より後で nowMs 以前）が空になり、足を取っても 1 本も約定しない。
    // 無駄な問い合わせなので取得ごと飛ばし、黙って止まらないよう警告を出す
    // （この後 lastTickAt は nowMs で上書きされるので、次の tick は通る）。
    // ログには生の値を出さない（改行・制御文字で行を割られないよう JSON で包む）。
    const clockAhead = lastMs > nowMs;
    if (clockAhead && pairs.size > 0) {
      this.logger.warn(
        `tick: lastTickAt ${JSON.stringify(tickFrom)} is ahead of now ` +
          `${JSON.stringify(new Date(nowMs).toISOString())}; skipping candle fetch`,
      );
    }
    // 足の取得を待っている間に、別の tick や `/_control/` が時計をこの tick の時刻より先へ
    // 進めていることがある。そのときは進んだ時計を残す。遅れて終わった tick が自分の時刻を
    // 書くと、判定済みの範囲を表す時計が戻ってしまう。開始時に時計が先にあった回（`clockAhead`）は
    // 取得を待たずに現在時刻へ戻すので、この対象にしない。
    // `updatedAt` も同じで、待っている間の変更（`/_control/` の fill など）が付けた時刻のほうが
    // 遅ければそちらを残す。時計が進んでいなくても、`updatedAt` だけが進んでいることがある。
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
    for (const pair of pairs) {
      if (clockAhead) {
        result.set(pair, []);
        continue;
      }
      // 状態ファイルから読んだ注文のペアは検証を通っていない（PaperStateSchema は文字種を
      // 見ない）。文字種が不正なペアは外向きに問い合わせても意味が無く、足が返ってくると
      // fillOrder が INVALID_PAIR を返して runTick ごと失敗する（約定が 1 件も進まない）。
      // ここで落として、無駄な問い合わせと空振りの tick をどちらも避ける。
      // ログには生の pair を出さない（改行・制御文字で行を割られないよう JSON で包む）。
      if (!pairAssets(pair)) {
        this.logger.warn(`tick: skipping malformed pair ${JSON.stringify(pair)}`);
        result.set(pair, []);
        continue;
      }
      // 判定するのは、終わりが窓 `(fromMs, nowMs]` に入る足（`runTick()` の `closedOnly`）。
      // 始まりで言えば `fromMs − 1 分` より後なので、取りに行く範囲はそこから始める。
      // 起点は `runTick()` と同じ関数で決める（24 時間より前へは遡らない）。改訂前は切り詰める前の
      // `lastTickAt` から取りに行っており、1 日より長く止まった後は、判定の窓に入る前日ぶんの足を
      // 取らずに、使わない古い日の足を取っていた。
      const { fromMs } = tickWindowFromMs(tickFrom, nowMs);
      const r = await this.fetchCandlesTracked(pair, fromMs - ONE_MIN_MS, nowMs);
      // 取得を待っている間に状態が変わっていることがある。次の 2 つでは、この tick をやめる。
      // - 劣化状態になった: 劣化中は約定を進めない（この関数の先頭の検査と同じ理由）
      // - reset された: この tick が見ていた注文と時計は捨てられた。新しい状態には何もしない
      if (this.isDegraded() || this.resetCount !== resetCountAtStart) return result;
      if (!r.success) {
        // 失敗しても**ここでの扱いは変えない**——warn に落として次のペアへ進み、この後
        // lastTickAt を現在時刻へ進めるので、失敗した窓は二度と取りに行かない。互換ルートは
        // 通常どおり成功応答を返す。**見えるようにするのは応答ではなく `candlesHealth()`**
        // （`GET /_control/state` の `candles`）の側である。
        // 理由は JSON で包む。`fetchOneDay()` のメッセージは取得先の URL を生のまま含み、
        // URL には BITBANK_PUBLIC_BASE_URL 由来の値が入るので、包まないと改行でログ行を
        // 割られる（docs/fidelity.md の「ログに出す利用者由来の値」）。pair はすぐ上の
        // pairAssets を通っているので文字種は安全だが、揃えて包む。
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
        // pair も理由も安全な文字だけだが、直前の warn と揃えて包む。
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
    // 約定が無いときは書かない（互換ルートは読み取りでも tick を回すので、毎回書くと
    // 状態ファイルへの書き込みが要求ごとに起きる）。ただし時計が先にあった回だけは、
    // ここで実時刻へ戻した lastTickAt を残す。残さないと、再起動後にファイルから
    // 未来の時計を読み直して同じ空振りを繰り返す。戻した後は clockAhead が偽になるので、
    // この書き込みが続くことはない。
    if (totalFilled > 0 || clockAhead) await this.persist();
    return result;
  }

  /**
   * 直近の終値。成行の発注（`POST /v1/user/spot/order`）が約定価格に使う。
   *
   * `null` を返す経路は 2 つ（取得の失敗と、窓に足が 1 本も無いこと）あり、呼び出し側は
   * どちらも封筒の `70001` に潰す。**どちらだったかは `candlesHealth()` で見分ける**
   * （取得の失敗ならそこに記録が残る）。`fillMode` が `manual` でもここは取りに行く。
   *
   * **窓の既定は実時刻の時計**で、`now()` ではない。実時刻モードでは同じ値だが、仮想時計では
   * `now()` を基準にすると、時計を実時刻より先へ進めた途端に窓の中の足が無くなり、成行が
   * 常に `70001` で断られる。価格は実時刻の窓で取り、記録する時刻（`ordered_at` と約定時刻）
   * だけを仮想にする（`docs/fidelity.md` の「仮想時計」節）。
   */
  async getLatestPrice(pair: string, nowMs: number = this.clock()): Promise<number | null> {
    const r = await this.fetchCandlesTracked(pair, nowMs - LATEST_LOOKBACK_MS, nowMs);
    if (!r.success || r.data.length === 0) return null;
    return r.data.reduce((a, b) => (a.timestamp >= b.timestamp ? a : b)).close;
  }

  /**
   * 状態ファイルへ書き出す。saveState 自体は一時ファイル + rename で原子的だが、
   * 複数の書き込みが重なると古いスナップショットを持った rename が後から着地して
   * 状態が巻き戻る。ここで直列化して、そうならないようにする。
   *
   * 保証: await が返った時点で、ファイルは呼び出し時点の状態と同じか、それより
   * 新しい状態を反映している。書き込みの開始は必ず persist() の呼び出しより後で、
   * そのとき `this._state` を読むため、呼び出し時点の状態を取りこぼすことはない。
   *
   * 重なった呼び出しは 1 本にまとめる（途中のスナップショットは捨てる）。
   * ただし最後の 1 本は必ず着地する。
   */
  async persist(): Promise<void> {
    if (!this.path) return;
    // 予約済みの書き込みがあるなら、それを待てば自分より新しい状態が書かれる。
    if (this.persistPending) return this.persistPending;
    // 直前の書き込みが失敗しても連鎖は止めない（失敗は write() が warn 済み）。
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

  /**
   * 直列化された書き込みの実体。`persist()` からのみ呼ぶ。
   *
   * `saveState` は同期的に JSON 化するので、ここで読んだ `this._state` がそのまま着地する。
   * 書き込みに失敗しても throw しない。`_persistHealth` へ記録して warn を出すだけである。
   * ルートが呼ぶ `commit()` と `reset()` は書き込みの成否を返さないので、ここで投げると
   * ハンドラの未捕捉例外になり、封筒でない 500 が返る。
   *
   * **既定（`BITBANK_MOCK_PERSIST_FAILURE=degrade`）では、この失敗の引き金になった要求も
   * 断る**（`buildServer()` の `preSerialization` が応答を差し替える）。`write()` は互換ルートと
   * `/_control/` の両方から呼ばれるので、断り方も 2 通りある——互換ルートは封筒の `70001`、
   * `/_control/` は素の JSON + 503 `PERSIST_DEGRADED`（`src/server/degraded.ts` の
   * `degradedResponse()`）。
   * メモリ上の注文は巻き戻さないので、応答は失敗・メモリには残る、という食い違いが残る。
   * `ignore` を選んだときだけ 2xx が返り、その注文は再起動後に消える。
   * どちらも `docs/fidelity.md` の「状態の永続化」の節に記録してある。
   * 呼び出し側がそれを検知する手段が `persistHealth()` であり、`GET /_control/state` の
   * `persist` として出る。
   */
  private async write(): Promise<void> {
    if (!this.path) return;
    // saveState は同期的に JSON 化するので、ここで読んだ状態がそのまま着地する。
    // logger は、書き込みは成立したがディレクトリの fsync に失敗した場合の warn に使う。
    const r = await saveState(this.path, this._state, { logger: this.logger });
    if (r.success) {
      this._persistHealth = { ...this._persistHealth, consecutiveFailures: 0 };
      return;
    }
    // 記録は warn より先に行い、warn が投げても握り潰す。閉じた標準出力への console.warn は
    // EPIPE で投げるので（`npm run dev | head`）、包まないと **発注はメモリ上で成立している
    // のに、ルートが封筒でない 500 を返す**（実測: `{"statusCode":500,"code":"EPIPE",...}`）。
    // クライアントは失敗と見て再送し、二重注文になる。書き込みが失敗しても 2xx を返すのが
    // ここの約束（docs/fidelity.md の「状態の永続化」）で、ログに出せなかったことで
    // その約束を破ってはならない。saveState 側も同じ扱い。
    //
    // 時刻は `this.now()` ではなく実時刻（`nowIso()`）で記録する。診断のための記録で、
    // 「いつディスクに書けなかったか」は時計をどこへ動かしていても実時刻で読めるべきため。
    this._persistHealth = {
      lastError: { at: nowIso(), message: r.error },
      consecutiveFailures: this._persistHealth.consecutiveFailures + 1,
    };
    try {
      // エラーメッセージは JSON で包む。fs のエラーは対象のパスを生のまま含み
      // （`rename '/a\nb.tmp' -> '/a\nb'`）、パスは BITBANK_MOCK_STATE_PATH 由来なので、
      // 包まないと改行でログ行を割られる。
      this.logger.warn(`persist failed: ${JSON.stringify(r.error)}`);
    } catch {
      // 失敗は既に `_persistHealth` へ記録済みなので、ログに出せなくても見る手段は残る。
    }
  }
}

/**
 * 仮想時計を使える状態と設定か。使えなければ throw する（起動を止める）。
 *
 * - `fillMode` が `manual` でない: market モードの `tick()` は `now()` を足の取得範囲の終端に
 *   使い、終わりに `lastTickAt` を `now()` で上書きする。仮想時計ではその `now()` が
 *   `lastTickAt` そのものなので、時計が永久に止まる。env の組み合わせは `src/index.ts` が
 *   先に断る（`virtualClockConflicts()`）ので、ここはそれを通らない組み立てへの歯止め
 * - `lastTickAt` が日付として解釈できない（状態ファイル由来）: `now()` が `NaN` になり、
 *   互換ルートが記録する時刻を作る `toISOString()` が `RangeError` で落ちる（封筒でない 500）。
 *   実時刻モードでは `lastTickAt` を記録の時刻に使わないので、ここでだけ断る
 */
function assertVirtualClockUsable(state: PaperState, mode: FillMode): void {
  if (mode !== "manual") {
    throw new Error(`virtual clock requires fillMode "manual" (got ${JSON.stringify(mode)})`);
  }
  if (Number.isNaN(Date.parse(state.lastTickAt))) {
    // 状態ファイル由来の文字列なので JSON で包む（改行でログ行を割らせない）。
    throw new Error(
      `virtual clock requires a parseable lastTickAt (got ${JSON.stringify(state.lastTickAt)})`,
    );
  }
}

/**
 * 状態ファイルを読んで SessionStore を作る。ファイルが無いときだけ初期状態で始める。
 *
 * 読み込みが失敗したら throw して起動を止める（fail-closed）。壊れた JSON・スキーマ違反に
 * 加えて、不変量を破る v3 の状態と、不変量の前提（id の一意性・採番と既存 id の整合・
 * `startAmount > 0`）を破る v3 の状態も失敗になる。判定は `loadState` が行い、不変量 6 の
 * ロック額は手数料込みなので、SessionStore と同じ手数料率とロガーを渡す。
 */
export async function loadOrInitDefault(
  initialJpy: number,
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
