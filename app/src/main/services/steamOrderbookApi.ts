// Fetch the market order book via Steam's `market/orderbook` endpoint.
//
// 新版 Steam 市场页是 SPA，不再内嵌 `Market_LoadOrderSpread`，导致按 listing
// HTML 抓 `item_nameid` 的旧路径失效，`itemordershistogram` 随之全部 404。
// 页面本身改为请求 `market/orderbook`，其响应直接包含买卖盘，不需要
// `item_nameid`，因此用它作为求购价的数据源。
//
// 该端点的价格使用会话区域货币（响应里的 `eCurrency`），不受 `currency` 参数
// 控制；调用方需用同一物品的 `priceoverview` 售价作为锚点换算到目标货币。

import { parseMinorUnits, TBH_STEAM_APP_ID } from "../../core/steamPrice";
import { getProxyDispatcher } from "./proxyResolver";
import { parseRetryAfterMs } from "./retryAfter";

const ORDERBOOK = "https://steamcommunity.com/market/orderbook";

export interface OrderbookLevel {
  price: number;
  quantity: number;
}

export interface OrderbookFetchResult {
  ok: boolean;
  status: number;
  /** 响应使用的 Steam 区域货币编号；用于判断两次换算比例是否同币种。 */
  eCurrency?: number | null;
  /** 最高买价（区域货币，主单位）。 */
  maxBuy?: number | null;
  /** 最低卖价（区域货币，主单位）；用于换算锚点。 */
  minSell?: number | null;
  /** 买盘档位，价格降序（区域货币，主单位）。 */
  buyLevels?: OrderbookLevel[] | null;
  /** Set only on 429. */
  retryAfterMs?: number;
}

const EMPTY_ORDERBOOK: OrderbookFetchResult = { ok: false, status: 0 };

/** 把 Steam 的扁平 `[priceMinor, quantity, priceMinor, quantity, ...]` 转成降序档位。 */
export function parseCompactBuyLevels(raw: unknown): OrderbookLevel[] {
  if (!Array.isArray(raw)) return [];
  const levels: OrderbookLevel[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const priceMinor = Number(raw[i]);
    const quantity = Number(raw[i + 1]);
    if (!Number.isFinite(priceMinor) || priceMinor <= 0) continue;
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    levels.push({ price: priceMinor / 100, quantity: Math.trunc(quantity) });
  }
  return levels.sort((a, b) => b.price - a.price);
}

export async function fetchSteamOrderbook(marketHashName: string): Promise<OrderbookFetchResult> {
  const qp = JSON.stringify([TBH_STEAM_APP_ID, marketHashName]);
  const url = `${ORDERBOOK}?q=Load&qp=${encodeURIComponent(qp)}&currency=1&country=US`;

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (TBH Companion)" },
      signal: AbortSignal.timeout(30_000),
      ...getProxyDispatcher(),
    });
  } catch {
    return EMPTY_ORDERBOOK;
  }
  if (!res.ok) {
    return res.status === 429
      ? { ok: false, status: res.status, retryAfterMs: parseRetryAfterMs(res) }
      : { ok: false, status: res.status };
  }

  interface OrderbookPayload {
    amtMaxBuyOrder?: number | null;
    amtMinSellOrder?: number | null;
    eCurrency?: number;
    rgCompactBuyOrders?: unknown;
  }

  let data: {
    success?: boolean;
    data?: OrderbookPayload | { success?: boolean; data?: OrderbookPayload };
  };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    return { ok: false, status: res.status };
  }

  const wrapper = data.data;
  const inner: OrderbookPayload | undefined =
    wrapper && "data" in wrapper && wrapper.data
      ? wrapper.data
      : (wrapper as OrderbookPayload | undefined);
  if (!inner) {
    return { ok: false, status: res.status };
  }

  const levels = parseCompactBuyLevels(inner.rgCompactBuyOrders);
  const toMajor = (minor: number | null | undefined): number | null =>
    parseMinorUnits(minor == null ? null : String(minor));

  return {
    ok: true,
    status: res.status,
    eCurrency: typeof inner.eCurrency === "number" ? inner.eCurrency : null,
    maxBuy: toMajor(inner.amtMaxBuyOrder),
    minSell: toMajor(inner.amtMinSellOrder),
    buyLevels: levels.length > 0 ? levels : null,
  };
}
