import type { FastifyPluginAsync } from "fastify";
import { isActive, type OrderRecord } from "../engine/state.ts";
import { cancelOrder } from "../engine/transitions.ts";
import { CancelOrderRequestSchema, CancelOrdersRequestSchema } from "../schemas/requests.ts";
import { ErrorCode, type ErrorCodeValue, err, ok } from "./envelope.ts";
import { formatOrder } from "./format.ts";
import { asRecord, isMissing, isOrderIdArray, isOrderIdValue } from "./params.ts";

/** 上限は公式のパラメータ表にある cancel_orders だけ。orders_info に同じ検査を足さない。 */
export const MAX_CANCEL_ORDER_IDS = 30;

/** pair の失敗は欠落か不正値かをここでは決められないので、特定のコードにせず 20003 を返す。 */
function cancelSchemaErrorCode(
  paths: Array<PropertyKey | undefined>,
  idField: "order_id" | "order_ids",
  idCode: ErrorCodeValue,
): ErrorCodeValue {
  return paths.includes(idField) ? idCode : ErrorCode.INVALID_PARAMETER;
}

function terminalCancelCode(order: OrderRecord): ErrorCodeValue | null {
  if (order.status === "CANCELED_UNFILLED" || order.status === "CANCELED_PARTIALLY_FILLED") {
    return ErrorCode.ALREADY_CANCELED;
  }
  if (order.status === "FULLY_FILLED") return ErrorCode.ALREADY_EXECUTED;
  if (order.status === "REJECTED") return ErrorCode.ORDER_NOT_FOUND;
  return null;
}

export const cancelOrderRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post("/v1/user/spot/cancel_order", async (request) => {
    const body = asRecord(request.body);
    // 本文が object でなければフィールドを特定できないので 20003 を返す。
    if (!body) {
      return err(ErrorCode.INVALID_PARAMETER);
    }
    if (isMissing(body.order_id)) {
      return err(ErrorCode.MISSING_ORDER_ID);
    }
    // スキーマは型しか見ないので、照会と同じ判定で読めない id をここで 40013 にする。
    if (!isOrderIdValue(body.order_id)) {
      return err(ErrorCode.INVALID_ORDER_ID);
    }
    const parsed = CancelOrderRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return err(
        cancelSchemaErrorCode(
          parsed.error.issues.map((i) => i.path[0]),
          "order_id",
          ErrorCode.INVALID_ORDER_ID,
        ),
      );
    }
    const store = fastify.store;
    await store.tick();
    const wantId = String(parsed.data.order_id);
    const target = store.state().orders.find((o) => o.id === wantId && o.pair === parsed.data.pair);
    if (!target) return err(ErrorCode.ORDER_NOT_FOUND);
    const terminal = terminalCancelCode(target);
    if (terminal !== null) return err(terminal);
    if (!isActive(target)) return err(ErrorCode.ORDER_NOT_FOUND);
    const r = cancelOrder(store.state(), wantId, new Date(store.now()).toISOString());
    if (!r.success) return err(ErrorCode.ORDER_NOT_FOUND);
    await store.commit(r.data.state);
    return ok(formatOrder(r.data.order));
  });

  fastify.post("/v1/user/spot/cancel_orders", async (request) => {
    const body = asRecord(request.body);
    if (!body) {
      return err(ErrorCode.INVALID_PARAMETER);
    }
    if (isMissing(body.order_ids)) {
      return err(ErrorCode.MISSING_ORDER_IDS);
    }
    if (!isOrderIdArray(body.order_ids)) {
      return err(ErrorCode.INVALID_ORDER_ID_ARRAY);
    }
    const parsed = CancelOrdersRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return err(
        cancelSchemaErrorCode(
          parsed.error.issues.map((i) => i.path[0]),
          "order_ids",
          ErrorCode.INVALID_ORDER_ID_ARRAY,
        ),
      );
    }
    // 上限は tick() より前に見る。後ろに置くと、受け付けないときにも約定が進んで状態が変わる。
    if (parsed.data.order_ids.length > MAX_CANCEL_ORDER_IDS) {
      return err(ErrorCode.TOO_MANY_ORDERS);
    }
    const store = fastify.store;
    await store.tick();
    const wantIds = parsed.data.order_ids.map((i) => String(i));
    const working = store.state();
    const toCancel: string[] = [];
    for (const id of wantIds) {
      const target = working.orders.find((o) => o.id === id && o.pair === parsed.data.pair);
      // そのペアの注文に解決しない id はエラーにせず飛ばす。
      if (!target) continue;
      const terminal = terminalCancelCode(target);
      if (terminal !== null) return err(terminal);
      if (isActive(target)) toCancel.push(id);
    }
    if (toCancel.length === 0) return err(ErrorCode.ORDER_NOT_FOUND);

    const now = new Date(store.now()).toISOString();
    let next = working;
    const canceled = [];
    for (const id of toCancel) {
      const r = cancelOrder(next, id, now);
      // 同じ id が order_ids に重複すると 2 件目以降はここで失敗する。到達するので消さない。
      if (!r.success) continue;
      next = r.data.state;
      canceled.push(r.data.order);
    }
    if (canceled.length === 0) return err(ErrorCode.ORDER_NOT_FOUND);
    await store.commit(next);
    return ok({ orders: canceled.map(formatOrder) });
  });
};
