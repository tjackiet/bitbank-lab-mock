import type { Candle } from "./candles.ts";

export type Result<T, E = string> = { success: true; data: T } | { success: false; error: E };

export interface Logger {
  warn(msg: string): void;
  info(msg: string): void;
}

export const noopLogger: Logger = {
  warn: () => {},
  info: () => {},
};

export type FetchCandles = (
  pair: string,
  fromMs: number,
  toMs: number,
) => Promise<Result<Candle[]>>;
