/**
 * fast-check の実行回数と seed。プロパティテストはここを通して `fc.assert` に渡す。
 *
 * - 回数は各テストが決めた既定値。`FC_NUM_RUNS` で上書きできる（手元で多く回して探すとき）
 * - 失敗すると fast-check が `seed` と `path` を出す。それを `FC_SEED` / `FC_PATH` に渡すと、
 *   同じ入力から始めて同じ縮約に辿り着く
 *
 * 既定では seed を固定しない。CI の回ごとに別の入力を試し、見つかったら seed で再現する。
 */
export function fcParams(numRuns: number): { numRuns: number; seed?: number; path?: string } {
  const seed = process.env.FC_SEED;
  return {
    numRuns: Number(process.env.FC_NUM_RUNS ?? numRuns),
    ...(seed === undefined ? {} : { seed: Number(seed), path: process.env.FC_PATH }),
  };
}
