import type { Logger } from "../engine/types.ts";
import { noopLogger } from "../engine/types.ts";
import type { AssetKeyStyle } from "../routes/format.ts";
import type { SessionStore, StateChange } from "../store/session.ts";
import { type PrivateStreamMessage, stateChangeMessages } from "./events.ts";

/** 障害注入（重複・順序入替・欠落）を差し込む箇所。1 回の差し替えの中しか見ない。 */
export type DeliveryPolicy = (messages: PrivateStreamMessage[]) => PrivateStreamMessage[];

export const passThrough: DeliveryPolicy = (messages) => messages;

/** ハブを WebSocket の実装から切り離してテストするためのインターフェース。 */
export interface StreamClient {
  send(text: string): void;
  close(code: number, reason: string): void;
}

/** reset の後は注文 id が 1 から配り直されるので、接続を切って REST で取り直させる。 */
export const RESET_CLOSE_CODE = 1012;
export const RESET_CLOSE_REASON = "state reset by /_control/reset";

/** 1009・1011・1012 と区別できるコードにする。 */
export const DISCONNECT_CLOSE_CODE = 1001;
export const DISCONNECT_CLOSE_REASON = "disconnected by /_control/stream/disconnect";

export const DEFAULT_HOLD_LIMIT = 10_000;

export type PrivateStreamHubOptions = {
  assetKeys: AssetKeyStyle;
  deliveryPolicy?: DeliveryPolicy;
  logger?: Logger;
  holdLimit?: number;
};

export type HoldStatus = {
  holding: boolean;
  held: number;
  limit: number;
  overflowed: boolean;
  dropped: number;
};

/** `seq` は溜めた順に 1 から振る番号で、release の `order` はこれで指す。 */
export type HeldMessage = { seq: number; frame: PrivateStreamMessage };

export type ReleaseSummary = {
  /** 購読者 1 人あたりの通数（重複して指定した分も数える）。 */
  sent: number;
  omitted: number[];
  clients: number;
};

export type ReleaseError = "NOT_HOLDING" | "OVERFLOWED" | "INVALID_ORDER" | "NO_CLIENTS";

export type ReleaseResult =
  | { success: true; data: ReleaseSummary }
  | { success: false; error: ReleaseError };

type HoldBuffer = {
  frames: PrivateStreamMessage[];
  overflowed: boolean;
  dropped: number;
};

export class PrivateStreamHub {
  private readonly clients = new Set<StreamClient>();
  private readonly assetKeys: AssetKeyStyle;
  private readonly deliveryPolicy: DeliveryPolicy;
  private readonly logger: Logger;
  private unsubscribe: (() => void) | null = null;
  private buffer: HoldBuffer | null = null;
  private accepting = true;
  readonly holdLimit: number;

  constructor(
    private readonly store: SessionStore,
    opts: PrivateStreamHubOptions,
  ) {
    this.assetKeys = opts.assetKeys;
    this.deliveryPolicy = opts.deliveryPolicy ?? passThrough;
    this.logger = opts.logger ?? noopLogger;
    const limit = opts.holdLimit ?? DEFAULT_HOLD_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError(`holdLimit must be a positive integer: ${JSON.stringify(limit)}`);
    }
    this.holdLimit = limit;
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.store.onStateChange((change) => this.onStateChange(change));
  }

  /** 接続は閉じない（閉じるのは WebSocket サーバの側）。 */
  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** accepting は見ない。受け付けないのは upgrade の前の HTTP の層（src/routes/private-stream.ts）。 */
  addClient(client: StreamClient): () => void {
    this.clients.add(client);
    return () => {
      this.clients.delete(client);
    };
  }

  clientCount(): number {
    return this.clients.size;
  }

  /** reset と違い、保留も受け付けるかどうかも変えない。 */
  disconnectAll(): number {
    return this.closeAll(DISCONNECT_CLOSE_CODE, DISCONNECT_CLOSE_REASON);
  }

  refuse(): void {
    this.accepting = false;
  }

  accept(): void {
    this.accepting = true;
  }

  isAccepting(): boolean {
    return this.accepting;
  }

  hold(): HoldStatus {
    if (this.buffer === null) this.buffer = { frames: [], overflowed: false, dropped: 0 };
    return this.holdStatus();
  }

  holdStatus(): HoldStatus {
    const b = this.buffer;
    return {
      holding: b !== null,
      held: b?.frames.length ?? 0,
      limit: this.holdLimit,
      overflowed: b?.overflowed ?? false,
      dropped: b?.dropped ?? 0,
    };
  }

  heldMessages(): HeldMessage[] {
    return (this.buffer?.frames ?? []).map((frame, i) => ({ seq: i + 1, frame }));
  }

  release(order?: readonly number[]): ReleaseResult {
    const buffer = this.buffer;
    if (buffer === null) return { success: false, error: "NOT_HOLDING" };
    if (buffer.overflowed) return { success: false, error: "OVERFLOWED" };
    const count = buffer.frames.length;
    const seqs = order ?? buffer.frames.map((_, i) => i + 1);
    // 送る通数の上限は溜める上限と同じ。重複の指定で際限なく送らせないため。
    if (seqs.length > this.holdLimit) return { success: false, error: "INVALID_ORDER" };
    const frames: PrivateStreamMessage[] = [];
    for (const seq of seqs) {
      const frame = Number.isInteger(seq) ? buffer.frames[seq - 1] : undefined;
      if (frame === undefined) return { success: false, error: "INVALID_ORDER" };
      frames.push(frame);
    }
    // 誰にも届かずに消えるので送らない。捨てるなら空の order で release する。
    if (frames.length > 0 && this.clients.size === 0) {
      return { success: false, error: "NO_CLIENTS" };
    }
    this.buffer = null;
    const clients = this.clients.size;
    this.broadcast(frames);
    const listed = new Set(seqs);
    const omitted: number[] = [];
    for (let seq = 1; seq <= count; seq++) if (!listed.has(seq)) omitted.push(seq);
    return { success: true, data: { sent: frames.length, omitted, clients } };
  }

  private onStateChange(change: StateChange): void {
    if (change.kind === "reset") {
      // 溜めた reset 前のメッセージは捨てる。保留と受け付けの解き忘れも reset で戻す。
      this.buffer = null;
      this.accepting = true;
      this.closeAll(RESET_CLOSE_CODE, RESET_CLOSE_REASON);
      return;
    }
    // 保留中は購読者が 0 人でも作って溜める（繋ぎ直した後に release で届けるため）。
    if (this.clients.size === 0 && this.buffer === null) return;
    const messages = this.deliveryPolicy(
      stateChangeMessages(change.prev, change.next, {
        feeRate: this.store.feeRate,
        assetKeys: this.assetKeys,
      }),
    );
    if (this.buffer !== null) {
      this.stash(this.buffer, messages);
      return;
    }
    this.broadcast(messages);
  }

  /** 溢れたら以後は丸ごと落とす。途中だけ抜けた列を溜めると、欠落が指定によるものか区別できない。 */
  private stash(buffer: HoldBuffer, messages: PrivateStreamMessage[]): void {
    if (messages.length === 0) return;
    if (!buffer.overflowed && buffer.frames.length + messages.length <= this.holdLimit) {
      buffer.frames.push(...messages);
      return;
    }
    if (!buffer.overflowed) {
      buffer.overflowed = true;
      try {
        this.logger.warn(
          `private stream: hold buffer is full (limit ${this.holdLimit}); ` +
            "later messages are dropped and release is refused until POST /_control/reset",
        );
      } catch {
        // ログに出せなくても、印と落とした数は held に残る。
      }
    }
    buffer.dropped += messages.length;
  }

  private broadcast(messages: readonly PrivateStreamMessage[]): void {
    for (const m of messages) {
      const text = JSON.stringify(m);
      for (const client of [...this.clients]) this.sendTo(client, text);
    }
  }

  /** 送れなかった購読者は外して閉じる。黙って抜け続けるより、再接続させたほうが気づける。 */
  private sendTo(client: StreamClient, text: string): void {
    try {
      client.send(text);
    } catch (e) {
      this.clients.delete(client);
      try {
        client.close(1011, "send failed");
      } catch {
        // 既に壊れている接続。外したので、以後は送らない。
      }
      try {
        const message = e instanceof Error ? e.message : String(e);
        this.logger.warn(`private stream: send failed, closing: ${JSON.stringify(message)}`);
      } catch {
        // ログに出せなくても、残りの購読者への配信は続ける。
      }
    }
  }

  private closeAll(code: number, reason: string): number {
    const clients = [...this.clients];
    this.clients.clear();
    for (const client of clients) {
      try {
        client.close(code, reason);
      } catch {
        // 閉じ損ねても外してあるので、以後は送らない。
      }
    }
    return clients.length;
  }
}
