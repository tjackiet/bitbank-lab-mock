import type { FastifyPluginAsync } from "fastify";
import { isKnownPair } from "../engine/pairs.ts";
import type { TradeRecord } from "../engine/state.ts";
import { TradeHistoryQuerySchema } from "../schemas/requests.ts";
import { ErrorCode, err, ok } from "./envelope.ts";
import { formatTrade } from "./format.ts";
import { queryParamErrorCode } from "./params.ts";

const TRADE_HISTORY_MAX = 1000;

function filterTrades(
  trades: TradeRecord[],
  q: {
    pair?: string;
    count?: number;
    order_id?: number | string;
    since?: number;
    end?: number;
    order?: "asc" | "desc";
  },
): TradeRecord[] {
  let out = trades;
  if (q.pair) out = out.filter((t) => t.pair === q.pair);
  if (q.order_id !== undefined) {
    const want = String(q.order_id);
    out = out.filter((t) => t.orderId === want);
  }
  // closure の中でも undefined の絞り込みが効くよう、外で受け直す。
  const { since, end } = q;
  if (since !== undefined) {
    out = out.filter((t) => Date.parse(t.executedAt) >= since);
  }
  if (end !== undefined) {
    out = out.filter((t) => Date.parse(t.executedAt) <= end);
  }
  if ((q.order ?? "desc") === "desc") out = [...out].reverse();
  const limit = q.count === undefined ? out.length : Math.min(q.count, TRADE_HISTORY_MAX);
  return out.slice(0, limit);
}

export const tradeHistoryRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get("/v1/user/spot/trade_history", async (request) => {
    const parsed = TradeHistoryQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      const code = queryParamErrorCode(parsed.error.issues.map((i) => i.path[0]));
      return err(code ?? ErrorCode.INVALID_PARAMETER);
    }
    if (parsed.data.pair !== undefined && !isKnownPair(parsed.data.pair)) {
      return err(ErrorCode.INVALID_ASSET);
    }
    await fastify.store.tick();
    const trades = filterTrades(fastify.store.state().trades, parsed.data);
    return ok({ trades: trades.map(formatTrade) });
  });
};
