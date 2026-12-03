import type { FastifyRequest } from "fastify";

/**
 * ブラウザで開いた外部のページから届くリクエストを見分けるための判定。
 *
 * モックは手元の PC で `127.0.0.1` に待ち受けて使うことが多い。同じ PC のブラウザで開いた
 * 外部のページは、`http://127.0.0.1:14000` へリクエストを出せる。TCP の接続元はループバックに
 * なるので、接続元アドレスだけでは、手元の `curl` と区別できない。区別には、ブラウザが付ける
 * 2 つのヘッダを使う。
 *
 * - `Origin`: ブラウザは、別のオリジンへの POST と WebSocket の接続に、ページのオリジンを
 *   付ける。`curl` や各言語の HTTP クライアントは付けない
 * - `Host`: DNS リバインディング（外部のドメイン名を `127.0.0.1` に解決させる方法）では、
 *   ページから見て同じオリジンになるので `Origin` が付かないリクエストがある。このとき
 *   `Host` は外部のドメイン名のままである
 *
 * 判定の使い方は呼び出し側が決める（`src/routes/control.ts` と `src/routes/private-stream.ts`）。
 * 挙動は `docs/fidelity.md` の「control のアクセス境界」節と「private stream」節。
 */

/** ループバックを指すホスト名。URL のホスト名の形（IPv6 は角括弧つき）で比べる。 */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** URL として読み、ホスト名を返す。読めなければ `null`。`Host` の値には呼び出し側が `http://` を補う。 */
function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * `Origin` ヘッダが、ループバックのページを指しているか。
 *
 * `http://localhost:3000` のように、手元で動かしている開発中のページは通す。`null`
 * （sandbox の iframe や `file://` のページ）と、URL として読めない値は通さない。
 * 同名のヘッダが複数行あると Node が `", "` で繋ぐので、その値も読めずに落ちる。
 */
export function isLoopbackOrigin(origin: string): boolean {
  if (!/^https?:\/\//i.test(origin)) return false;
  const hostname = hostnameOf(origin);
  return hostname !== null && LOOPBACK_HOSTNAMES.has(hostname);
}

/** `Host` ヘッダが、ループバックの名前かアドレスを指しているか。ポートは見ない。 */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const hostname = hostnameOf(`http://${host}`);
  return hostname !== null && LOOPBACK_HOSTNAMES.has(hostname);
}

/**
 * 外部のページが出したリクエストか。`Origin` があり、ループバックのページでないときに真。
 * `Origin` が無いリクエスト（ブラウザ以外のクライアント）は偽。
 */
export function hasForeignOrigin(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return false;
  return !isLoopbackOrigin(origin);
}
