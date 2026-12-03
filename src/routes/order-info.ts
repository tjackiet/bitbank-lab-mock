import type { FastifyPluginAsync } from "fastify";
import { isKnownPair } from "../engine/pairs.ts";
import { GetOrderQuerySchema, OrdersInfoRequestSchema } from "../schemas/requests.ts";
import { ErrorCode, err, ok } from "./envelope.ts";
import { formatOrder } from "./format.ts";
import { asRecord, isMissing, isOrderIdArray, isOrderIdValue } from "./params.ts";

export const orderInfoRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get("/v1/user/spot/order", async (request) => {
    const query = asRecord(request.query) ?? {};
    if (isMissing(query.order_id)) {
      return err(ErrorCode.MISSING_ORDER_ID);
    }
    if (isMissing(query.pair)) {
      return err(ErrorCode.MISSING_ASSET);
    }
    // スキーマより前に置く。同名 2 本の配列もスキーマの 20003 ではなく 40013 にするため。
    if (!isOrderIdValue(query.order_id)) {
      return err(ErrorCode.INVALID_ORDER_ID);
    }
    const parsed = GetOrderQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      // ここへ来るのは配列になった pair だけなので、欠落ではなく 40017 を返す。
      const bad = new Set(parsed.error.issues.map((i) => i.path[0]));
      return err(bad.has("pair") ? ErrorCode.INVALID_ASSET : ErrorCode.INVALID_PARAMETER);
    }
    // 既存のエラーの優先順を動かさないよう、スキーマ検証の後に置く。
    if (!isKnownPair(parsed.data.pair)) return err(ErrorCode.INVALID_ASSET);
    await fastify.store.tick();
    const wantId = String(parsed.data.order_id);
    const found = fastify.store
      .state()
      .orders.find((o) => o.id === wantId && o.pair === parsed.data.pair);
    if (!found) return err(ErrorCode.ORDER_NOT_FOUND);
    return ok(formatOrder(found));
  });

  fastify.post("/v1/user/spot/orders_info", async (request) => {
    const body = asRecord(request.body);
    // どのフィールドの問題かを特定できないので 20003 を返す。
    if (!body) {
      return err(ErrorCode.INVALID_PARAMETER);
    }
    if (isMissing(body.order_ids)) {
      return err(ErrorCode.MISSING_ORDER_IDS);
    }
    if (isMissing(body.pair)) {
      return err(ErrorCode.MISSING_ASSET);
    }
    // 空配列も 40014 を返す。
    if (!isOrderIdArray(body.order_ids)) {
      return err(ErrorCode.INVALID_ORDER_ID_ARRAY);
    }
    // 文字列でない pair も 40017。スキーマに任せると 20003 になるのでここで見る。
    if (typeof body.pair !== "string" || !isKnownPair(body.pair)) {
      return err(ErrorCode.INVALID_ASSET);
    }
    const parsed = OrdersInfoRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      // 上の検査がスキーマより厳しいので到達しない。スキーマだけが変わったときの保険として残す。
      return err(ErrorCode.INVALID_PARAMETER);
    }
    await fastify.store.tick();
    const byId = new Map(fastify.store.state().orders.map((o) => [o.id, o]));
    const orders = [];
    for (const rawId of parsed.data.order_ids) {
      const order = byId.get(String(rawId));
      if (order && order.pair === parsed.data.pair) orders.push(formatOrder(order));
    }
    return ok({ orders });
  });
};
