/**
 * fast-check の実行回数と seed。プロパティテストはここを通して `fc.assert` に渡す。
 *
 * - 回数は各テストが決めた既定値。`FC_NUM_RUNS` で上書きできる（手元で多く回して探すとき）
 * - 失敗すると fast-check が `seed` と `path` を出す。それを `FC_SEED` / `FC_PATH` に渡すと、
 *   同じ入力から始めて同じ縮約に辿り着く
 *
 * 既定では seed を固定しない。CI の回ごとに別の入力を試し、見つかったら seed で再現する。
 *
 * **空文字は未設定として扱い、それ以外の不正な値は投げる。** `Number("")` は `0` で、
 * `numRuns: 0` の fast-check は入力を 1 つも作らずに通ってしまう（検査したつもりで何も見ない）。
 */
export function fcParams(numRuns: number): { numRuns: number; seed?: number; path?: string } {
  const runs = intFromEnv("FC_NUM_RUNS", (n) => n > 0);
  const seed = intFromEnv("FC_SEED", () => true);
  const path = process.env.FC_PATH;
  return {
    numRuns: runs ?? numRuns,
    ...(seed === undefined ? {} : { seed, ...(path ? { path } : {}) }),
  };
}

function intFromEnv(name: string, ok: (n: number) => boolean): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || !ok(n)) {
    throw new Error(
      `${name} は${name === "FC_NUM_RUNS" ? "正の" : ""}整数で指定する（${JSON.stringify(raw)}）`,
    );
  }
  return n;
}
