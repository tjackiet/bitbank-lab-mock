import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { type Candle, isValidCandle, isValidCandleTimestamp } from "../engine/candles.ts";
import { runTick } from "../engine/match.ts";
import { fitsDigits, precisionOf } from "../engine/precision.ts";
import { freshState, isActive, latestRecordMs, pairAssets, remainingOf } from "../engine/state.ts";
import { fillOrder, MAX_QUANTITY, rejectOrder } from "../engine/transitions.ts";
import type { FaultInjector } from "../server/faults.ts";
import { hasForeignOrigin, isLoopbackHost } from "../server/origin.ts";
import { formatOrder, formatTrade } from "./format.ts";
import { asRecord } from "./params.ts";

export type ControlRouteOptions = {
  token?: string;
  faults: FaultInjector;
};

function faultId(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^[1-9][0-9]*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

function isLoopback(ip: string | undefined): boolean {
  if (!ip) return false;
  const normalized = ip.replace(/^::ffff:/i, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

/** request.ip は trustProxy を有効にすると X-Forwarded-For を返すので、TCP の対向アドレスを読む。 */
function clientIp(request: FastifyRequest): string | undefined {
  return request.socket.remoteAddress;
}

/** Node は同名ヘッダを ", " で繋ぐので、行数は生ヘッダで数えて 1 本のときだけ値を返す。 */
export function controlTokenHeader(request: FastifyRequest): string | null {
  const raw = request.raw.rawHeaders;
  let found: string | null = null;
  let count = 0;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i].toLowerCase() !== "x-control-token") continue;
    count += 1;
    found = raw[i + 1];
  }
  return count === 1 ? found : null;
}

function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** pairAssets（src/engine/state.ts）のペアのセグメントと同じ形にそろえている。 */
const ASSET_KEY_RE = /^[a-z0-9]+$/;

/** 24 時間は runTick の MAX_LOOKBACK_MS とそろえている。 */
const MAX_CLOCK_AHEAD_MS = 24 * 60 * 60 * 1000;

/** applyFill が約定時刻に足す 1 分（ONE_MIN_MS）とそろえている。 */
const CANDLE_MS = 60_000;

const ISO_DATETIME_WITH_OFFSET_RE =
  /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function isCalendarDate(year: number, month: number, day: number): boolean {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

/** Date.parse はタイムゾーンの無い日時をサーバのローカル時刻で読むので、Z か ±hh:mm が無ければ NaN にする。 */
function parseIsoWithOffset(s: string): number {
  const m = ISO_DATETIME_WITH_OFFSET_RE.exec(s);
  if (!m) return Number.NaN;
  // Date.parse は 2 月 30 日のような存在しない日付を翌月へ繰り越すので、日付は先に確かめる。
  if (!isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return Number.NaN;
  return Date.parse(s);
}

type TickBounds = {
  defaultTimestamp: number;
  minTimestamp: number | null;
  maxTimestamp: number;
  clockAfter: (timestamp: number) => number;
};

/** 同じ実時刻の 2 本が別の窓に落ちるよう最低 60 秒進め、それで上限を越えるならクランプせず null を返す。 */
function realTickBounds(lastMs: number, realNowMs: number): TickBounds | null {
  const maxMs = realNowMs + MAX_CLOCK_AHEAD_MS;
  const nowMs = Number.isNaN(lastMs) ? realNowMs : Math.max(realNowMs, lastMs + CANDLE_MS);
  if (nowMs > maxMs) return null;
  return {
    defaultTimestamp: nowMs,
    minTimestamp: null,
    maxTimestamp: maxMs,
    clockAfter: (timestamp) => Math.max(nowMs, timestamp),
  };
}

/** 約定時刻（timestamp + 1 分）が時計より先にも、既存の記録より前にもならない範囲にする。 */
function virtualTickBounds(virtualNowMs: number): TickBounds {
  return {
    defaultTimestamp: virtualNowMs,
    minTimestamp: virtualNowMs,
    maxTimestamp: virtualNowMs + MAX_CLOCK_AHEAD_MS - CANDLE_MS,
    clockAfter: (timestamp) => timestamp + CANDLE_MS,
  };
}

function syntheticCandle(price: number, timestamp: number): Candle {
  return { open: price, high: price, low: price, close: price, vol: 0, timestamp };
}

/** 範囲は溜めた数を知る hub が見る。文字列の番号は打ち間違いを通さないよう数へ強制しない。 */
function releaseOrder(body: unknown): number[] | undefined | null {
  if (body === undefined) return undefined;
  const record = asRecord(body);
  if (!record) return null;
  const order = record.order;
  if (order === undefined) return undefined;
  if (!Array.isArray(order) || !order.every((x) => typeof x === "number")) return null;
  return order;
}

/** bitbank API に無いエンドポイントなので、共通形式ではなく普通の JSON と HTTP ステータスで返す。 */
export const controlRoutes: FastifyPluginAsync<ControlRouteOptions> = async (fastify, opts) => {
  /** 同じ PC のブラウザで開いた外部のページも接続元はループバックになるので、Host と Origin も見る。 */
  fastify.addHook("onRequest", async (request, reply) => {
    if (
      isLoopback(clientIp(request)) &&
      isLoopbackHost(request.headers.host) &&
      !hasForeignOrigin(request)
    ) {
      return;
    }
    const expected = opts.token;
    const given = controlTokenHeader(request);
    if (!expected || given === null || !tokenMatches(given, expected)) {
      // 文字列で送る。オブジェクトだと書き出しの失敗後に registerDegradedGuard() が 503 に差し替える。
      return reply
        .code(403)
        .type("application/json; charset=utf-8")
        .send(JSON.stringify({ error: "FORBIDDEN" }));
    }
  });

  fastify.get("/state", async () => ({
    ...fastify.store.state(),
    persist: fastify.store.persistHealth(),
    candles: fastify.store.candlesHealth(),
    // 実時刻モード（既定）の応答の形は変えない。clock が無いことが実時刻の印。
    ...(fastify.store.clockMode === "virtual" ? { clock: { mode: "virtual" } } : {}),
  }));

  fastify.post("/reset", async (request, reply) => {
    // 本文の省略だけを {} とみなす。asRecord(...) ?? {} にすると、形の違う本文で黙って初期化する。
    const body = request.body === undefined ? {} : asRecord(request.body);
    if (!body) return reply.code(400).send({ error: "INVALID_BALANCES" });
    const current = fastify.store.state();
    let initialJpy = current.initialJpy;
    if (body.initialJpy !== undefined) {
      if (
        typeof body.initialJpy !== "number" ||
        !Number.isFinite(body.initialJpy) ||
        body.initialJpy < 0 ||
        body.initialJpy > MAX_QUANTITY
      ) {
        return reply.code(400).send({ error: "INVALID_BALANCES" });
      }
      initialJpy = body.initialJpy;
    }
    let next = freshState(initialJpy);
    if (body.balances !== undefined) {
      if (
        body.balances === null ||
        typeof body.balances !== "object" ||
        Array.isArray(body.balances)
      ) {
        return reply.code(400).send({ error: "INVALID_BALANCES" });
      }
      const balances: Record<string, number> = {};
      for (const [asset, amount] of Object.entries(body.balances as Record<string, unknown>)) {
        if (!ASSET_KEY_RE.test(asset)) {
          return reply.code(400).send({ error: "INVALID_BALANCES" });
        }
        if (
          typeof amount !== "number" ||
          !Number.isFinite(amount) ||
          amount < 0 ||
          amount > MAX_QUANTITY
        ) {
          return reply.code(400).send({ error: "INVALID_BALANCES" });
        }
        balances[asset] = amount;
      }
      next = { ...next, balances };
    }
    // commit() ではなく reset() を通し、private stream に差分ではなく丸ごとの差し替えだと伝える。
    await fastify.store.reset(next);
    return next;
  });

  fastify.post("/tick", async (request, reply) => {
    const body = asRecord(request.body);
    // 状態ファイル由来の不正なペアを runTick に渡すと applyFill: INVALID_PAIR になるので、先に INVALID_PAIR を返す。
    if (!body || typeof body.pair !== "string" || !pairAssets(body.pair)) {
      return reply.code(400).send({ error: "INVALID_PAIR" });
    }
    const store = fastify.store;
    let bounds: TickBounds;
    if (store.clockMode === "virtual") {
      bounds = virtualTickBounds(store.now());
    } else {
      // store.now() ではなく実時刻を読む。実時刻モードの上限は実時刻から 24 時間と決めてある。
      const realNowMs = Date.now();
      const real = realTickBounds(Date.parse(store.state().lastTickAt), realNowMs);
      if (real === null) {
        return reply.code(400).send({
          error: "CLOCK_TOO_FAR_AHEAD",
          lastTickAt: store.state().lastTickAt,
          maxLastTickAt: new Date(realNowMs + MAX_CLOCK_AHEAD_MS).toISOString(),
        });
      }
      bounds = real;
    }
    let candle: Candle;
    if (body.candle !== undefined) {
      const raw = asRecord(body.candle);
      if (!raw) return reply.code(400).send({ error: "INVALID_CANDLE" });
      candle = {
        open: Number(raw.open),
        high: Number(raw.high),
        low: Number(raw.low),
        close: Number(raw.close),
        vol: Number(raw.vol ?? 0),
        // Number(null) は 0（1970 年の足）になるので、null も省略として扱う。
        timestamp: raw.timestamp == null ? bounds.defaultTimestamp : Number(raw.timestamp),
      };
    } else if (body.price !== undefined) {
      const price = Number(body.price);
      candle = syntheticCandle(price, bounds.defaultTimestamp);
    } else {
      return reply.code(400).send({ error: "INVALID_CANDLE" });
    }
    if (!isValidCandle(candle)) return reply.code(400).send({ error: "INVALID_CANDLE" });
    // クランプすると約定時刻（timestamp + 1 分）が渡した値とずれるので、範囲の外は 400 を返す。
    if (bounds.minTimestamp !== null && candle.timestamp < bounds.minTimestamp) {
      return reply
        .code(400)
        .send({ error: "CANDLE_BEFORE_CLOCK", minTimestamp: bounds.minTimestamp });
    }
    if (candle.timestamp > bounds.maxTimestamp) {
      return reply
        .code(400)
        .send({ error: "CANDLE_TOO_FAR_AHEAD", maxTimestamp: bounds.maxTimestamp });
    }

    const r = runTick(store.state(), {
      candles: [candle],
      nowMs: bounds.clockAfter(candle.timestamp),
      pair: body.pair,
      feeRate: store.feeRate,
    });
    if (!r.success) return reply.code(400).send({ error: r.error });
    await store.commit(r.data.state);
    return { filled: r.data.filled.map(formatTrade), lastTickAt: r.data.lastTickAt };
  });

  fastify.post("/clock", async (request, reply) => {
    const body = request.body === undefined ? {} : asRecord(request.body);
    if (!body) return reply.code(400).send({ error: "INVALID_CLOCK" });
    if (body.lastTickAt !== undefined && body.advanceMs !== undefined) {
      return reply.code(400).send({ error: "INVALID_CLOCK" });
    }
    const store = fastify.store;
    const virtual = store.clockMode === "virtual";
    const realNowMs = Date.now();
    const previousLastTickAt = store.state().lastTickAt;
    const lastMs = Date.parse(previousLastTickAt);
    let ms: number;
    let maxMs: number | null = null;
    if (body.advanceMs !== undefined) {
      const advanceMs = body.advanceMs;
      if (typeof advanceMs !== "number" || !Number.isSafeInteger(advanceMs) || advanceMs <= 0) {
        return reply.code(400).send({ error: "INVALID_CLOCK" });
      }
      ms = lastMs + advanceMs;
      maxMs = (virtual ? lastMs : Math.min(realNowMs, lastMs)) + MAX_CLOCK_AHEAD_MS;
    } else if (body.lastTickAt !== undefined) {
      const raw = body.lastTickAt;
      if (typeof raw === "number") ms = raw;
      else if (typeof raw === "string") ms = parseIsoWithOffset(raw);
      else return reply.code(400).send({ error: "INVALID_CLOCK" });
      maxMs = (virtual ? lastMs : realNowMs) + MAX_CLOCK_AHEAD_MS;
    } else {
      // 仮想時計で実時刻へ飛ぶと以後の記録が実時刻になるので、行き先の指定を求める。
      if (virtual) return reply.code(400).send({ error: "CLOCK_TARGET_REQUIRED" });
      ms = realNowMs;
    }
    if (maxMs !== null) {
      // NaN（読めない文字列や、状態ファイルの lastTickAt が読めないときの advanceMs）を止めるのはこの検査だけ。
      if (!isValidCandleTimestamp(ms)) return reply.code(400).send({ error: "INVALID_CLOCK" });
      if (ms > maxMs) {
        return reply.code(400).send({
          error: "CLOCK_TOO_FAR_AHEAD",
          maxLastTickAt: new Date(maxMs).toISOString(),
        });
      }
    }
    if (virtual) {
      const floorMs = latestRecordMs(store.state());
      if (floorMs !== null && ms < floorMs) {
        return reply.code(400).send({
          error: "CLOCK_BEFORE_RECORDS",
          minLastTickAt: new Date(floorMs).toISOString(),
        });
      }
    }
    const lastTickAt = new Date(Math.trunc(ms)).toISOString();
    await store.commit({
      ...store.state(),
      lastTickAt,
      // 仮想時計でも実時刻で記録する。時計を戻しても、最後に状態を変えた時刻は戻らない。
      updatedAt: new Date(realNowMs).toISOString(),
    });
    return { lastTickAt, previousLastTickAt };
  });

  fastify.post("/orders/:order_id/fill", async (request, reply) => {
    const orderId = String((request.params as { order_id: string }).order_id);
    const store = fastify.store;
    const order = store.state().orders.find((o) => o.id === orderId);
    if (!order) return reply.code(404).send({ error: "ORDER_NOT_FOUND" });
    if (!isActive(order)) {
      return reply.code(409).send({ error: "ORDER_NOT_ACTIVE", status: order.status });
    }
    const body = request.body === undefined ? {} : asRecord(request.body);
    if (!body) return reply.code(400).send({ error: "INVALID_BODY" });

    const remaining = remainingOf(order);
    const digits = precisionOf(order.pair);
    const price = body.price === undefined ? order.price : Number(body.price);
    if (price == null || !Number.isFinite(price) || price <= 0) {
      return reply.code(400).send({ error: "INVALID_PRICE" });
    }
    if (body.price !== undefined && !fitsDigits(price, digits.priceDigits)) {
      return reply.code(400).send({ error: "INVALID_PRICE" });
    }

    let amount = remaining;
    if (body.amount !== undefined) {
      const requested = Number(body.amount);
      if (!Number.isFinite(requested) || requested <= 0) {
        return reply.code(400).send({ error: "INVALID_AMOUNT", remaining });
      }
      if (!fitsDigits(requested, digits.amountDigits)) {
        return reply.code(400).send({ error: "INVALID_AMOUNT", remaining });
      }
      // 部分約定を重ねた倍精度の残量は格子からずれるので、半単位より近ければ残量ちょうどとみなす。
      const halfUnit = 0.5 * 10 ** -digits.amountDigits;
      if (Math.abs(requested - remaining) < halfUnit) {
        amount = remaining;
      } else if (requested > remaining) {
        return reply.code(400).send({ error: "INVALID_AMOUNT", remaining });
      } else {
        amount = requested;
      }
    }

    const before = store.state();
    const at = new Date(store.now()).toISOString();
    const r = fillOrder(before, orderId, price, amount, at, store.feeRate);
    if (!r.success) {
      if (r.error === "INVALID_AMOUNT") {
        return reply.code(400).send({ error: "INVALID_AMOUNT", remaining });
      }
      if (r.error === "INVALID_PRICE") return reply.code(400).send({ error: "INVALID_PRICE" });
      if (r.error === "ORDER_NOT_ACTIVE") {
        return reply.code(409).send({ error: "ORDER_NOT_ACTIVE", status: order.status });
      }
      return reply.code(400).send({ error: r.error });
    }
    await store.commit(r.data.state);
    return {
      order: formatOrder(r.data.order),
      trade: r.data.trade ? formatTrade(r.data.trade) : null,
    };
  });

  /** 受け付ける状態の集合は rejectOrder() が持つ。ここで同じ集合を持ち直さない。 */
  fastify.post("/orders/:order_id/reject", async (request, reply) => {
    const orderId = String((request.params as { order_id: string }).order_id);
    const store = fastify.store;
    const before = store.state();
    const order = before.orders.find((o) => o.id === orderId);
    if (!order) return reply.code(404).send({ error: "ORDER_NOT_FOUND" });

    const r = rejectOrder(before, orderId, new Date(store.now()).toISOString());
    if (!r.success) {
      return reply.code(409).send({ error: "ORDER_NOT_ACTIVE", status: order.status });
    }
    await store.commit(r.data.state);
    return { order: formatOrder(r.data.order) };
  });

  fastify.post("/stream/hold", async () => fastify.privateStream.hold());

  fastify.get("/stream/held", async () => ({
    ...fastify.privateStream.holdStatus(),
    accepting: fastify.privateStream.isAccepting(),
    messages: fastify.privateStream.heldMessages(),
  }));

  fastify.post("/stream/release", async (request, reply) => {
    const hub = fastify.privateStream;
    const order = releaseOrder(request.body);
    const invalid = () => {
      const { held, limit } = hub.holdStatus();
      return reply.code(400).send({ error: "INVALID_RELEASE_ORDER", held, limit });
    };
    if (order === null) return invalid();
    const r = hub.release(order);
    if (r.success) return r.data;
    if (r.error === "NOT_HOLDING") return reply.code(409).send({ error: "NOT_HOLDING" });
    if (r.error === "OVERFLOWED") {
      const { limit, dropped } = hub.holdStatus();
      return reply.code(409).send({ error: "STREAM_HOLD_OVERFLOWED", limit, dropped });
    }
    if (r.error === "NO_CLIENTS") {
      return reply.code(409).send({ error: "NO_STREAM_CLIENTS", held: hub.holdStatus().held });
    }
    return invalid();
  });

  fastify.post("/stream/disconnect", async () => ({
    closed: fastify.privateStream.disconnectAll(),
  }));

  fastify.post("/stream/refuse", async () => {
    fastify.privateStream.refuse();
    return { accepting: fastify.privateStream.isAccepting() };
  });

  fastify.post("/stream/accept", async () => {
    fastify.privateStream.accept();
    return { accepting: fastify.privateStream.isAccepting() };
  });

  fastify.post("/faults", async (request, reply) => {
    const r = opts.faults.register(request.body);
    if (r.success) return { fault: r.data };
    if (r.error === "INVALID_FAULT_TARGET") {
      return reply
        .code(400)
        .send({ error: "INVALID_FAULT_TARGET", targets: opts.faults.targetKeys() });
    }
    return reply.code(400).send({ error: "INVALID_FAULT" });
  });

  fastify.get("/faults", async () => ({ faults: opts.faults.list() }));

  fastify.delete("/faults/:id", async (request, reply) => {
    const id = faultId((request.params as { id?: unknown }).id);
    const removed = id === null ? null : opts.faults.cancel(id);
    if (removed === null) return reply.code(404).send({ error: "FAULT_NOT_FOUND" });
    return { fault: removed };
  });

  fastify.delete("/faults", async () => ({ removed: opts.faults.clear() }));
};
