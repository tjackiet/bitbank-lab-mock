import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { type FileHandle, mkdir, open, readFile, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";

const MAX_ATTEMPTS = 3;

export type StateLock = {
  readonly path: string;
  release(): Promise<void>;
};

export function stateLockPath(statePath: string): string {
  return `${statePath}.lock`;
}

function errorCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

/** ESRCH 以外（EPERM など）は生きているとみなす。誤って奪うと二重起動になるため。 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errorCode(e) !== "ESRCH";
  }
}

type Holder = { pid: number; host: string | null; token: string | null };

function parseHolder(raw: string): Holder | null {
  const [pidLine = "", hostLine = "", tokenLine = ""] = raw.split("\n");
  const pid = Number(pidLine.trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return { pid, host: hostLine.trim() || null, token: tokenLine.trim() || null };
}

/** ファイルが無ければ "missing"、pid が読めなければ null を返す。ENOENT 以外の読み取りの失敗は投げる。 */
async function readHolder(lockPath: string): Promise<Holder | "missing" | null> {
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (e) {
    if (errorCode(e) === "ENOENT") return "missing";
    throw e;
  }
  return parseHolder(raw);
}

/** 読めないときは pid が読めないのと同じに扱い、奪わない。 */
async function readOthersHolder(lockPath: string): Promise<Holder | "missing" | null> {
  try {
    return await readHolder(lockPath);
  } catch {
    return null;
  }
}

/** パスではなく識別子で見分ける。パスだと同じファイルを指す別のパスがすり抜ける。 */
const tokensHeldByThisProcess = new Set<string>();

/** コンテナでは再起動後も pid が同じになる。ホスト名も見て、別コンテナのロックファイルは奪わない。 */
function leftBySamePid(holder: Holder): boolean {
  if (holder.pid !== process.pid || holder.host === null || holder.host !== hostname()) {
    return false;
  }
  return holder.token === null || !tokensHeldByThisProcess.has(holder.token);
}

/** 書けなかったら作ったファイルを消してから投げる。空のロックファイルが残ると、手で消すまで起動できない。 */
async function tryCreate(lockPath: string, token: string): Promise<boolean> {
  let fh: FileHandle;
  try {
    fh = await open(lockPath, "wx");
  } catch (e) {
    if (errorCode(e) === "EEXIST") return false;
    throw e;
  }
  try {
    await fh.writeFile(`${process.pid}\n${hostname()}\n${token}\n`, "utf8");
  } catch (e) {
    await discard(fh, lockPath);
    throw e;
  }
  try {
    await fh.close();
  } catch (e) {
    await discard(null, lockPath);
    throw e;
  }
  return true;
}

async function discard(fh: FileHandle | null, lockPath: string): Promise<void> {
  if (fh) {
    try {
      await fh.close();
    } catch {
      /* 閉じられなくても消しにいく */
    }
  }
  try {
    await unlink(lockPath);
  } catch {
    /* 消せなくても元の例外を返す */
  }
}

export class StateLockedError extends Error {
  constructor(
    readonly lockPath: string,
    readonly holderPid: number | null,
  ) {
    const who =
      holderPid === null
        ? "保持プロセスを特定できません（ロックファイルに pid がありません）"
        : `pid ${holderPid} が使用中です`;
    super(
      `状態ファイルは他のプロセスが使用中です: ${lockPath}\n` +
        `${who}。\n` +
        "同じ状態ファイルを 2 プロセスから使うと、両方が成功を返しながら片方の注文が" +
        "丸ごと消え、order id も重複します。\n" +
        "並列にシナリオを流すときは BITBANK_MOCK_STATE_PATH を分けてください。\n" +
        "保持プロセスが既に居ないことが確かなら、このファイルを消してから起動してください。",
    );
    this.name = "StateLockedError";
  }
}

/** loadOrInitDefault() の中では取らない。あちらはテストが状態ファイルを読み直すのにも使う。 */
export function acquireStateLock(statePath: string): Promise<StateLock> {
  // 同じ残ったロックファイルを並行して奪い合わないよう 1 つずつ進める。別名のパスがあるのでパスごとには分けない。
  const run = acquiring.then(() => acquireInTurn(statePath));
  acquiring = run.catch(() => undefined);
  return run;
}

let acquiring: Promise<unknown> = Promise.resolve();

async function acquireInTurn(statePath: string): Promise<StateLock> {
  const lockPath = stateLockPath(statePath);
  // ファイルへ書く前に登録する。書いたのに登録が無い瞬間を作らない。
  const token = randomUUID();
  tokensHeldByThisProcess.add(token);
  try {
    await createLockFile(lockPath, token);
  } catch (e) {
    tokensHeldByThisProcess.delete(token);
    throw e;
  }
  return makeLock(lockPath, token);
}

async function createLockFile(lockPath: string, token: string): Promise<void> {
  // 初回起動では状態ファイルの階層がまだ無い。残っても次の起動が奪うので fsync はしない。
  await mkdir(dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (await tryCreate(lockPath, token)) {
      // 奪い合いで別プロセスに作り直されていないか読み直す。競合の窓を狭めるだけで、無くせはしない。
      // 読めないときは投げる。周回を続けると、自分が書いたロックファイルを生きているプロセスのものと判定して起動に失敗する。
      const mine = await readHolder(lockPath);
      if (mine !== "missing" && mine?.token === token) return;
      continue;
    }

    const holder = await readOthersHolder(lockPath);
    // 保持プロセスが手放した直後なので、作り直しを試す。
    if (holder === "missing") continue;
    // pid が読めない間は奪わない。相手が `wx` で作った直後かもしれない。
    if (holder === null) throw new StateLockedError(lockPath, null);
    if (!leftBySamePid(holder) && isAlive(holder.pid)) {
      throw new StateLockedError(lockPath, holder.pid);
    }

    try {
      await unlink(lockPath);
    } catch (e) {
      if (errorCode(e) !== "ENOENT") throw e;
    }
  }

  const last = await readOthersHolder(lockPath);
  throw new StateLockedError(lockPath, last === "missing" || last === null ? null : last.pid);
}

function makeLock(lockPath: string, token: string): StateLock {
  let removed = false;

  // exit のハンドラは同期でしか動けないので、同期の API で読んで消す。
  const onExit = () => {
    if (removed) return;
    removed = true;
    tokensHeldByThisProcess.delete(token);
    try {
      if (parseHolder(readFileSync(lockPath, "utf8"))?.token === token) unlinkSync(lockPath);
    } catch {
      /* 消せなくても停止は妨げない */
    }
  };
  process.once("exit", onExit);

  return {
    path: lockPath,
    async release() {
      if (removed) return;
      // 識別子が自分のものでなければ消さない。別のプロセスが作り直したロックファイルを消すと二重起動になる。
      // 読んでから消すまでの間に作り直される競合は残る。
      const holder = await readHolder(lockPath);
      if (holder !== "missing" && holder?.token === token) {
        try {
          await unlink(lockPath);
        } catch (e) {
          if (errorCode(e) !== "ENOENT") throw e;
        }
      }
      // 消せてから印を付けて exit の保険を外す。先に外すと、unlink が失敗したときにロックファイルが残る。
      removed = true;
      tokensHeldByThisProcess.delete(token);
      process.removeListener("exit", onExit);
    },
  };
}
