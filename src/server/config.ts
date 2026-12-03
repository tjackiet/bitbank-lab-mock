import type { AssetKeyStyle } from "../routes/format.ts";
import type { PersistFailureMode } from "./degraded.ts";

export type FillMode = "market" | "manual";

export function isControlEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BITBANK_MOCK_CONTROL === "1";
}

export function fillMode(env: NodeJS.ProcessEnv = process.env): FillMode {
  if (env.BITBANK_MOCK_FILL_MODE === "market") return "market";
  if (env.BITBANK_MOCK_FILL_MODE === "manual") return "manual";
  return isControlEnabled(env) ? "manual" : "market";
}

/** 空文字と未知の値は既定に落とす（他の env 読み取りと同じ規則）。 */
export function persistFailureMode(env: NodeJS.ProcessEnv = process.env): PersistFailureMode {
  return env.BITBANK_MOCK_PERSIST_FAILURE === "ignore" ? "ignore" : "degrade";
}

export type ClockMode = "real" | "virtual";

export function clockMode(env: NodeJS.ProcessEnv = process.env): ClockMode {
  return env.BITBANK_MOCK_CLOCK === "virtual" ? "virtual" : "real";
}

export function virtualClockConflicts(env: NodeJS.ProcessEnv = process.env): string[] {
  if (clockMode(env) !== "virtual") return [];
  const conflicts: string[] = [];
  if (!isControlEnabled(env)) {
    conflicts.push("BITBANK_MOCK_CONTROL が 1 ではない（時計を動かす /_control/clock が無い）");
  }
  // market モードは足を実時刻の窓で公開 API から取るので、仮想時計と合わない。
  if (fillMode(env) !== "manual") {
    conflicts.push(
      "約定のさせ方が market である（BITBANK_MOCK_FILL_MODE=market か、control 無効時の既定）",
    );
  }
  return conflicts;
}

export type ApiCredentials = { key: string; secret: string };

export function apiCredentials(env: NodeJS.ProcessEnv = process.env): ApiCredentials | null {
  const key = env.BITBANK_MOCK_API_KEY;
  const secret = env.BITBANK_MOCK_API_SECRET;
  return key && secret ? { key, secret } : null;
}

export function apiCredentialsConflict(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = Boolean(env.BITBANK_MOCK_API_KEY);
  const secret = Boolean(env.BITBANK_MOCK_API_SECRET);
  if (key === secret) return null;
  return key
    ? "BITBANK_MOCK_API_KEY だけが設定されている（BITBANK_MOCK_API_SECRET が未設定か空文字）"
    : "BITBANK_MOCK_API_SECRET だけが設定されている（BITBANK_MOCK_API_KEY が未設定か空文字）";
}

export function listenHost(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BITBANK_MOCK_HOST) return env.BITBANK_MOCK_HOST;
  return isControlEnabled(env) ? "127.0.0.1" : "0.0.0.0";
}

export function controlToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = env.BITBANK_MOCK_CONTROL_TOKEN;
  return token ? token : undefined;
}

/** 公式の記述が 2 通りに割れていて、どちらが正しいか確かめていないので切り替えられるようにしている。 */
export function streamAssetKeys(env: NodeJS.ProcessEnv = process.env): AssetKeyStyle {
  return env.BITBANK_MOCK_STREAM_ASSET_KEYS === "snake" ? "snake" : "camel";
}
