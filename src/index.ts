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

/** 読めない指定は既定へ落とさずエラーにする。黙って別のポートで起動させない。 */
function parsePort(argv: string[]): number | { error: string } {
  const parse = (raw: string): number | null => {
    // Number() は 0x50 や 8e3 も読むので、10 進の数字だけを受ける。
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

  // 状態ファイルに触れる前に終了する。警告で済ませると、時計を進めたつもりの実験が黙って実時刻で走る。
  const conflicts = virtualClockConflicts();
  if (conflicts.length > 0) {
    console.error(
      "BITBANK_MOCK_CLOCK=virtual は BITBANK_MOCK_CONTROL=1 かつ manual モードのときだけ使えます: " +
        conflicts.join(" / "),
    );
    process.exit(1);
  }

  // 同じく終了する。警告で済ませると、署名を確かめているつもりの実験が黙って検証なしで走る。値は出さない。
  const credentialsConflict = apiCredentialsConflict();
  if (credentialsConflict !== null) {
    console.error(
      "BITBANK_MOCK_API_KEY と BITBANK_MOCK_API_SECRET は両方を設定するか、どちらも設定しないでください: " +
        credentialsConflict,
    );
    process.exit(1);
  }
  const credentials = apiCredentials();

  // 状態ファイルを読む前に排他を取る。
  const statePath = defaultStatePath("default");
  const lock = await acquireStateLock(statePath);

  // 排他を取った後で掃除する。先に掃除すると、他プロセスが書いている途中の一時ファイルを消しかねない。
  const swept = await sweepOrphanTempFiles(statePath, {
    logger: { warn: (m) => console.warn(m), info: (m) => console.log(m) },
  });
  if (swept > 0) console.log(`孤児の一時ファイルを ${swept} 件片付けました`);

  // 排他を取ったのと同じパスを渡す。導出を 2 か所に持つと、別のファイルを読むおそれがある。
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

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} を受け取ったので停止します`);
    // ここから例外を出さない。void で呼ぶので、投げると process.exit() に届かず unhandled rejection で落ちる。
    let exitCode = 0;
    try {
      await fastify.close();
    } catch (e) {
      exitCode = 1;
      console.error(`サーバを停止できませんでした: ${e}`);
    } finally {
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
  console.log(
    `bitbank-lab-mock listening on http://${host}:${port} fillMode=${mode} ` +
      `persistFailure=${persistMode}${control ? " control=on" : ""}` +
      `${clock === "virtual" ? " clock=virtual" : ""}${credentials ? " auth=on" : ""}`,
  );
  console.log(`private stream: ws://${host}:${port}${PRIVATE_STREAM_PATH}`);
}

main().catch((e) => {
  if (e instanceof StateLockedError) console.error(e.message);
  else console.error(e);
  process.exit(1);
});
