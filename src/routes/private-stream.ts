import type { FastifyPluginAsync } from "fastify";
import { hasForeignOrigin } from "../server/origin.ts";
import type { PrivateStreamHub } from "../stream/hub.ts";

export const PRIVATE_STREAM_PATH = "/_stream/private";

export const STREAM_REFUSED_BODY = { error: "STREAM_REFUSED" } as const;

export const STREAM_FORBIDDEN_BODY = { error: "FORBIDDEN" } as const;

export type PrivateStreamRouteOptions = {
  hub: PrivateStreamHub;
};

export const privateStreamRoutes: FastifyPluginAsync<PrivateStreamRouteOptions> = async (
  fastify,
  opts,
) => {
  fastify.route({
    method: "GET",
    url: PRIVATE_STREAM_PATH,
    // 判定から addClient() までに I/O を挟まないよう、ハンドラの直前のフックで受け付けを決める。
    preHandler: async (request, reply) => {
      // ブラウザは WebSocket に同一オリジンの制限を掛けないため、Origin を最初に見る。
      if (hasForeignOrigin(request)) return reply.code(403).send(STREAM_FORBIDDEN_BODY);
      if (opts.hub.isAccepting()) return;
      return reply.code(503).send(STREAM_REFUSED_BODY);
    },
    // @fastify/websocket の既定は本文の無い 404 で、エンドポイントが無いと読めてしまうため 426 を返す。
    handler: async (_request, reply) =>
      reply.code(426).header("upgrade", "websocket").send({ error: "UPGRADE_REQUIRED" }),
    wsHandler: (socket) => {
      const remove = opts.hub.addClient({
        // 閉じた後の send は ws が投げずに捨てるので、接続の状態を見なくてよい。
        send: (text) => socket.send(text),
        close: (code, reason) => socket.close(code, reason),
      });
      socket.on("close", remove);
    },
  });
};
