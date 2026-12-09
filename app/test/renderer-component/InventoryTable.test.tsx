import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { InventoryTable } from "../../src/renderer/components/inventory/InventoryTable";
import { EntityPanelContext } from "../../src/renderer/context/entityPanelContext";
import type { InventoryTablePrefs, ResolvedInventoryRow } from "../../shared/types";

const entityPanel = {
  node: null,
  open: vi.fn(),
  navigate: vi.fn(),
  close: vi.fn(),
  isOpen: false,
};

const prefs: InventoryTablePrefs = { visibleColumns: ["instantSell"], version: 2 };

function makeRow(overrides: Partial<ResolvedInventoryRow> = {}): ResolvedInventoryRow {
  return {
    itemKey: 1,
    name: "Iron Ingot",
    grade: "UNCOMMON",
    type: "MATERIAL",
    level: null,
    marketTradable: true,
    marketHashName: "Iron Ingot",
    count: 1,
    inUseCount: 0,
    inventoryCount: 1,
    stashCount: 0,
    tradingCount: 0,
    chaoticCount: 0,
    known: true,
    priceRaw: null,
    rawMedian: null,
    rawLowest: null,
    unitPrice: null,
    priceSource: null,
    priceChecked: false,
    value: null,
    buyOrderRaw: null,
    buyOrderUnit: null,
    buyOrderQuantity: null,
    buyOrderLevels: null,
    buyOrderValue: null,
    buyOrderCoveredCount: null,
    buyOrderChecked: false,
    ...overrides,
  };
}

function renderTable(row: ResolvedInventoryRow) {
  return render(
    <EntityPanelContext.Provider value={entityPanel}>
      <InventoryTable
        rows={[row]}
        currency="USD"
        columnPrefs={prefs}
        sortKey="name"
        sortDir="asc"
        itemIndex={new Map()}
        catalogReady
        onSort={vi.fn()}
        onClearFilters={vi.fn()}
      />
    </EntityPanelContext.Provider>,
  );
}

describe("InventoryTable instant sell column", () => {
  it("shows the numeric buy order when the raw display text is missing", () => {
    renderTable(
      makeRow({
        buyOrderUnit: 0.5,
        buyOrderRaw: null,
        buyOrderChecked: true,
      }),
    );

    expect(screen.getByText("$0.50")).toBeInTheDocument();
    expect(screen.queryByText("No buy orders")).not.toBeInTheDocument();
  });

  it("shows the no-buy-order label only when there is no numeric price either", () => {
    renderTable(makeRow({ buyOrderUnit: null, buyOrderRaw: null, buyOrderChecked: true }));

    expect(screen.getByText("No buy orders")).toBeInTheDocument();
  });
});
