import { STATUS_CODES } from "node:http";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ErrorCode, err } from "../routes/envelope.ts";
import type { SessionStore } from "../store/session.ts";
import { routeKey } from "./degraded.ts";

export const FAULT_KINDS = [
  "rate_limit",
  "server_error",
  "no_response",
  "server_error_after_apply",
] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

export const DEFAULT_SERVER_ERROR_STATUS = 500;

const TARGET_PREFIX = "/v1/user/";

/** これ以外のキーは受け付けない。打ち間違いを既定値で黙って通さないため。 */
const SPEC_KEYS = new Set(["method", "path", "kind", "count", "status"]);

export type FaultView = {
  /** reset でも振り直さない。 */
  id: number;
  method: string;
  path: string;
  kind: FaultKind;
  status: number | null;
  count: number;
  /** 0 になっても一覧から消さない。 */
  remaining: number;
  hits: number;
};

export type FiredFault =
  | { kind: "rate_limit" }
  | { kind: "no_response" }
  | { kind: "server_error"; status: number }
  | { kind: "server_error_after_apply"; status: number };

type Registration = {
  id: number;
  key: string;
  method: string;
  path: string;
  fired: FiredFault;
  count: number;
  remaining: number;
};

export type RegisterResult =
  | { success: true; data: FaultView }
  | { success: false; error: "INVALID_FAULT" | "INVALID_FAULT_TARGET" };

function isFaultKind(x: unknown): x is FaultKind {
  return typeof x === "string" && (FAULT_KINDS as readonly string[]).includes(x);
}

function view(r: Registration): FaultView {
  const { id, method, path, fired, count, remaining } = r;
  const status = "status" in fired ? fired.status : fired.kind === "rate_limit" ? 429 : null;
  return { id, method, path, kind: fired.kind, status, count, remaining, hits: count - remaining };
}

/** 共通形式にも JSON にも包まない。 */
export function serverErrorBody(status: number): string {
  return STATUS_CODES[status] ?? "Server Error";
}

export class FaultInjector {
  private readonly targets = new Set<string>();
  private registrations: Registration[] = [];
  private nextId = 1;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly store: SessionStore) {}

  addRoute(method: string, url: string): void {
    if (url.startsWith(TARGET_PREFIX)) this.targets.add(routeKey(method, url));
  }

  targetKeys(): string[] {
    return [...this.targets].sort();
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.store.onStateChange((change) => {
      if (change.kind === "reset") this.registrations = [];
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  register(body: unknown): RegisterResult {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return { success: false, error: "INVALID_FAULT" };
    }
    const spec = body as Record<string, unknown>;
    if (Object.keys(spec).some((k) => !SPEC_KEYS.has(k))) {
      return { success: false, error: "INVALID_FAULT" };
    }
    const { method, path, kind, count = 1, status } = spec;
    if (typeof method !== "string" || typeof path !== "string" || !isFaultKind(kind)) {
      return { success: false, error: "INVALID_FAULT" };
    }
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) {
      return { success: false, error: "INVALID_FAULT" };
    }
    let fired: FiredFault;
    if (kind === "server_error" || kind === "server_error_after_apply") {
      const s = status === undefined ? DEFAULT_SERVER_ERROR_STATUS : status;
      if (typeof s !== "number" || !Number.isInteger(s) || s < 500 || s > 599) {
        return { success: false, error: "INVALID_FAULT" };
      }
      fired = { kind, status: s };
    } else {
      if (status !== undefined) return { success: false, error: "INVALID_FAULT" };
      fired = { kind };
    }
    const key = routeKey(method, path);
    if (!this.targets.has(key)) return { success: false, error: "INVALID_FAULT_TARGET" };
    const r: Registration = {
      id: this.nextId++,
      key,
      // 鍵から取り直すので、`HEAD` で登録しても一覧には `GET` で出る。
      method: key.slice(0, key.indexOf(" ")),
      path,
      fired,
      count,
      remaining: count,
    };
    this.registrations.push(r);
    return { success: true, data: view(r) };
  }

  list(): FaultView[] {
    return this.registrations.map(view);
  }

  cancel(id: number): FaultView | null {
    const removed = this.registrations.find((r) => r.id === id);
    if (!removed) return null;
    this.registrations = this.registrations.filter((r) => r !== removed);
    return view(removed);
  }

  clear(): number {
    const n = this.registrations.length;
    this.registrations = [];
    return n;
  }

  take(method: string, url: string): FiredFault | null {
    const key = routeKey(method, url);
    const r = this.registrations.find((x) => x.remaining > 0 && x.key === key);
    if (!r) return null;
    r.remaining -= 1;
    return r.fired;
  }
}

export function registerFaultInjection(fastify: FastifyInstance, injector: FaultInjector): void {
  const pending = new WeakMap<
    FastifyRequest,
    Extract<FiredFault, { kind: "no_response" | "server_error_after_apply" }>
  >();

  fastify.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) injector.addRoute(method, route.url);
  });

  // 認証より後、劣化の判定とハンドラ（store.tick()）より前に当てるため preParsing に置く。
  fastify.addHook("preParsing", async (request, reply) => {
    const url = request.routeOptions.url;
    if (url === undefined) return;
    const fault = injector.take(request.method, url);
    if (fault === null) return;
    // 応答不明はアクセスログに完了の行が出ないので、当たったことをここで残す（種類は固定の語）。
    request.log.info(`fault injected: ${fault.kind}`);
    // 本文は文字列で渡す。オブジェクトだと、劣化中は preSerialization が 70001 に差し替える。
    if (fault.kind === "rate_limit") {
      return reply
        .code(429)
        .type("application/json; charset=utf-8")
        .send(JSON.stringify(err(ErrorCode.TOO_MANY_REQUESTS)));
    }
    if (fault.kind === "server_error") {
      return reply
        .code(fault.status)
        .type("text/plain; charset=utf-8")
        .send(serverErrorBody(fault.status));
    }
    pending.set(request, fault);
  });

  fastify.addHook("onSend", async (request, reply, payload) => {
    const fault = pending.get(request);
    if (fault === undefined) return payload;
    pending.delete(request);
    if (fault.kind === "no_response") {
      // 1 バイトも書かずに切る。この後に Fastify が書く応答は、閉じたソケットへの書き込みとして捨てられる。
      reply.raw.destroy();
      return payload;
    }
    reply.code(fault.status).type("text/plain; charset=utf-8");
    return serverErrorBody(fault.status);
  });
}
