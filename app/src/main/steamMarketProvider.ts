// Steam Market price provider — orchestrates cache + API fetches.

import type { OwnedPriceTarget } from "../core/inventory/ownedPriceTargets";
import { flattenOwnedHashes } from "../core/inventory/ownedPriceTargets";
import { limitGearVariantHashes } from "../core/marketName";
import type { PriceStatus, PriceProgress, PriceRefreshResult } from "../../shared/types";
import {
  type PriceEntry,
  type PriceCache,
  loadPriceCache,
  persistPriceCache,
} from "./services/priceCache";
import { fetchSteamPrice, describeSteamPriceFailure } from "./services/steamPriceApi";
import { fetchSteamBuyOrder } from "./services/steamBuyOrderApi";
import { fetchSteamOrderbook, type OrderbookFetchResult } from "./services/steamOrderbookApi";
import { getSteamItemNameIdService } from "./services/steamItemNameId";
import { FRESH_TTL_MS } from "./services/steamMarketConstants";
import { formatMoney } from "../core/steamPrice";
import { createLogger } from "./log";

export { FRESH_TTL_MS };
export type { PriceEntry };

const log = createLogger("market");

// Inter-request delay. Steam's priceoverview endpoint throttles aggressively
// (no documented quota, but empirically ~20 req/min). 3s = 20 req/min, which
// stays under the limit. Lower values trigger 429 cascades that waste the
// rate-limit budget on retries instead of fresh lookups.
const DEFAULT_DELAY_MS = 3000;
const MAX_DELAY_MS = 60000;
const PERSIST_EVERY_PRICED = 5;
// Per-target cap on 429 retries. After this many consecutive 429s on the
// SAME target, we give up on it and advance to the next. Keeps a single
// bad hash (e.g. a placeholder Steam will never serve) from looping
// forever. Must stay below MAX_CONSECUTIVE_RATE_LIMITS so the per-target
// give-up fires before the global breaker.
const MAX_RETRIES_PER_TARGET = 2;
// Circuit breaker: stop the whole refresh after this many consecutive 429s
// across targets. Without this, a 60-target refresh against an already-spent
// quota would burn 60 × 2 = 120 retries before exhausting the list. With
// the breaker, three consecutive 429s end the run early and leave the
// remaining targets for the next refresh cycle.
const MAX_CONSECUTIVE_RATE_LIMITS = 3;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function sleepUntil(ms: number, isCancelled: () => boolean): Promise<void> {
  const step = 100;
  let remaining = ms;
  while (remaining > 0 && !isCancelled()) {
    await sleep(Math.min(step, remaining));
    remaining -= step;
  }
}

type RefreshCallbacks = {
  force?: boolean;
  onProgress?: (progress: PriceProgress) => void;
  onPriced?: (name: string) => void;
  onFinished?: (result: PriceRefreshResult) => void;
};

type RefreshCounters = {
  priced: number;
  skipped: number;
  failed: number;
};

/**
 * Outcome of pricing a single target. `retry` carries the `Retry-After`
 * hint Steam returned with a 429 (parsed to ms) so the orchestrator can
 * honor the server's recommended recovery window instead of only the
 * exponential backoff.
 */
type FetchStep = { kind: "advance" } | { kind: "retry"; retryAfterMs?: number };

function emptyRefreshResult(currency: string): PriceRefreshResult {
  return {
    ok: true,
    priced: 0,
    skipped: 0,
    failed: 0,
    stopped: "completed",
    currency,
  };
}

function entryHasSellPrice(entry: PriceEntry): boolean {
  return entry.median != null || entry.lowest != null;
}

function entryHasBuyOrder(entry: PriceEntry): boolean {
  return entry.buyOrderFetched === true && entry.buyOrder != null;
}

function entryHasMarketData(entry: PriceEntry): boolean {
  return entryHasSellPrice(entry) || entryHasBuyOrder(entry);
}

function finalizeStopped(
  counters: RefreshCounters,
  sawRateLimit: boolean,
  cancelled: boolean,
): PriceRefreshResult["stopped"] {
  if (cancelled) return "cancelled";
  if (sawRateLimit && counters.priced === 0 && counters.failed > 0) return "rate-limited";
  return "completed";
}

function targetLabel(target: OwnedPriceTarget): string {
  if (target.kind === "material") return target.hash;
  return target.candidates[0] ?? "gear";
}

export class SteamMarketProvider {
  private currency: string;
  private cache: PriceCache;
  private running = false;
  private cancelled = false;
  /**
   * `market/orderbook` 用区域货币返回价格；用同一物品的 priceoverview 售价与
   * 订单簿最低卖价之比换算到目标货币。缓存最近一次比例，供没有售价锚点的
   * 物品复用（同一进程内区域货币不会中途变化）。
   */
  private orderbookRatio: { eCurrency: number | null; ratio: number } | null = null;

  constructor(currency: string) {
    this.currency = currency.toUpperCase();
    this.cache = loadPriceCache(this.currency);
  }

  setCurrency(currency: string): void {
    const next = currency.toUpperCase();
    if (next === this.currency) return;
    this.currency = next;
    this.cache = loadPriceCache(next);
    this.orderbookRatio = null;
  }

  /** Reload in-memory cache after price files were deleted from disk. */
  reloadFromDisk(): void {
    this.cache = loadPriceCache(this.currency);
  }

  get(name: string): PriceEntry | undefined {
    return this.cache.prices[name];
  }

  isFresh(name: string, now = Date.now()): boolean {
    const entry = this.cache.prices[name];
    if (!entry) return false;
    const hasSell = entryHasSellPrice(entry);
    const hasBuy = entryHasBuyOrder(entry);
    if (!hasSell && !hasBuy) return false;
    if (hasSell && now - Date.parse(entry.fetchedUtc) >= FRESH_TTL_MS) return false;
    if (hasBuy) {
      if (!entry.buyOrderCheckUtc) return false;
      if (now - Date.parse(entry.buyOrderCheckUtc) >= FRESH_TTL_MS) return false;
    }
    return true;
  }

  isFreshTarget(target: OwnedPriceTarget, now = Date.now()): boolean {
    if (target.kind === "material") return this.isFresh(target.hash, now);
    return target.candidates.some((hash) => this.isFresh(hash, now));
  }

  pendingTargets(targets: OwnedPriceTarget[], force = false, now = Date.now()): OwnedPriceTarget[] {
    if (force) return targets.slice();
    return targets.filter((target) => !this.isFreshTarget(target, now));
  }

  /** Remove cache entries not in the current owned set. Returns count removed. */
  pruneCache(ownedHashes: string[]): number {
    const owned = new Set(ownedHashes);
    let removed = 0;
    for (const key of Object.keys(this.cache.prices)) {
      if (owned.has(key)) continue;
      delete this.cache.prices[key];
      removed++;
    }
    if (removed === 0) return 0;
    persistPriceCache(this.cache);
    log.info(`Pruned ${removed} orphan cache entries`);
    return removed;
  }

  pruneCacheTargets(targets: OwnedPriceTarget[]): number {
    return this.pruneCache(flattenOwnedHashes(targets));
  }

  /** Remove specific cache entries (one-time migrations, e.g. legacy variant A→C). */
  pruneHashes(hashes: Iterable<string>): number {
    let removed = 0;
    for (const hash of hashes) {
      if (!(hash in this.cache.prices)) continue;
      delete this.cache.prices[hash];
      removed++;
    }
    if (removed > 0) persistPriceCache(this.cache);
    return removed;
  }

  status(ownedTargets?: OwnedPriceTarget[]): PriceStatus {
    const now = Date.now();
    const targets = ownedTargets ?? [];
    let freshCount = 0;
    let staleCount = 0;
    for (const target of targets) {
      if (this.isFreshTarget(target, now)) freshCount++;
      else staleCount++;
    }
    return {
      currency: this.currency,
      count: targets.length > 0 ? freshCount + staleCount : Object.keys(this.cache.prices).length,
      ownedTargets: targets.length,
      freshCount,
      staleCount,
      fetchedUtc: this.cache.fetchedUtc,
      running: this.running,
    };
  }

  cancel(): void {
    this.cancelled = true;
  }

  async refresh(
    targets: OwnedPriceTarget[] | undefined,
    opts: RefreshCallbacks = {},
  ): Promise<PriceRefreshResult> {
    if (this.running) {
      return {
        ...emptyRefreshResult(this.currency),
        ok: false,
        stopped: "cancelled",
        error: "already running",
      };
    }

    const list = targets?.length ? targets.slice() : [];
    let result = emptyRefreshResult(this.currency);

    this.running = true;
    this.cancelled = false;

    try {
      if (list.length === 0) return result;

      const force = Boolean(opts.force);
      const staleTargets = this.pendingTargets(list, force);
      if (!force && staleTargets.length === 0) {
        result = { ...emptyRefreshResult(this.currency), skipped: list.length, noop: true };
        return result;
      }

      log.info(
        `Refresh start currency=${this.currency} targets=${list.length} stale=${staleTargets.length} force=${force}`,
      );

      const counters = await this.fetchAllTargets(list, force, opts);
      const stopped = finalizeStopped(counters, counters.sawRateLimit, this.cancelled);

      if (counters.priced > 0) this.cache.fetchedUtc = new Date().toISOString();
      persistPriceCache(this.cache);

      result = {
        ok: true,
        priced: counters.priced,
        skipped: counters.skipped,
        failed: counters.failed,
        stopped,
        currency: this.currency,
      };
      log.info(
        `Refresh ${stopped}: priced=${counters.priced} failed=${counters.failed} skipped=${counters.skipped}`,
      );
      return result;
    } catch (err) {
      persistPriceCache(this.cache);
      result = {
        ...result,
        ok: false,
        error: (err as Error).message,
      };
      log.warn(`Refresh failed: ${result.error ?? "unknown"}`);
      return result;
    } finally {
      this.running = false;
      opts.onFinished?.(result);
    }
  }

  private async fetchAllTargets(
    targets: OwnedPriceTarget[],
    force: boolean,
    opts: RefreshCallbacks,
  ): Promise<RefreshCounters & { sawRateLimit: boolean }> {
    const now = Date.now();
    const counters: RefreshCounters = { priced: 0, skipped: 0, failed: 0 };
    let delayMs = DEFAULT_DELAY_MS;
    let sawRateLimit = false;
    let retriesForCurrentTarget = 0;
    // Circuit breaker: counts consecutive 429s across targets. A single
    // success resets it; MAX_CONSECUTIVE_RATE_LIMITS consecutive 429s break
    // the whole refresh so we stop burning quota against an exhausted limit.
    let consecutiveRateLimits = 0;

    for (let index = 0; index < targets.length; ) {
      if (this.cancelled) break;

      const target = targets[index];
      if (!force && this.isFreshTarget(target, now)) {
        counters.skipped++;
        this.emitProgress(opts, targets.length, index + 1, targetLabel(target), counters);
        retriesForCurrentTarget = 0;
        index++;
        continue;
      }

      const step = await this.priceTarget(target, counters, opts);
      if (step.kind === "retry") {
        consecutiveRateLimits++;
        retriesForCurrentTarget++;
        // Circuit breaker: when Steam keeps returning 429 across targets,
        // the quota is spent — stop launching new requests. The breaker
        // fires before per-target give-up so we don't burn the remaining
        // budget grinding through the rest of the target list.
        if (consecutiveRateLimits >= MAX_CONSECUTIVE_RATE_LIMITS) {
          sawRateLimit = true;
          log.warn(
            `Circuit breaker: ${MAX_CONSECUTIVE_RATE_LIMITS} consecutive rate limits, stopping refresh ` +
              `at target ${index + 1}/${targets.length}`,
          );
          this.emitProgress(opts, targets.length, index + 1, `(rate-limited, stopping)`, counters);
          break;
        }

        // Per-target give-up: a single bad hash (e.g. placeholder Steam
        // will never serve) shouldn't loop forever. Advance and let the
        // breaker catch a broader outage.
        if (retriesForCurrentTarget >= MAX_RETRIES_PER_TARGET) {
          counters.failed++;
          log.warn(
            `Rate-limited ${targetLabel(target)} giving up after ${MAX_RETRIES_PER_TARGET} retries`,
          );
          retriesForCurrentTarget = 0;
          delayMs = DEFAULT_DELAY_MS;
          this.emitProgress(opts, targets.length, index + 1, targetLabel(target), counters);
          index++;
          continue;
        }
        sawRateLimit = true;
        // Honor Steam's Retry-After hint when present; otherwise fall back
        // to exponential backoff. Use the larger of the two — never shorten
        // the server's recommended wait.
        const backoffMs = Math.min(delayMs * 2, MAX_DELAY_MS);
        const waitMs = Math.max(step.retryAfterMs ?? 0, backoffMs);
        delayMs = waitMs;
        log.warn(
          `Rate-limited ${targetLabel(target)} backoff=${Math.round(waitMs / 1000)}s ` +
            `(retry ${retriesForCurrentTarget}/${MAX_RETRIES_PER_TARGET})`,
        );
        this.emitProgress(
          opts,
          targets.length,
          index + 1,
          `${targetLabel(target)} (rate-limited, waiting ${Math.round(waitMs / 1000)}s)`,
          counters,
        );
        await sleepUntil(waitMs, () => this.cancelled);
        continue;
      }

      // Success — reset both per-target and consecutive rate-limit counters.
      retriesForCurrentTarget = 0;
      consecutiveRateLimits = 0;
      delayMs = DEFAULT_DELAY_MS;
      this.emitProgress(opts, targets.length, index + 1, targetLabel(target), counters);
      if (counters.priced > 0 && counters.priced % PERSIST_EVERY_PRICED === 0) {
        persistPriceCache(this.cache);
      }
      await sleepUntil(delayMs, () => this.cancelled);
      index++;
    }

    return { ...counters, sawRateLimit };
  }

  private async priceTarget(
    target: OwnedPriceTarget,
    counters: RefreshCounters,
    opts: RefreshCallbacks,
  ): Promise<FetchStep> {
    if (target.kind === "material") {
      return this.priceOneHash(target.hash, counters, opts);
    }
    const hash = limitGearVariantHashes(target.candidates)[0];
    if (!hash) {
      counters.failed++;
      return { kind: "advance" };
    }
    return this.priceOneHash(hash, counters, opts);
  }

  private async priceOneHash(
    name: string,
    counters: RefreshCounters,
    opts: RefreshCallbacks,
    options: { countAsPriced?: boolean; onFail?: (detail: string) => void } = {},
  ): Promise<FetchStep> {
    const countAsPriced = options.countAsPriced !== false;
    try {
      const response = await fetchSteamPrice(name, this.currency);
      if (!response.ok && response.status === 429) {
        return { kind: "retry", retryAfterMs: response.retryAfterMs };
      }

      const entry = response.ok ? response.entry : response.entry;
      if (!entry) {
        if (!response.ok) {
          // Network errors: fall back to cached (seeded) data if available
          const existing = this.cache.prices[name];
          if (response.reason === "network" && existing && entryHasMarketData(existing)) {
            // Refresh timestamps so isFresh() treats the entry as fresh
            existing.fetchedUtc = new Date().toISOString();
            existing.buyOrderCheckUtc = new Date().toISOString();
            if (countAsPriced) {
              counters.priced++;
            }
            return { kind: "advance" };
          }
          const detail = describeSteamPriceFailure(response);
          options.onFail?.(detail);
          if (countAsPriced) {
            counters.failed++;
            log.warn(`Price failed: ${name} (${this.currency}) - ${detail}`);
          }
        }
        return { kind: "advance" };
      }

      // 本轮 priceoverview 会生成一个不带求购价的全新 entry。先继承上一次成功
      // 抓取的求购价数据：attachBuyOrder 成功时会覆盖；失败（orderbook/histogram
      // 请求失败、无法换算货币）时保留旧值，避免一次失败的价格刷新把
      // 「立即出售」列清空。
      const previous = this.cache.prices[name];
      if (previous?.buyOrderFetched === true) {
        entry.buyOrder = previous.buyOrder;
        entry.rawBuyOrder = previous.rawBuyOrder;
        entry.buyOrderQuantity = previous.buyOrderQuantity ?? null;
        entry.buyOrderLevels = previous.buyOrderLevels ?? null;
        entry.buyOrderFetched = true;
        entry.buyOrderCheckUtc = previous.buyOrderCheckUtc;
      }

      const buyStep = await this.attachBuyOrder(name, entry);
      if (buyStep.kind === "retry") return buyStep;

      this.cache.prices[name] = entry;
      if (countAsPriced) {
        if (entryHasMarketData(entry)) {
          counters.priced++;
          opts.onPriced?.(name);
        } else {
          const detail = response.ok
            ? "no sell listing or buy orders"
            : describeSteamPriceFailure(response as Extract<typeof response, { ok: false }>);
          options.onFail?.(detail);
          counters.failed++;
          log.warn(`Price failed: ${name} (${this.currency}) - ${detail}`);
        }
      }
      return { kind: "advance" };
    } catch (err) {
      const detail = err instanceof Error ? err.message : "unexpected error";
      options.onFail?.(detail);
      if (countAsPriced) {
        counters.failed++;
        log.warn(`Price failed: ${name} (${this.currency}) - ${detail}`);
      }
      return { kind: "advance" };
    }
  }

  private async attachBuyOrder(name: string, entry: PriceEntry): Promise<FetchStep> {
    const checkedUtc = new Date().toISOString();

    // 首选 `market/orderbook`：新版 Steam 市场页已不再提供 item_nameid，
    // 旧的 histogram 路径会整体 404，orderbook 不需要 nameid 且直接带买盘。
    const book = await fetchSteamOrderbook(name);
    if (book.status === 429) {
      return { kind: "retry", retryAfterMs: book.retryAfterMs };
    }
    if (book.ok) {
      const ratio = this.orderbookRatioFor(entry, book);
      if (ratio != null) {
        this.applyOrderbook(entry, book, ratio, checkedUtc);
        return { kind: "advance" };
      }
      // 没有可用的货币换算锚点（既无售价也无历史比例）时才回退旧路径。
    }

    const nameIdService = getSteamItemNameIdService();
    const resolved = await nameIdService.resolve(name);
    if (!resolved.ok && resolved.status === 429) {
      return { kind: "retry", retryAfterMs: resolved.retryAfterMs };
    }
    const nameId = resolved.ok ? resolved.nameId : (nameIdService.getSync(name) ?? undefined);
    if (nameId == null) return { kind: "advance" };

    const buy = await fetchSteamBuyOrder(nameId, name, this.currency);
    if (buy.status === 429) {
      return { kind: "retry", retryAfterMs: buy.retryAfterMs };
    }
    if (!buy.ok) return { kind: "advance" };

    // 仅在成功时记为「已抓取」。失败时保留继承来的旧 buyOrder 与旧检查时间，
    // 让下一轮刷新仍会重试，而不是把旧值当成新鲜数据或在 UI 里显示成空。
    entry.buyOrderCheckUtc = checkedUtc;
    entry.buyOrderFetched = true;
    entry.buyOrder = buy.buyOrder ?? null;
    entry.rawBuyOrder = buy.rawBuyOrder ?? null;
    entry.buyOrderQuantity = buy.buyOrderQuantity ?? null;
    entry.buyOrderLevels = buy.buyOrderLevels ?? null;
    return { kind: "advance" };
  }

  /** 用订单簿最低卖价与 priceoverview 售价的比值，把区域货币换算到目标货币。 */
  private orderbookRatioFor(entry: PriceEntry, book: OrderbookFetchResult): number | null {
    const anchor = entry.lowest ?? entry.median;
    if (anchor != null && anchor > 0 && book.minSell != null && book.minSell > 0) {
      const ratio = anchor / book.minSell;
      this.orderbookRatio = { eCurrency: book.eCurrency ?? null, ratio };
      return ratio;
    }
    const cached = this.orderbookRatio;
    if (
      cached &&
      (book.eCurrency == null || cached.eCurrency == null || cached.eCurrency === book.eCurrency)
    ) {
      return cached.ratio;
    }
    return null;
  }

  /** 把 orderbook 的买盘换算为目标货币后写入 entry。 */
  private applyOrderbook(
    entry: PriceEntry,
    book: OrderbookFetchResult,
    ratio: number,
    checkedUtc: string,
  ): void {
    const digits = this.currency === "JPY" || this.currency === "KRW" ? 0 : 2;
    const convert = (value: number): number => Number((value * ratio).toFixed(digits));

    entry.buyOrderCheckUtc = checkedUtc;
    entry.buyOrderFetched = true;
    entry.buyOrder = book.maxBuy == null ? null : convert(book.maxBuy);
    entry.rawBuyOrder = entry.buyOrder == null ? null : formatMoney(entry.buyOrder, this.currency);
    entry.buyOrderLevels =
      book.buyLevels?.map((level) => ({
        price: convert(level.price),
        quantity: level.quantity,
      })) ?? null;
    entry.buyOrderQuantity = book.buyLevels?.[0]?.quantity ?? null;
  }

  private emitProgress(
    opts: RefreshCallbacks,
    total: number,
    done: number,
    current: string,
    counters: RefreshCounters,
  ): void {
    opts.onProgress?.({
      done,
      total,
      current,
      priced: counters.priced,
      failed: counters.failed,
    });
  }
}
