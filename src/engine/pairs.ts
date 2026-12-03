/** ペア名と停止フラグだけを写す。base / quote は公式表の列ではなく pairAssets() がペア名から導く。 */
export type PairSpec = {
  readonly pair: string;
  /** 新規発注だけに使い、取消には当てない（stop_order_and_cancel の値は持っていない）。 */
  readonly orderSuspended: boolean;
};

/** 並び順も公式表のまま。 */
export const OFFICIAL_PAIRS: readonly PairSpec[] = [
  { pair: "btc_jpy", orderSuspended: false },
  { pair: "xrp_jpy", orderSuspended: false },
  { pair: "xrp_btc", orderSuspended: true },
  { pair: "ltc_jpy", orderSuspended: false },
  { pair: "ltc_btc", orderSuspended: true },
  { pair: "eth_jpy", orderSuspended: false },
  { pair: "eth_btc", orderSuspended: true },
  { pair: "mona_jpy", orderSuspended: false },
  { pair: "mona_btc", orderSuspended: true },
  { pair: "bcc_jpy", orderSuspended: false },
  { pair: "bcc_btc", orderSuspended: true },
  { pair: "xlm_jpy", orderSuspended: false },
  { pair: "xlm_btc", orderSuspended: true },
  { pair: "qtum_jpy", orderSuspended: false },
  { pair: "qtum_btc", orderSuspended: true },
  { pair: "bat_jpy", orderSuspended: false },
  { pair: "bat_btc", orderSuspended: true },
  { pair: "omg_jpy", orderSuspended: false },
  { pair: "omg_btc", orderSuspended: true },
  { pair: "xym_jpy", orderSuspended: false },
  { pair: "xym_btc", orderSuspended: true },
  { pair: "link_jpy", orderSuspended: false },
  { pair: "link_btc", orderSuspended: true },
  { pair: "mkr_jpy", orderSuspended: true },
  { pair: "mkr_btc", orderSuspended: true },
  { pair: "boba_jpy", orderSuspended: false },
  { pair: "boba_btc", orderSuspended: true },
  { pair: "enj_jpy", orderSuspended: false },
  { pair: "enj_btc", orderSuspended: true },
  { pair: "matic_jpy", orderSuspended: true },
  { pair: "matic_btc", orderSuspended: true },
  { pair: "dot_jpy", orderSuspended: false },
  { pair: "doge_jpy", orderSuspended: false },
  { pair: "astr_jpy", orderSuspended: false },
  { pair: "ada_jpy", orderSuspended: false },
  { pair: "avax_jpy", orderSuspended: false },
  { pair: "axs_jpy", orderSuspended: false },
  { pair: "flr_jpy", orderSuspended: false },
  { pair: "sand_jpy", orderSuspended: false },
  { pair: "gala_jpy", orderSuspended: false },
  { pair: "ape_jpy", orderSuspended: false },
  { pair: "chz_jpy", orderSuspended: false },
  { pair: "oas_jpy", orderSuspended: false },
  { pair: "mana_jpy", orderSuspended: false },
  { pair: "grt_jpy", orderSuspended: false },
  { pair: "rndr_jpy", orderSuspended: true },
  { pair: "bnb_jpy", orderSuspended: false },
  { pair: "dai_jpy", orderSuspended: false },
  { pair: "op_jpy", orderSuspended: false },
  { pair: "arb_jpy", orderSuspended: false },
  { pair: "klay_jpy", orderSuspended: false },
  { pair: "imx_jpy", orderSuspended: false },
  { pair: "mask_jpy", orderSuspended: false },
  { pair: "pol_jpy", orderSuspended: false },
  { pair: "sol_jpy", orderSuspended: false },
  { pair: "cyber_jpy", orderSuspended: false },
  { pair: "render_jpy", orderSuspended: false },
  { pair: "trx_jpy", orderSuspended: false },
  { pair: "lpt_jpy", orderSuspended: false },
  { pair: "atom_jpy", orderSuspended: false },
  { pair: "sui_jpy", orderSuspended: false },
  { pair: "sky_jpy", orderSuspended: false },
];

const KNOWN_PAIRS: ReadonlySet<string> = new Set(OFFICIAL_PAIRS.map((p) => p.pair));

const ORDER_SUSPENDED_PAIRS: ReadonlySet<string> = new Set(
  OFFICIAL_PAIRS.filter((p) => p.orderSuspended).map((p) => p.pair),
);

export function isKnownPair(pair: string): boolean {
  return KNOWN_PAIRS.has(pair);
}

/** 一覧に無いペアは false を返す。実在性は isKnownPair() で別に見る。 */
export function isOrderSuspendedPair(pair: string): boolean {
  return ORDER_SUSPENDED_PAIRS.has(pair);
}
