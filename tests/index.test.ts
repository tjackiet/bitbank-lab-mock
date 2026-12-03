import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireStateLock, StateLockedError, stateLockPath } from "../src/store/lock.ts";
import { timeWindowHeaders } from "./server/auth-sign.ts";
import {
  collectStderr,
  collectStdout,
  freePort,
  requestJson,
  spawnServer,
  waitForClose,
  waitForExit,
  waitUntilListening,
} from "./server-process.ts";

/**
 * `src/index.ts` が状態ファイルの排他を取っていることを、実プロセスで固定する。
 *
 * ロック自体の挙動は `tests/store/lock.test.ts` が見ている。ここで守るのは**配線**である。
 * `acquireStateLock()` の呼び出しを `src/index.ts` から外しても、他の 398 件は 1 件も
 * 落ちない（隔離コピーで実測）。外れると二重起動が黙って戻り、片方の注文が丸ごと消える。
 *
 * サーバを 1 本だけ起こし、ロックはこのテストプロセスから見る。2 本起こして弾かれるのを
 * 見るほうが直接的だが、弾かれた側の標準エラーを読む形になる。「走っているサーバが状態
 * ファイルのロックを持っている」を確かめれば同じことが言える。
 */

describe("src/index.ts: 状態ファイルの排他", () => {
  let dir: string | null = null;
  let child: ChildProcess | null = null;

  afterEach(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await waitForExit(child);
    }
    child = null;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it("走っているサーバがロックを持ち、停止すると手放す", async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-index-"));
    const statePath = join(dir, "state.json");
    const lockPath = stateLockPath(statePath);

    child = spawnServer({
      BITBANK_MOCK_STATE_PATH: statePath,
      BITBANK_MOCK_PORT: String(await freePort()),
      BITBANK_MOCK_CONTROL: "1",
    });
    await waitUntilListening(child);

    // ロックは走っているサーバ自身のもの。--import で起こしているので pid が一致する。
    expect(existsSync(lockPath)).toBe(true);
    expect((await readFile(lockPath, "utf8")).split("\n")[0]).toBe(String(child.pid));

    // 2 本目に当たるものは取れない。
    await expect(acquireStateLock(statePath)).rejects.toThrow(StateLockedError);

    // SIGTERM で手放す。置き去りにすると、次の起動が stale 判定を通る必要が出る。
    child.kill("SIGTERM");
    await waitForExit(child);
    expect(existsSync(lockPath)).toBe(false);

    const lock = await acquireStateLock(statePath);
    await lock.release();
  }, 40_000);
});

/**
 * 起動引数の契約を固定する。
 *
 * `src/index.ts` は引数の 1 つ目をサブコマンドとして読むので（`serve` 以外は拒否）、
 * **`--port` を単独で渡すと起動しない**。README がこれを「`--port` または
 * `BITBANK_MOCK_PORT`」とだけ書いていて実際と食い違っていたのは、**argv を通る経路に
 * テストが 1 件も無かった**ためである（ポートを渡す既存のテストは環境変数を使う）。
 *
 * ここで固定するのは「どちらが正しいか」ではなく**現在の挙動**で、README はこれに
 * 合わせてある。引数の読み方を変えるなら、このテストが先に落ちる。
 */
describe("src/index.ts: 起動引数", () => {
  let dir: string | null = null;
  let child: ChildProcess | null = null;

  afterEach(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await waitForExit(child);
    }
    child = null;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it("`--port` を単独で渡すと、状態ファイルに触れる前に終了コード 1 で断る", async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-argv-"));
    const statePath = join(dir, "state.json");

    child = spawnServer({ BITBANK_MOCK_STATE_PATH: statePath }, [
      "--port",
      String(await freePort()),
    ]);
    const stderr = collectStderr(child);

    // 起動してしまった場合にタイムアウトまで待たない。listen ログが先に出たらその場で落とす。
    // `waitUntilListening()` は起動前に終了すると reject するので、そちらも「終了した」に寄せる。
    const outcome = await Promise.race([
      waitForExit(child).then(() => "exited" as const),
      waitUntilListening(child).then(
        () => "listening" as const,
        () => "exited" as const,
      ),
    ]);

    expect(outcome).toBe("exited");
    // stderr を最後まで読み切ってから中身を見る（`waitForClose()` の注記）。
    await waitForClose(child);
    expect(child.exitCode).toBe(1);
    expect(stderr()).toContain("unknown command: --port");
    // サブコマンドの判定は排他より前なので、ロックも状態ファイルも作られない。
    expect(existsSync(stateLockPath(statePath))).toBe(false);
    expect(existsSync(statePath)).toBe(false);
  }, 40_000);

  it("`serve --port` は渡したポートで listen する", async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-argv-"));
    const port = await freePort();

    child = spawnServer(
      { BITBANK_MOCK_STATE_PATH: join(dir, "state.json"), BITBANK_MOCK_CONTROL: "1" },
      ["serve", "--port", String(port)],
    );
    const out = await waitUntilListening(child);

    // 既定の 14000 ではなく渡した値で上がっていること。
    expect(out).toContain(`:${port}`);
    expect(port).not.toBe(14000);
  }, 40_000);

  /**
   * 指定があるのに読めないポートは、既定の 14000 へ落とさずに断る。
   *
   * 改訂前は読めない値を黙って捨てて次の候補か 14000 で起動していたので、**指定したつもりの
   * ポートとは別のポートで動いた**。`0x50` と `8e3` は `Number()` なら 80 / 8000 と読める値で、
   * 10 進の数字だけを受けることの対照。
   */
  it.each([
    ["--port が数字でない", {}, ["serve", "--port", "abc"], '--port "abc"'],
    ["--port に値が無い", {}, ["serve", "--port"], "--port に値がありません"],
    ["--port が範囲の外", {}, ["serve", "--port", "65536"], '--port "65536"'],
    ["--port が 16 進", {}, ["serve", "--port", "0x50"], '--port "0x50"'],
    ["環境変数が範囲の外", { BITBANK_MOCK_PORT: "0" }, ["serve"], 'BITBANK_MOCK_PORT="0"'],
    ["環境変数が指数", { BITBANK_MOCK_PORT: "8e3" }, [], 'BITBANK_MOCK_PORT="8e3"'],
  ])(
    "%s なら、状態ファイルに触れる前に終了コード 1 で断る",
    async (_label, env, args, message) => {
      dir = await mkdtemp(join(tmpdir(), "bitbank-mock-argv-"));
      const statePath = join(dir, "state.json");

      child = spawnServer({ BITBANK_MOCK_STATE_PATH: statePath, ...env }, args);
      const stderr = collectStderr(child);
      const outcome = await Promise.race([
        waitForExit(child).then(() => "exited" as const),
        waitUntilListening(child).then(
          () => "listening" as const,
          () => "exited" as const,
        ),
      ]);

      expect(outcome).toBe("exited");
      // stderr を最後まで読み切ってから中身を見る（`waitForClose()` の注記）。
      await waitForClose(child);
      expect(child.exitCode).toBe(1);
      expect(stderr()).toContain("ポートは 1 から 65535 の整数で指定してください");
      expect(stderr()).toContain(message);
      expect(existsSync(stateLockPath(statePath))).toBe(false);
      expect(existsSync(statePath)).toBe(false);
    },
    40_000,
  );

  /**
   * `serve` の後ろで読むのは `--port <値>` だけ。読めない引数を黙って捨てると、`--port=14001` が
   * 既定の 14000 で起動する（指定したつもりのポートとは別のポートで動く）。
   */
  it.each([
    ["--port=値 の形", ["serve", "--port=14001"], '"--port=14001"'],
    ["知らない引数", ["serve", "--verbose"], '"--verbose"'],
    ["2 つ目の --port", ["serve", "--port", "14001", "--port", "14002"], '"--port" "14002"'],
  ])(
    "%s は、状態ファイルに触れる前に終了コード 1 で起動をやめる",
    async (_label, args, message) => {
      dir = await mkdtemp(join(tmpdir(), "bitbank-mock-argv-"));
      const statePath = join(dir, "state.json");

      child = spawnServer({ BITBANK_MOCK_STATE_PATH: statePath }, args);
      const stderr = collectStderr(child);
      const outcome = await Promise.race([
        waitForExit(child).then(() => "exited" as const),
        waitUntilListening(child).then(
          () => "listening" as const,
          () => "exited" as const,
        ),
      ]);

      expect(outcome).toBe("exited");
      // stderr を最後まで読み切ってから中身を見る（`waitForClose()` の注記）。
      await waitForClose(child);
      expect(child.exitCode).toBe(1);
      expect(stderr()).toContain(`unknown argument: ${message}`);
      expect(existsSync(stateLockPath(statePath))).toBe(false);
      expect(existsSync(statePath)).toBe(false);
    },
    40_000,
  );
});

/**
 * 仮想時計（`BITBANK_MOCK_CLOCK=virtual`）の配線。
 *
 * - control 有効かつ manual のときだけ起動し、それ以外と同時に指定されたら**起動を断る**。
 *   断る判定は状態ファイルに触れる前（ロックも取らない）
 * - 時計は状態ファイルの `lastTickAt` なので、**再起動しても続く**（利用側の「再同期」を
 *   仮想時刻のまま試せる）。`POST /_control/reset` で実時刻に戻る
 *
 * `SessionStore` 側の検査は `tests/store/session.test.ts` が見る。ここは `src/index.ts` が
 * env を読んで渡しているか、断る判定を持っているかという配線だけを見る。
 */
describe("src/index.ts: 仮想時計", () => {
  let dir: string | null = null;
  let child: ChildProcess | null = null;

  afterEach(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await waitForExit(child);
    }
    child = null;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it.each([
    ["control 無効", { BITBANK_MOCK_CONTROL: undefined, BITBANK_MOCK_FILL_MODE: undefined }, 2],
    ["FILL_MODE=market", { BITBANK_MOCK_CONTROL: "1", BITBANK_MOCK_FILL_MODE: "market" }, 1],
    ["その両方", { BITBANK_MOCK_CONTROL: undefined, BITBANK_MOCK_FILL_MODE: "market" }, 2],
  ])(
    "%s と同時に指定すると、状態ファイルに触れる前に終了コード 1 で断る",
    async (_label, env, reasons) => {
      dir = await mkdtemp(join(tmpdir(), "bitbank-mock-clock-"));
      const statePath = join(dir, "state.json");

      child = spawnServer({
        ...env,
        BITBANK_MOCK_CLOCK: "virtual",
        BITBANK_MOCK_STATE_PATH: statePath,
        BITBANK_MOCK_PORT: String(await freePort()),
      });
      const stderr = collectStderr(child);
      const outcome = await Promise.race([
        waitForExit(child).then(() => "exited" as const),
        waitUntilListening(child).then(
          () => "listening" as const,
          () => "exited" as const,
        ),
      ]);

      expect(outcome).toBe("exited");
      // stderr を最後まで読み切ってから中身を見る（`waitForClose()` の注記）。
      await waitForClose(child);
      expect(child.exitCode).toBe(1);
      expect(stderr()).toContain("BITBANK_MOCK_CLOCK=virtual は");
      // 当たった理由を全部並べる（control 無効の既定は market なので 2 つ出る）。
      expect(stderr().split(" / ")).toHaveLength(reasons);
      expect(existsSync(stateLockPath(statePath))).toBe(false);
      expect(existsSync(statePath)).toBe(false);
    },
    40_000,
  );

  it("再起動しても時計が続き、reset で実時刻に戻る", async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-clock-"));
    const statePath = join(dir, "state.json");
    const port = await freePort();
    const env = {
      BITBANK_MOCK_CLOCK: "virtual",
      BITBANK_MOCK_CONTROL: "1",
      BITBANK_MOCK_FILL_MODE: undefined,
      BITBANK_MOCK_STATE_PATH: statePath,
      BITBANK_MOCK_PORT: String(port),
    };
    const V = Date.parse("2020-02-03T04:05:06.789Z");
    const order = { pair: "btc_jpy", side: "buy", type: "limit", price: 5_000_000, amount: 0.001 };
    type State = { lastTickAt: string; clock?: { mode: string } };

    child = spawnServer(env);
    await waitUntilListening(child);
    // env が store まで届いている（仮想時計が効いている）ことを応答で見る。
    const fresh = (await requestJson(port, "GET", "/_control/state")).body as State;
    expect(fresh.clock).toEqual({ mode: "virtual" });
    // 実時刻から離した時刻へ置き、そこから 1 ミリ秒だけ進める。
    expect((await requestJson(port, "POST", "/_control/clock", { lastTickAt: V })).status).toBe(
      200,
    );
    expect((await requestJson(port, "POST", "/_control/clock", { advanceMs: 1 })).status).toBe(200);
    const first = await requestJson(port, "POST", "/v1/user/spot/order", order);
    expect(first.body).toMatchObject({ success: 1, data: { order_id: 1, ordered_at: V + 1 } });
    child.kill("SIGTERM");
    await waitForExit(child);

    child = spawnServer(env);
    await waitUntilListening(child);
    const state = (await requestJson(port, "GET", "/_control/state")).body as State;
    expect(state.lastTickAt).toBe(new Date(V + 1).toISOString());
    expect(state.clock).toEqual({ mode: "virtual" });
    // 再起動の後に出した注文も、同じ仮想時刻で記録される（時計は自分では進まない）。
    const second = await requestJson(port, "POST", "/v1/user/spot/order", order);
    expect(second.body).toMatchObject({ success: 1, data: { order_id: 2, ordered_at: V + 1 } });

    const before = Date.now();
    expect((await requestJson(port, "POST", "/_control/reset")).status).toBe(200);
    const reset = (await requestJson(port, "GET", "/_control/state")).body as State;
    expect(Date.parse(reset.lastTickAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(reset.lastTickAt)).toBeLessThanOrEqual(Date.now());
  }, 60_000);
});

/**
 * 認証ヘッダの検証（`BITBANK_MOCK_API_KEY` / `BITBANK_MOCK_API_SECRET`）の配線。
 *
 * - **片方だけ設定したら起動を断る**。断る判定は状態ファイルに触れる前（ロックも取らない）で、
 *   仮想時計の条件違反と同じ扱い
 * - 両方そろえば検証が効き、起動の行に `auth=on` が出る。断った要求のログには理由とメソッドとパス
 *   だけが出て、**シークレット・署名・署名対象の文字列は出ない**
 *
 * 判定そのものは `tests/server/auth.test.ts` が見る。ここは `src/index.ts` が env を読んで渡しているかと、
 * 実際のログに何が出るかだけを見る。
 */
describe("src/index.ts: 認証ヘッダの検証", () => {
  let dir: string | null = null;
  let child: ChildProcess | null = null;

  afterEach(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await waitForExit(child);
    }
    child = null;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it.each([
    ["キーだけ", { BITBANK_MOCK_API_KEY: "one-sided-key", BITBANK_MOCK_API_SECRET: undefined }],
    [
      "シークレットだけ",
      { BITBANK_MOCK_API_KEY: undefined, BITBANK_MOCK_API_SECRET: "one-sided-secret" },
    ],
    [
      "キーと空文字のシークレット",
      { BITBANK_MOCK_API_KEY: "one-sided-key", BITBANK_MOCK_API_SECRET: "" },
    ],
  ])(
    "%s を設定すると、状態ファイルに触れる前に終了コード 1 で断る",
    async (_label, env) => {
      dir = await mkdtemp(join(tmpdir(), "bitbank-mock-auth-"));
      const statePath = join(dir, "state.json");

      child = spawnServer({
        ...env,
        BITBANK_MOCK_STATE_PATH: statePath,
        BITBANK_MOCK_PORT: String(await freePort()),
      });
      const stderr = collectStderr(child);
      const outcome = await Promise.race([
        waitForExit(child).then(() => "exited" as const),
        waitUntilListening(child).then(
          () => "listening" as const,
          () => "exited" as const,
        ),
      ]);

      expect(outcome).toBe("exited");
      // stderr を最後まで読み切ってから中身を見る（`waitForClose()` の注記）。
      await waitForClose(child);
      expect(child.exitCode).toBe(1);
      expect(stderr()).toContain("BITBANK_MOCK_API_KEY と BITBANK_MOCK_API_SECRET は");
      // 値そのものは出さない。
      expect(stderr()).not.toContain("one-sided-key");
      expect(stderr()).not.toContain("one-sided-secret");
      expect(existsSync(stateLockPath(statePath))).toBe(false);
      expect(existsSync(statePath)).toBe(false);
    },
    40_000,
  );

  it("両方を設定すると検証が効き、断った要求のログに秘密を出さない", async () => {
    dir = await mkdtemp(join(tmpdir(), "bitbank-mock-auth-"));
    const port = await freePort();
    const key = "index-test-key";
    const secret = "index-test-secret-value";
    child = spawnServer({
      BITBANK_MOCK_API_KEY: key,
      BITBANK_MOCK_API_SECRET: secret,
      BITBANK_MOCK_CONTROL: "1",
      BITBANK_MOCK_STATE_PATH: join(dir, "state.json"),
      BITBANK_MOCK_PORT: String(port),
    });
    const stdout = collectStdout(child);
    const listening = await waitUntilListening(child);
    expect(listening).toBeDefined();

    const order = { pair: "btc_jpy", side: "buy", type: "limit", price: 5_000_000, amount: 0.001 };
    const body = JSON.stringify(order);
    const sign = (s: string) =>
      timeWindowHeaders({ key, secret: s, requestTime: String(Date.now()), target: { body } });

    // 正しい署名は通る。
    const ok = await requestJson(port, "POST", "/v1/user/spot/order", order, sign(secret));
    expect(ok.body).toMatchObject({ success: 1, data: { order_id: 1 } });

    // 別のシークレットで署名した要求は断られ、ログには理由とメソッドとパスだけが出る。
    const bad = sign("wrong-secret");
    const rejected = await requestJson(port, "POST", "/v1/user/spot/order", order, bad);
    expect(rejected).toEqual({ status: 200, body: { success: 0, data: { code: 20005 } } });

    // ログは子プロセスの標準出力を経て届くので、行が現れるまで待つ（応答より遅れて届き得る）。
    const deadline = Date.now() + 10_000;
    while (!stdout().includes("auth rejected") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const log = stdout();
    expect(log).toContain("auth=on");
    const line = log.split("\n").find((l) => l.includes("auth rejected"));
    expect(line).toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({
      msg: "auth rejected: signature mismatch",
      method: "POST",
      path: "/v1/user/spot/order",
    });
    // シークレット・署名・署名対象の文字列（本文を含む）は、どの行にも出ない。
    for (const leaked of [
      secret,
      bad["ACCESS-SIGNATURE"]!,
      sign(secret)["ACCESS-SIGNATURE"]!,
      body,
      bad["ACCESS-REQUEST-TIME"]! + bad["ACCESS-TIME-WINDOW"]!,
    ]) {
      expect(log).not.toContain(leaked);
    }
  }, 40_000);
});
