import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { hasForeignOrigin, isLoopbackHost, isLoopbackOrigin } from "../../src/server/origin.ts";

describe("isLoopbackOrigin", () => {
  it.each([
    "http://localhost",
    "http://localhost:3000",
    "https://localhost:8443",
    "http://127.0.0.1:14000",
    "http://[::1]:5173",
    "HTTP://LOCALHOST:3000",
  ])("%s は手元のページ", (origin) => {
    expect(isLoopbackOrigin(origin)).toBe(true);
  });

  it.each([
    "http://attacker.invalid",
    "https://example.com",
    // ループバックの名前を含むだけの、別のホスト。
    "http://localhost.attacker.invalid",
    "http://127.0.0.1.attacker.invalid",
    "http://attacker.invalid/?localhost",
    "http://localhost@attacker.invalid",
    // 127.0.0.1 以外の 127/8 と、ループバックに解決されるだけの名前は通さない。
    "http://127.0.0.2",
    "http://0.0.0.0",
    "http://192.168.0.10:3000",
    // sandbox の iframe や file:// のページ。
    "null",
    "",
    "localhost:3000",
    "file://localhost/tmp/a.html",
    // 同名のヘッダが複数行あると、Node はこう繋ぐ。
    "http://localhost:3000, http://attacker.invalid",
  ])("%s は外部のページ", (origin) => {
    expect(isLoopbackOrigin(origin)).toBe(false);
  });
});

describe("isLoopbackHost", () => {
  it.each(["localhost", "localhost:14000", "127.0.0.1:14000", "[::1]:14000", "LOCALHOST:80"])(
    "%s はループバック",
    (host) => {
      expect(isLoopbackHost(host)).toBe(true);
    },
  );

  it.each([
    undefined,
    "",
    "attacker.invalid",
    "attacker.invalid:14000",
    "localhost.attacker.invalid:14000",
    "127.0.0.1.attacker.invalid",
    "192.168.0.10:14000",
    "localhost@attacker.invalid",
    "a b",
  ])("%s はループバックでない", (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });
});

describe("hasForeignOrigin", () => {
  const request = (origin?: string) =>
    ({ headers: origin === undefined ? {} : { origin } }) as FastifyRequest;

  it("Origin が無いリクエスト（ブラウザ以外のクライアント）は外部のページではない", () => {
    expect(hasForeignOrigin(request())).toBe(false);
  });

  it("手元のページは外部のページではない", () => {
    expect(hasForeignOrigin(request("http://localhost:3000"))).toBe(false);
  });

  it("外部のページと、読めない Origin は外部のページとして扱う", () => {
    expect(hasForeignOrigin(request("http://attacker.invalid"))).toBe(true);
    expect(hasForeignOrigin(request("null"))).toBe(true);
    expect(hasForeignOrigin(request(""))).toBe(true);
  });
});
