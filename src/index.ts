import { defaultStatePath, sweepOrphanTempFiles } from "./engine/persist.ts";
import { PRIVATE_STREAM_PATH } from "./routes/private-stream.ts";
import {
  apiCredentials,
  apiCredentialsConflict,
  clockMode,
  fillMode,
  isControlEnabled,
  listenHost,
  persistFailureMode,
  virtualClockConflicts,
} from "./server/config.ts";
import { buildServer } from "./server/http.ts";
import { acquireStateLock, StateLockedError } from "./store/lock.ts";
import { loadOrInitDefault } from "./store/session.ts";

const DEFAULT_PORT = 14000;
const DEFAULT_INITIAL_JPY = 1_000_000;

/**
 * listen ポートを決める。`serve --port` が `BITBANK_MOCK_PORT` より先で、どちらも無ければ
 * `14000`。**指定があるのに読めないときは、既定へ落とさずに断る**（`{ error }`）。
 *
 * 改訂前は読めない値（`abc` / `0` / `70000` / 値の無い `--port`）を黙って捨て、次の候補か
 * `14000` で起動していた。**指定したつもりのポートとは別のポートで動く**ので、利用側は繋がらない
 * 理由を起動ログから探すことになり、`14000` に別のモックが居れば起動時の排他か `EADDRINUSE` で
 * 落ちる。仮想時計や認証の設定と同じく、矛盾した指定は状態ファイルに触れる前に断る。
 *
 * 読むのは 10 進の数字だけの並び（`Number()` は `0x50` や `8e3` も数として読むので使わない）。
 */
function parsePort(argv: string[]): number | { error: string } {
  const parse = (raw: string): number | null => {
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return n >= 1 && n <= 65535 ? n : null;
  };
  const i = argv.indexOf("--port");
  if (i >= 0) {
    const raw = argv[i + 1];
    if (raw === undefined) return { error: "--port に値がありません" };
    const n = parse(raw);
    return n ?? { error: `--port ${JSON.stringify(raw)}` };
  }
  const env = process.env.BITBANK_MOCK_PORT;
  if (env !== undefined && env !== "") {
    const n = parse(env);
    return n ?? { error: `BITBANK_MOCK_PORT=${JSON.stringify(env)}` };
  }
  return DEFAULT_PORT;
}

/**
 * `serve` の後ろにある、読めない引数を返す。読むのは `--port <値>` の 1 組だけである。
 *
 * `--port=14001` のような形や、2 つ目の `--port` は `parsePort()` が拾わない。黙って捨てると
 * 既定の `14000` で起動して、指定したつもりのポートとは別のポートで動く。読めないポートの値と
 * 同じく、起動しないで知らせる。
 */
function unknownArgs(argv: string[]): string[] {
  const rest = argv.slice(1);
  const i = rest.indexOf("--port");
  if (i >= 0) rest.splice(i, 2);
  return rest;
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? "serve";
  if (cmd !== "serve") {
    console.error(`unknown command: ${cmd}`);
    process.exit(1);
  }
  const unknown = unknownArgs(argv);
  if (unknown.length > 0) {
    console.error(
      `unknown argument: ${unknown.map((a) => JSON.stringify(a)).join(" ")}` +
        "（ポートは `serve --port <番号>` の形で指定してください）",
    );
    process.exit(1);
  }
  const port = parsePort(argv);
  if (typeof port !== "number") {
    console.error(`ポートは 1 から 65535 の整数で指定してください: ${port.error}`);
    process.exit(1);
  }
  const control = isControlEnabled();
  const mode = fillMode();
  const clock = clockMode();
  const persistMode = persistFailureMode();
  const host = listenHost();

  // 仮想時計と矛盾する設定なら、状態ファイルに触れる前に断る。warn で済ませて実時刻へ落とすと、
  // 時計を進めたつもりの実験が黙って実時刻で走る。
  const conflicts = virtualClockConflicts();
  if (conflicts.length > 0) {
    console.error(
      "BITBANK_MOCK_CLOCK=virtual は BITBANK_MOCK_CONTROL=1 かつ manual モードのときだけ使えます: " +
        conflicts.join(" / "),
    );
    process.exit(1);
  }

  // 認証のキーとシークレットが片方だけなら、同じく状態ファイルに触れる前に断る。
  // warn で済ませて検証を切ると、署名を確かめているつもりの実験が黙って検証なしで走る。
  // 値そのものは出さない。
  const credentialsConflict = apiCredentialsConflict();
  if (credentialsConflict !== null) {
    console.error(
      "BITBANK_MOCK_API_KEY と BITBANK_MOCK_API_SECRET は両方を設定するか、どちらも設定しないでください: " +
        credentialsConflict,
    );
    process.exit(1);
  }
  const credentials = apiCredentials();

  // 状態ファイルを読む前に排他を取る。取れなければ起動しない。
  // 2 プロセスが同じ状態ファイルを使うと、両方が成功を返しながら片方の注文が丸ごと消える。
  const statePath = defaultStatePath("default");
  const lock = await acquireStateLock(statePath);

  // 排他を取ったあとで掃除する。ロックが無いと、他プロセスが書いている最中の
  // 一時ファイルを消しかねない。
  const swept = await sweepOrphanTempFiles(statePath, {
    logger: { warn: (m) => console.warn(m), info: (m) => console.log(m) },
  });
  if (swept > 0) console.log(`孤児の一時ファイルを ${swept} 件片付けました`);

  // ロックと同じ statePath を渡す。導出を 2 か所に持つと、片方だけ変わったときに
  // 「ロックしたファイルとは別のファイルを読む」形になる。
  const store = await loadOrInitDefault(DEFAULT_INITIAL_JPY, {
    path: statePath,
    logger: { warn: (m) => console.warn(m), info: (m) => console.log(m) },
    fillMode: mode,
    clockMode: clock,
  });
  const fastify = await buildServer({
    store,
    logger: true,
    controlEnabled: control,
    controlToken: process.env.BITBANK_MOCK_CONTROL_TOKEN,
    apiCredentials: credentials,
  });

  // 落とすときにロックを置いていかない。SIGKILL で残った分は次の起動が stale として奪う。
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} を受け取ったので停止します`);
    // 停止の経路から例外を出さない。ハンドラは `void shutdown(signal)` で呼ぶので、
    // ここで投げると unhandled rejection になり、**`process.exit()` に到達しないまま**
    // ランタイム任せで落ちる（スタックトレース付きの終了コード 1 になることを実測した）。
    let exitCode = 0;
    try {
      await fastify.close();
    } catch (e) {
      exitCode = 1;
      console.error(`サーバを停止できませんでした: ${e}`);
    } finally {
      // 解放の失敗で停止を止めない。残ったロックは次の起動が stale として奪う。
      await lock
        .release()
        .catch((e: unknown) => console.warn(`ロックファイルを消せませんでした: ${e}`));
      process.exit(exitCode);
    }
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void shutdown(signal);
    });
  }

  try {
    await fastify.listen({ port, host });
  } catch (e) {
    // 解放に失敗しても、投げ直すのは listen の失敗のほう。原因を後片付けで隠さない。
    await lock
      .release()
      .catch((re: unknown) => console.warn(`ロックファイルを消せませんでした: ${re}`));
    throw e;
  }
  // persistFailure は既定が degrade（v0.1.0 からの変更）なので、起動時に見えるようにしておく。
  console.log(
    `bitbank-lab-mock listening on http://${host}:${port} fillMode=${mode} ` +
      `persistFailure=${persistMode}${control ? " control=on" : ""}` +
      `${clock === "virtual" ? " clock=virtual" : ""}${credentials ? " auth=on" : ""}`,
  );
  // private stream は PubNub ではなく素の WebSocket なので、接続先を起動時に見せておく。
  console.log(`private stream: ws://${host}:${port}${PRIVATE_STREAM_PATH}`);
}

main().catch((e) => {
  // 排他で弾かれたときは、スタックではなく何をすればよいかだけを出す。
  if (e instanceof StateLockedError) console.error(e.message);
  else console.error(e);
  process.exit(1);
});
