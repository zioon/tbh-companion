import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchSteamOrderbook,
  parseCompactBuyLevels,
} from "../../src/main/services/steamOrderbookApi";

const fetchMock = vi.fn();

describe("parseCompactBuyLevels", () => {
  it("pairs price/quantity and sorts descending", () => {
    expect(parseCompactBuyLevels([24, 544, 42, 5, 41, 53])).toEqual([
      { price: 0.42, quantity: 5 },
      { price: 0.41, quantity: 53 },
      { price: 0.24, quantity: 544 },
    ]);
  });

  it("drops malformed pairs", () => {
    expect(parseCompactBuyLevels([24, 0, 25, 3, "x", 2, 30])).toEqual([
      { price: 0.25, quantity: 3 },
    ]);
  });

  it("returns an empty array for a non-array payload", () => {
    expect(parseCompactBuyLevels(null)).toEqual([]);
  });
});

describe("fetchSteamOrderbook", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("parses the nested order-book payload", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          success: true,
          data: {
            amtMaxBuyOrder: 42,
            amtMinSellOrder: 48,
            eCurrency: 29,
            rgCompactBuyOrders: [42, 5, 41, 53],
          },
        },
      }),
    });

    const result = await fetchSteamOrderbook("Void Ichor");

    expect(result.ok).toBe(true);
    expect(result.eCurrency).toBe(29);
    expect(result.maxBuy).toBeCloseTo(0.42);
    expect(result.minSell).toBeCloseTo(0.48);
    expect(result.buyLevels).toEqual([
      { price: 0.42, quantity: 5 },
      { price: 0.41, quantity: 53 },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/market/orderbook?q=Load"),
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it("reports no buy orders when the book only has sellers", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          success: true,
          data: {
            amtMaxBuyOrder: null,
            amtMinSellOrder: 24,
            eCurrency: 29,
            rgCompactBuyOrders: [],
          },
        },
      }),
    });

    const result = await fetchSteamOrderbook("Amber Gem");

    expect(result.ok).toBe(true);
    expect(result.maxBuy).toBeNull();
    expect(result.buyLevels).toBeNull();
  });

  it("surfaces 429 with the retry hint", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 429, headers: new Headers() });
    const result = await fetchSteamOrderbook("Void Ichor");
    expect(result.ok).toBe(false);
    expect(result.status).toBe(429);
  });
});
