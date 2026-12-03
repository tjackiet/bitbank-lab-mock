import { ErrorCode, err } from "../routes/envelope.ts";

export type PersistFailureMode = "degrade" | "ignore";

/** orders_info は POST だが読み取り。メソッドで判定しない。 */
export const READ_ROUTES: ReadonlySet<string> = new Set([
  "GET /v1/user/spot/order",
  "POST /v1/user/spot/orders_info",
  "GET /v1/user/assets",
  "GET /v1/user/spot/active_orders",
  "GET /v1/user/spot/trade_history",
  "GET /v1/user/subscribe",
  "GET /_stream/private",
  "GET /_control/state",
]);

/** 判定には使わない。列挙漏れを起動時に見つけるためだけにある。 */
export const MUTATING_ROUTES: ReadonlySet<string> = new Set([
  "POST /v1/user/spot/order",
  "POST /v1/user/spot/cancel_order",
  "POST /v1/user/spot/cancel_orders",
  "POST /_control/reset",
  "POST /_control/tick",
  "POST /_control/clock",
  "POST /_control/orders/:order_id/fill",
  "POST /_control/orders/:order_id/reject",
]);

/** PaperState を読み書きしない /_control/ の経路だけを載せる。 */
export const NON_PERSISTING_CONTROL_ROUTES: ReadonlySet<string> = new Set([
  "POST /_control/stream/hold",
  "GET /_control/stream/held",
  "POST /_control/stream/release",
  "POST /_control/stream/disconnect",
  "POST /_control/stream/refuse",
  "POST /_control/stream/accept",
  "POST /_control/faults",
  "GET /_control/faults",
  "DELETE /_control/faults",
  "DELETE /_control/faults/:id",
]);

/** HEAD は Fastify が GET から自動で登録するので GET に寄せる。 */
export function routeKey(method: string, url: string): string {
  return `${method === "HEAD" ? "GET" : method} ${url}`;
}

export function passesWhileDegraded(method: string, url: string): boolean {
  const key = routeKey(method, url);
  return READ_ROUTES.has(key) || NON_PERSISTING_CONTROL_ROUTES.has(key);
}

/** 読み取り経路の載せ忘れで、劣化中にそのエンドポイントが使えなくなるのを起動時に防ぐ。 */
export function assertRouteClassified(method: string, url: string): void {
  const key = routeKey(method, url);
  if (READ_ROUTES.has(key) || MUTATING_ROUTES.has(key) || NON_PERSISTING_CONTROL_ROUTES.has(key)) {
    return;
  }
  throw new Error(
    `unclassified route ${key}: add it to READ_ROUTES, MUTATING_ROUTES or ` +
      "NON_PERSISTING_CONTROL_ROUTES in src/server/degraded.ts " +
      "(persist が失敗した後に断るかどうかを決める分類です)",
  );
}

export const CONTROL_DEGRADED_BODY = { error: "PERSIST_DEGRADED" } as const;

export function degradedResponse(url: string): { statusCode: number; body: unknown } {
  if (url.startsWith("/_control/")) {
    return { statusCode: 503, body: CONTROL_DEGRADED_BODY };
  }
  return { statusCode: 200, body: err(ErrorCode.INTERNAL) };
}
