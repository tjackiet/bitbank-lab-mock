import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { PassThrough, type Readable } from "node:stream";
import { errorCodes, type FastifyInstance } from "fastify";
import { ErrorCode, type ErrorCodeValue, err } from "../routes/envelope.ts";
import type { ApiCredentials } from "./config.ts";

const TARGET_PREFIX = "/v1/user/";

export const DEFAULT_TIME_WINDOW_MS = 5000;

export const MAX_TIME_WINDOW_MS = 60_000;

export const MAX_REQUEST_TIME_AHEAD_MS = 1000;

/** ログにはこの固定の語だけを出す。ヘッダの値や署名、時刻のずれの量は出さない。 */
export type AuthFailureReason =
  | "missing ACCESS-KEY"
  | "unknown ACCESS-KEY"
  | "missing ACCESS-REQUEST-TIME"
  | "invalid ACCESS-REQUEST-TIME"
  | "ACCESS-REQUEST-TIME outside the time window"
  | "invalid ACCESS-TIME-WINDOW"
  | "missing ACCESS-NONCE"
  | "invalid ACCESS-NONCE"
  | "ACCESS-NONCE not increasing"
  | "missing ACCESS-SIGNATURE"
  | "signature mismatch";

export type AuthResult =
  | { ok: true }
  | { ok: false; code: ErrorCodeValue; reason: AuthFailureReason };

export type AuthRequest = {
  rawUrl: string;
  body: Buffer | undefined;
  headers: IncomingHttpHeaders;
};

const INTEGER = /^[0-9]+$/;

/** 大文字の 16 進は意図して受け付けない。 */
const SIGNATURE = /^[0-9a-f]{64}$/;

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name];
  return typeof v === "string" && v !== "" ? v : undefined;
}

const fail = (code: ErrorCodeValue, reason: AuthFailureReason): AuthResult => ({
  ok: false,
  code,
  reason,
});

/** 長さの違いを漏らさずに比べるため、両方を同じ長さのハッシュにしてから比べる。 */
function sameSecretText(a: string, b: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export class AuthVerifier {
  /** reset でも捨てない。nonce はクライアント側の数列で、シナリオを初期化しても戻らないため。 */
  private lastNonce: bigint | null = null;
  /** 仮想時計ではなく実時刻で判定する。クライアントは自分の実時刻で署名するため。 */
  private readonly now: () => number;

  constructor(
    private readonly credentials: ApiCredentials,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
  }

  verify(req: AuthRequest): AuthResult {
    const { headers } = req;
    const key = header(headers, "access-key");
    if (key === undefined) return fail(ErrorCode.INVALID_PARAMETER, "missing ACCESS-KEY");
    if (!sameSecretText(key, this.credentials.key)) {
      return fail(ErrorCode.INVALID_ACCESS_KEY, "unknown ACCESS-KEY");
    }

    const requestTime = header(headers, "access-request-time");
    const timeWindow = header(headers, "access-time-window");
    let prefix: string;
    let nonce: bigint | null = null;
    if (requestTime !== undefined || timeWindow !== undefined) {
      if (requestTime === undefined) {
        return fail(ErrorCode.ACCESS_REQUEST_TIME_NOT_FOUND, "missing ACCESS-REQUEST-TIME");
      }
      if (!INTEGER.test(requestTime)) {
        return fail(ErrorCode.INVALID_ACCESS_REQUEST_TIME, "invalid ACCESS-REQUEST-TIME");
      }
      if (timeWindow !== undefined && !INTEGER.test(timeWindow)) {
        return fail(ErrorCode.INVALID_AUTH, "invalid ACCESS-TIME-WINDOW");
      }
      const windowMs = timeWindow === undefined ? DEFAULT_TIME_WINDOW_MS : Number(timeWindow);
      if (windowMs > MAX_TIME_WINDOW_MS) {
        return fail(ErrorCode.INVALID_AUTH, "invalid ACCESS-TIME-WINDOW");
      }
      // 公式の判定式をそのまま写す（未来側は 1000 ミリ秒未満、過去側は窓の幅以下）。
      const serverTime = this.now();
      const t = Number(requestTime);
      if (!(t < serverTime + MAX_REQUEST_TIME_AHEAD_MS && serverTime - t <= windowMs)) {
        return fail(
          ErrorCode.INVALID_ACCESS_REQUEST_TIME,
          "ACCESS-REQUEST-TIME outside the time window",
        );
      }
      prefix = requestTime + (timeWindow ?? String(DEFAULT_TIME_WINDOW_MS));
    } else {
      const raw = header(headers, "access-nonce");
      if (raw === undefined) return fail(ErrorCode.ACCESS_NONCE_NOT_FOUND, "missing ACCESS-NONCE");
      if (!INTEGER.test(raw)) return fail(ErrorCode.INVALID_AUTH, "invalid ACCESS-NONCE");
      nonce = BigInt(raw);
      prefix = raw;
    }

    const signature = header(headers, "access-signature");
    if (signature === undefined) {
      return fail(ErrorCode.INVALID_ACCESS_SIGNATURE, "missing ACCESS-SIGNATURE");
    }
    const hmac = createHmac("sha256", this.credentials.secret).update(prefix);
    // 生のバイト列に署名する。解析した値から組み直すと、中継が書き換えた要求も通してしまう。
    if (req.body === undefined) hmac.update(req.rawUrl);
    else hmac.update(req.body);
    const expected = hmac.digest();
    if (!SIGNATURE.test(signature) || !timingSafeEqual(Buffer.from(signature, "hex"), expected)) {
      return fail(ErrorCode.INVALID_ACCESS_SIGNATURE, "signature mismatch");
    }

    // 署名を確かめた後で記録する。署名の無い要求で nonce を進めさせない。
    if (nonce !== null) {
      if (this.lastNonce !== null && nonce <= this.lastNonce) {
        return fail(ErrorCode.INVALID_AUTH, "ACCESS-NONCE not increasing");
      }
      this.lastNonce = nonce;
    }
    return { ok: true };
  }
}

/** Fastify より先に本文を読むので、上限の検査も Fastify と同じ 413 のエラーでここで行う。 */
export function readRawBody(payload: Readable, limit: number, declared: number): Promise<Buffer> {
  if (declared > limit) return Promise.reject(new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => {
      payload.off("data", onData);
      payload.off("end", onEnd);
      payload.off("error", onError);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        cleanup();
        reject(new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (e: Error) => {
      cleanup();
      reject(e);
    };
    payload.on("data", onData);
    payload.on("end", onEnd);
    payload.on("error", onError);
  });
}

function replay(body: Buffer): Readable {
  const stream = new PassThrough();
  stream.end(body);
  return stream;
}

/** onRequest では本文がまだ読めず、preValidation 以降では生のバイト列が残らないので preParsing に置く。 */
export function registerAuth(fastify: FastifyInstance, verifier: AuthVerifier): void {
  fastify.addHook("preParsing", async (request, reply, payload) => {
    const url = request.routeOptions.url;
    if (url === undefined || !url.startsWith(TARGET_PREFIX)) return payload;
    const body =
      request.method === "POST"
        ? await readRawBody(
            payload,
            request.routeOptions.bodyLimit,
            Number(request.headers["content-length"]),
          )
        : undefined;
    const rawUrl = request.raw.url ?? "";
    const result = verifier.verify({ rawUrl, body, headers: request.headers });
    if (result.ok) return body === undefined ? payload : replay(body);
    request.log.warn(
      { method: request.method, path: rawUrl.split("?")[0] },
      `auth rejected: ${result.reason}`,
    );
    // 本文は文字列で渡す。オブジェクトだと、劣化中は preSerialization が 70001 に差し替える。
    return reply
      .code(200)
      .type("application/json; charset=utf-8")
      .send(JSON.stringify(err(result.code)));
  });
}
