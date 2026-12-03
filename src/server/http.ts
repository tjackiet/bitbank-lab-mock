import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { activeOrdersRoutes } from "../routes/active-orders.ts";
import { assetsRoutes } from "../routes/assets.ts";
import { cancelOrderRoutes } from "../routes/cancel-order.ts";
import { controlRoutes } from "../routes/control.ts";
import { createOrderRoutes } from "../routes/create-order.ts";
import { ErrorCode, err } from "../routes/envelope.ts";
import type { AssetKeyStyle } from "../routes/format.ts";
import { orderInfoRoutes } from "../routes/order-info.ts";
import { privateStreamRoutes } from "../routes/private-stream.ts";
import { subscribeRoutes } from "../routes/subscribe.ts";
import { tradeHistoryRoutes } from "../routes/trade-history.ts";
import type { SessionStore } from "../store/session.ts";
import { type DeliveryPolicy, PrivateStreamHub } from "../stream/hub.ts";
import { AuthVerifier, registerAuth } from "./auth.ts";
import {
  type ApiCredentials,
  apiCredentials,
  controlToken,
  isControlEnabled,
  streamAssetKeys,
} from "./config.ts";
import { assertRouteClassified, degradedResponse, passesWhileDegraded } from "./degraded.ts";
import { FaultInjector, registerFaultInjection } from "./faults.ts";

declare module "fastify" {
  interface FastifyInstance {
    store: SessionStore;
    privateStream: PrivateStreamHub;
  }
}

export type BuildServerOptions = {
  store: SessionStore;
  logger?: boolean;
  controlEnabled?: boolean;
  controlToken?: string;
  /** null で検証しない。省略時は環境変数から読む。 */
  apiCredentials?: ApiCredentials | null;
  streamAssetKeys?: AssetKeyStyle;
  deliveryPolicy?: DeliveryPolicy;
  /** テストのためだけにあり、環境変数では変えられない。 */
  streamHoldLimit?: number;
};

/** クライアントからの入力は読まないので小さく絞る。超えると ws が接続を閉じる。 */
const STREAM_MAX_PAYLOAD = 1024;

/** ルートごとには置かない。置くと market モードの tick() が内部から persist() を呼ぶ経路が抜ける。 */
function registerDegradedGuard(fastify: FastifyInstance, store: SessionStore): void {
  fastify.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) assertRouteClassified(method, route.url);
  });

  // 未登録のパスは触らない。触ると劣化中だけ 404 が別の応答になる。
  const refusalUrl = (request: FastifyRequest): string | undefined => {
    const url = request.routeOptions.url;
    if (url === undefined) return undefined;
    return store.isDegraded() && !passesWhileDegraded(request.method, url) ? url : undefined;
  };

  fastify.addHook("preHandler", async (request, reply) => {
    const url = refusalUrl(request);
    if (url === undefined) return;
    const { statusCode, body } = degradedResponse(url);
    return reply.code(statusCode).send(body);
  });

  // この要求の中で劣化したときの差し替え。無いと、失敗の引き金になった要求だけが成功で返る。
  fastify.addHook("preSerialization", async (request, reply, payload) => {
    const url = refusalUrl(request);
    if (url === undefined) return payload;
    const { statusCode, body } = degradedResponse(url);
    reply.code(statusCode);
    return body;
  });
}

function registerNotFoundHandler(fastify: FastifyInstance): void {
  fastify.setNotFoundHandler(async (request, reply) => {
    const url = request.url.split("?")[0] ?? "";
    // /_control/ は bitbank API に無いので共通形式にせず、Fastify の既定の 404 と同じ形で返す。
    if (url.startsWith("/_control/")) {
      return reply.code(404).send({
        message: `Route ${request.method}:${request.url} not found`,
        error: "Not Found",
        statusCode: 404,
      });
    }
    // 実 API と同じく 200 と 20003。ここでは公式どおり ACCESS-KEY not found. の意味で使う。
    if (url.startsWith("/v1/user/")) {
      return reply.code(200).send(err(ErrorCode.INVALID_PARAMETER));
    }
    return reply.code(404).send(err(ErrorCode.URL_NOT_FOUND));
  });
}

function registerPrivateStream(
  fastify: FastifyInstance,
  opts: BuildServerOptions,
): PrivateStreamHub {
  const hub = new PrivateStreamHub(opts.store, {
    assetKeys: opts.streamAssetKeys ?? streamAssetKeys(),
    deliveryPolicy: opts.deliveryPolicy,
    logger: fastify.log,
    holdLimit: opts.streamHoldLimit,
  });
  hub.start();
  fastify.addHook("onClose", async () => hub.stop());
  fastify.decorate("privateStream", hub);
  return hub;
}

function registerAuthIfEnabled(fastify: FastifyInstance, opts: BuildServerOptions): void {
  const credentials = opts.apiCredentials !== undefined ? opts.apiCredentials : apiCredentials();
  if (credentials !== null) registerAuth(fastify, new AuthVerifier(credentials));
}

function registerFaults(fastify: FastifyInstance, store: SessionStore): FaultInjector {
  const injector = new FaultInjector(store);
  injector.start();
  fastify.addHook("onClose", async () => injector.stop());
  registerFaultInjection(fastify, injector);
  return injector;
}

export async function buildServer(opts: BuildServerOptions): Promise<FastifyInstance> {
  const fastify = Fastify({ logger: opts.logger ?? false });
  fastify.decorate("store", opts.store);
  registerDegradedGuard(fastify, opts.store);
  registerNotFoundHandler(fastify);
  const hub = registerPrivateStream(fastify, opts);
  // 障害注入より先に足す。同じ preParsing のフックは足した順に走る。
  registerAuthIfEnabled(fastify, opts);
  const enabled = opts.controlEnabled ?? isControlEnabled();
  // 互換ルートより前に足す（onRoute で故障を当てられる経路を集める）。
  const faults = enabled ? registerFaults(fastify, opts.store) : null;
  // WebSocket のルートより前に登録する。websocket: true を解釈する onRoute フックはこのプラグインが足す。
  await fastify.register(websocket, { options: { maxPayload: STREAM_MAX_PAYLOAD } });
  await fastify.register(assetsRoutes);
  await fastify.register(activeOrdersRoutes);
  await fastify.register(tradeHistoryRoutes);
  await fastify.register(createOrderRoutes);
  await fastify.register(orderInfoRoutes);
  await fastify.register(cancelOrderRoutes);
  await fastify.register(subscribeRoutes);
  await fastify.register(privateStreamRoutes, { hub });
  // `faults` は control が有効なときだけ作るので、これは control の有効・無効の判定でもある。
  if (faults !== null) {
    await fastify.register(controlRoutes, {
      prefix: "/_control",
      token: opts.controlToken ?? controlToken(),
      faults,
    });
  }
  return fastify;
}
