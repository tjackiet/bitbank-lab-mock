import { fetch as undiciFetch } from "undici";
import { z } from "zod";
import { type Decimal, tryUnits } from "./decimal.ts";
import { decimalFromInput, parseDecimalNumber } from "./precision.ts";
import type { FetchCandles, Result } from "./types.ts";

export type FetchImpl = (url: string) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/**
 * 価格は 10 進で持つ。倍精度に直すと、上限の近くで指値との大小が変わる（999999999999999.01 が 999999999999999 になる）。
 * vol は約定の判定に使わないので、数値のまま持つ。
 */
export type Candle = {
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  vol: number;
  timestamp: number;
};

/** Date が表せるエポックミリ秒の上限（下限はこの符号反転）。 */
const MAX_EPOCH_MS = 8_640_000_000_000_000;

/** 下流で足すのは applyFill の 1 分だけだが、受け付ける timestamp の範囲を変えないため 9 時間のまま残す。 */
const TIMESTAMP_HEADROOM_MS = 9 * 60 * 60 * 1000;

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** SessionStore.tick() の窓（24 時間と 1 分）が掛かる UTC の日数の最大。 */
const MAX_FETCH_DAYS = 3;

/** 上側だけ余裕を取るのは、下流で timestamp に足してから Date に渡すため。 */
export function isValidCandleTimestamp(timestamp: number): boolean {
  if (!Number.isFinite(timestamp)) return false;
  return timestamp >= -MAX_EPOCH_MS && timestamp <= MAX_EPOCH_MS - TIMESTAMP_HEADROOM_MS;
}

export function isValidCandle(c: Candle): boolean {
  if (!Number.isFinite(c.vol) || !isValidCandleTimestamp(c.timestamp)) return false;
  const [open, high, low, close] = [c.open, c.high, c.low, c.close].map(tryUnits);
  if (open === null || high === null || low === null || close === null) return false;
  if (!(open > 0n && high > 0n && low > 0n && close > 0n)) return false;
  return low <= open && open <= high && low <= close && close <= high;
}

/** 公式は string だが number も受ける。文字列は 10 進表記だけを読む。価格は 10 進のまま、vol は数値にする。 */
const ohlcvPrice = z.preprocess((v) => decimalFromInput(v) ?? Number.NaN, z.string());
const ohlcvVol = z.preprocess(parseDecimalNumber, z.number().finite());

const CandlestickSchema = z.object({
  candlestick: z.array(
    z.object({
      type: z.string(),
      ohlcv: z.array(
        z.tuple([ohlcvPrice, ohlcvPrice, ohlcvPrice, ohlcvPrice, ohlcvVol, z.number()]),
      ),
      // 値は使わないが、公式の必須フィールドの欠落を検出するために宣言する。
      timestamp: z.number(),
    }),
  ),
});

type CandlestickEntry = z.infer<typeof CandlestickSchema>["candlestick"][number];

/** runTick（match.ts）が 1 分足を前提に約定を判定するので、1 分足だけを取る。 */
const CANDLE_TYPE = "1min";

const DEFAULT_BASE_URL = "https://public.bitbank.cc";

/** 公開 API の日付は UTC で切られている。JST で切ると UTC でまだ来ていない日付を要求する。 */
function ymdUtc(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

export type CandlesOptions = {
  baseUrl?: string;
  fetchImpl?: FetchImpl;
};

export function defaultFetchCandles(opts: CandlesOptions = {}): FetchCandles {
  // 空文字は未設定として扱う（ほかの環境変数の読み取りと揃える）。
  const baseUrl = opts.baseUrl ?? (process.env.BITBANK_PUBLIC_BASE_URL || DEFAULT_BASE_URL);
  const fetchImpl: FetchImpl = opts.fetchImpl ?? (undiciFetch as unknown as FetchImpl);
  return async (pair, fromMs, toMs) => {
    // 呼び出し側は有限の範囲しか渡さないが、状態ファイル由来の時刻から作る範囲なのでここでも見る。
    if (!isValidCandleTimestamp(fromMs) || !isValidCandleTimestamp(toMs) || fromMs > toMs) {
      return { success: false, error: "candles invalid range" };
    }
    const dates: string[] = [];
    const firstDay = Math.floor(fromMs / ONE_DAY_MS);
    const lastDay = Math.floor(toMs / ONE_DAY_MS);
    if (lastDay - firstDay + 1 > MAX_FETCH_DAYS) {
      return { success: false, error: "candles range too wide" };
    }
    for (let day = firstDay; day <= lastDay; day++) {
      dates.push(ymdUtc(day * ONE_DAY_MS));
    }
    const all: Candle[] = [];
    for (const d of dates) {
      const r = await fetchOneDay(fetchImpl, baseUrl, pair, d);
      if (!r.success) return r;
      for (const c of r.data) {
        if (c.timestamp >= fromMs && c.timestamp <= toMs) all.push(c);
      }
    }
    return { success: true, data: all };
  };
}

async function fetchOneDay(
  fetchImpl: FetchImpl,
  baseUrl: string,
  pair: string,
  dateStr: string,
): Promise<Result<Candle[]>> {
  // pair は入口でも文字種を見ているが、engine を直接呼ぶ経路に備えて 1 セグメントとしてエンコードする。
  const url = `${baseUrl}/${encodeURIComponent(pair)}/candlestick/${CANDLE_TYPE}/${dateStr}`;
  try {
    const res = await fetchImpl(url);
    if (!res.ok) return { success: false, error: `candles HTTP ${res.status} for ${url}` };
    const json = (await res.json()) as { success?: number; data?: unknown };
    if (json.success !== 1) return { success: false, error: `candles non-success for ${url}` };
    const parsed = CandlestickSchema.safeParse(json.data);
    if (!parsed.success) return { success: false, error: `candles parse: ${parsed.error.message}` };
    const picked = pickCandlestick(parsed.data.candlestick, url);
    if (!picked.success) return picked;
    const ohlcv = picked.data;
    return {
      success: true,
      data: ohlcv.map(([open, high, low, close, vol, timestamp]) => ({
        open,
        high,
        low,
        close,
        vol,
        timestamp,
      })),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { success: false, error: `candles fetch failed: ${msg}` };
  }
}

/** 取得先を差し替えられるので type を確かめる。空の candlestick は不一致にせず、空の足として返す。 */
function pickCandlestick(
  candlestick: CandlestickEntry[],
  url: string,
): Result<CandlestickEntry["ohlcv"]> {
  if (candlestick.length === 0) return { success: true, data: [] };
  const [matched, ...duplicates] = candlestick.filter((c) => c.type === CANDLE_TYPE);
  if (!matched) {
    const types = JSON.stringify(candlestick.map((c) => c.type));
    return {
      success: false,
      error: `candles type mismatch for ${url}: want ${CANDLE_TYPE}, got ${types}`,
    };
  }
  if (duplicates.length > 0) {
    return {
      success: false,
      error: `candles ambiguous: ${duplicates.length + 1} ${CANDLE_TYPE} elements for ${url}`,
    };
  }
  return { success: true, data: matched.ohlcv };
}
