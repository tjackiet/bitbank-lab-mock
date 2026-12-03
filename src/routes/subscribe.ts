import type { FastifyPluginAsync } from "fastify";
import { ok } from "./envelope.ts";

/** ダミー。どこでも検証しない（配信は PubNub ではなく /_stream/private）。 */
export const DUMMY_PUBNUB_CHANNEL = "bitbank-lab-mock";

/** ダミー。期限も検証も無い。 */
export const DUMMY_PUBNUB_TOKEN = "bitbank-lab-mock-dummy-token";

/** 互換ルートで唯一 tick() を呼ばない。呼ぶと再接続の途中で流れた約定のイベントを取りこぼさせる。 */
export const subscribeRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get("/v1/user/subscribe", async () =>
    ok({ pubnub_channel: DUMMY_PUBNUB_CHANNEL, pubnub_token: DUMMY_PUBNUB_TOKEN }),
  );
};
