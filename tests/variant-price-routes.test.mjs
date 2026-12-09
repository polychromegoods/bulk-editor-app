import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  graphql: vi.fn(), authenticate: vi.fn(),
  prisma: {
    shopPlan: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    bulkEdit: { create: vi.fn() },
    priceHistory: { createMany: vi.fn() },
  },
}));
vi.mock("../app/shopify.server", () => ({ authenticate: { admin: mocks.authenticate } }));
vi.mock("../app/db.server", () => ({ default: mocks.prisma }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({ boundary: {} }));

import { action } from "../app/routes/app.bulk-edit.jsx";

const PRODUCT = "gid://shopify/Product/hoodie";
const SMALL = "gid://shopify/ProductVariant/hoodie-small";
const LARGE = "gid://shopify/ProductVariant/hoodie-large";
const EXCLUDED = "gid://shopify/ProductVariant/hoodie-excluded-medium";
const live = (id = SMALL, price = "45.00", compareAtPrice = null) => ({
  id, product: { id: PRODUCT }, price, compareAtPrice,
});
const edit = (field = "price", oldValue = "45", newValue = "39.99", variantId = SMALL) => ({
  productId: PRODUCT, productTitle: "Synthetic Hoodie", variantId, variantTitle: variantId === SMALL ? "Small" : "Large",
  field, oldValue, newValue, modificationType: "exact",
});
const response = value => ({ json: async () => value });
const writes = () => mocks.graphql.mock.calls.filter(([query]) => /\bmutation\b/.test(query));
const reads = () => mocks.graphql.mock.calls.filter(([query]) => /\bquery\b/.test(query));

function request(changes, selection = { version: 1, products: [{ id: PRODUCT, variantIds: [SMALL, LARGE] }] }) {
  return { request: new Request("https://offline.example/app/bulk-edit", {
    method: "POST", body: new URLSearchParams({ intent: "execute", changes: JSON.stringify(changes), selection: JSON.stringify(selection) }),
  }) };
}

function shopify({ nodes = [live(), live(LARGE, "50.00", "60.00")], readResult, failRead = false } = {}) {
  mocks.graphql.mockImplementation(async (query, { variables } = {}) => {
    // An excluded sibling must never occur in query variables OR mutations.
    expect(JSON.stringify(variables)).not.toContain(EXCLUDED);
    if (query.includes("query VariantPricesBefore")) {
      expect(query).toContain("nodes(ids: $ids)");
      expect(query).not.toMatch(/\bvariants\s*\(/);
      expect(variables.ids.every(id => [SMALL, LARGE].includes(id))).toBe(true);
      if (failRead) throw new Error("Offline simulated failure");
      return response(readResult ?? { data: { nodes: variables.ids.map(id => nodes.find(node => node?.id === id) ?? null) } });
    }
    if (query.includes("mutation productVariantsBulkUpdate")) {
      return response({ data: { productVariantsBulkUpdate: {
        productVariants: variables.variants, userErrors: [],
      } } });
    }
    throw new Error(`Unexpected Shopify operation: ${query}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authenticate.mockResolvedValue({ admin: { graphql: mocks.graphql }, session: { shop: "offline.myshopify.com" } });
  mocks.prisma.shopPlan.findUnique.mockResolvedValue({ plan: "unlimited" });
  mocks.prisma.bulkEdit.create.mockResolvedValue({ id: "price-run" });
  mocks.prisma.priceHistory.createMany.mockResolvedValue({ count: 1 });
  mocks.prisma.shopPlan.update.mockResolvedValue({});
  shopify();
});

describe("actual execute action: selected-ID hoodie price preflight", () => {
  it("reads and writes exactly the selected hoodie price/companion rows, without excluded siblings", async () => {
    const changes = [edit(), edit("compareAtPrice", "", "45.00"), edit("price", "50.0", "44.99", LARGE)];
    const result = await action(request(changes));
    expect(result).toMatchObject({ successCount: 3, errorCount: 0 });
    expect(reads()).toHaveLength(1);
    expect(reads()[0][1]).toEqual({ variables: { ids: [SMALL, LARGE] } });
    expect(writes()).toHaveLength(1);
    expect(writes()[0][1].variables).toEqual({ productId: PRODUCT, variants: [
      { id: SMALL, price: "39.99", compareAtPrice: "45.00" },
      { id: LARGE, price: "44.99" },
    ] });
    expect(mocks.graphql.mock.calls[0][0]).toContain("query VariantPricesBefore");
    expect(result.undoChanges.find(change => change.field === "compareAtPrice").oldValue).toBe("");
  });

  it("checks only the one variant with a price row even if other variants are selected", async () => {
    const result = await action(request([edit()]));
    expect(result).toMatchObject({ successCount: 1, errorCount: 0 });
    expect(reads()[0][1].variables).toEqual({ ids: [SMALL] });
    expect(writes()[0][1].variables).toEqual({ productId: PRODUCT, variants: [{ id: SMALL, price: "39.99" }] });
  });

  it.each([
    ["changed price", { nodes: [live(SMALL, "46.00")] }, edit(), /price changed/],
    ["changed compare-at", { nodes: [live(SMALL, "45.00", "65.00")] }, edit("compareAtPrice", "60", "70"), /compareAtPrice changed/],
    ["deleted variant", { nodes: [] }, edit(), /missing/],
    ["wrong product", { nodes: [{ ...live(), product: { id: "another-product" } }] }, edit(), /another product/],
    ["GraphQL partial error", { readResult: { errors: [{ message: "Access denied" }], data: { nodes: [live()] } } }, edit(), /complete live price/],
    ["unavailable live price", { nodes: [{ id: SMALL, product: { id: PRODUCT } }] }, edit(), /unavailable/],
    ["read failure", { failRead: true }, edit(), /could not be checked/],
  ])("skips the entire product before ANY mutation on %s", async (_, options, priceChange, expectedError) => {
    shopify(options);
    const result = await action(request([
      { ...edit(), variantId: null, field: "metafield::custom::test", oldValue: "old", newValue: "new" },
      { ...edit(), variantId: null, field: "title", oldValue: "Synthetic Hoodie", newValue: "Renamed Hoodie" },
      priceChange,
      edit("variantTitle", "Small", "New Small"),
      edit("cost", "5", "6"),
    ]));
    expect(result).toMatchObject({ successCount: 0, errorCount: 5, undoChanges: [] });
    expect(result.errors[0].errors[0]).toMatch(expectedError);
    expect(result.errors[0].errors[0]).toMatch(/Reload Bulk Editor/);
    expect(writes()).toHaveLength(0);
    expect(reads()).toHaveLength(1); // Price preflight precedes title/inventory reads too.
    expect(mocks.prisma.priceHistory.createMany.mock.calls[0][0].data.every(row => row.changeSource === "bulk_edit_failed")).toBe(true);
  });

  it.each([null, ""])("accepts a reviewed blank compare-at %j when Shopify still returns null", async oldValue => {
    const result = await action(request([edit("compareAtPrice", oldValue, "45.00")]));
    expect(result).toMatchObject({ successCount: 1, errorCount: 0 });
    expect(writes()[0][1].variables.variants).toEqual([{ id: SMALL, compareAtPrice: "45.00" }]);
  });

  it.each([[null, "0"], ["0.00", ""], ["0.00", null]])("does not conflate live compare-at %j with reviewed %j", async (current, oldValue) => {
    shopify({ nodes: [live(SMALL, "45.00", current)] });
    const result = await action(request([edit("compareAtPrice", oldValue, "45.00")]));
    expect(result).toMatchObject({ successCount: 0, errorCount: 1, undoChanges: [] });
    expect(result.errors[0].errors[0]).toMatch(/compareAtPrice changed.*Reload/);
    expect(writes()).toHaveLength(0);
  });

  it("accepts an actual zero compare-at numerically rather than mistaking it for blank", async () => {
    shopify({ nodes: [live(SMALL, "45.00", "0.00")] });
    const result = await action(request([edit("compareAtPrice", "0", "45.00")]));
    expect(result).toMatchObject({ successCount: 1, errorCount: 0 });
    expect(writes()[0][1].variables.variants).toEqual([{ id: SMALL, compareAtPrice: "45.00" }]);
  });

  it.each([
    ["absent versioned manifest", null, edit()],
    ["unselected sibling row", { version: 1, products: [{ id: PRODUCT, variantIds: [SMALL] }] }, edit("price", "45", "40", EXCLUDED)],
    ["unreviewed product", { version: 1, products: [{ id: "another-product", variantIds: [SMALL] }] }, edit()],
  ])("rejects %s before even reading Shopify", async (_, selection, priceChange) => {
    const result = await action(request([priceChange], selection));
    expect(result).toMatchObject({ success: false, successCount: 0, errorCount: 1 });
    expect(mocks.graphql).not.toHaveBeenCalled();
    expect(mocks.prisma.bulkEdit.create).not.toHaveBeenCalled();
  });
});
