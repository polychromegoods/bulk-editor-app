import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  graphql: vi.fn(), authenticate: vi.fn(),
  prisma: {
    shopPlan: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    bulkEdit: { create: vi.fn(), update: vi.fn() },
    priceHistory: { createMany: vi.fn() },
    $transaction: vi.fn(),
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
const BLUE_SMALL = "gid://shopify/ProductVariant/hoodie-blue-small";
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
    if (query.includes("query VariantPricesBefore") || query.includes("query VerifyVariantPrices")) {
      expect(query).toContain("nodes(ids: $ids)");
      expect(query).not.toMatch(/\bvariants\s*\(/);
      expect(variables.ids.every(id => [SMALL, LARGE, BLUE_SMALL].includes(id))).toBe(true);
      if (failRead) throw new Error("Offline simulated failure");
      return response(readResult ?? { data: { nodes: variables.ids.map(id => nodes.find(node => node?.id === id) ?? null) } });
    }
    if (query.includes("mutation productVariantsBulkUpdate")) {
      for (const input of variables.variants) {
        const current = nodes.find(node => node?.id === input.id);
        if (current) Object.assign(current, input);
      }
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
  mocks.prisma.bulkEdit.update.mockResolvedValue({ id: "price-run" });
  mocks.prisma.$transaction.mockImplementation(callback => callback(mocks.prisma));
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

const sizeEdit = (variantId = SMALL, overrides = {}) => ({
  ...edit("price", "45.00", "39.99", variantId),
  modificationType: "by_size", sizeOption: { name: "Size", value: "S" }, ...overrides,
});
const sizeLive = (id = SMALL, value = "S", color = "Red", price = "45.00") => ({
  ...live(id, price), selectedOptions: [{ name: "Color", value: color }, { name: "Size", value }],
});

describe("actual execute action: reviewed size price edits (fully offline)", () => {
  it("changes differently colored selected S variants only, preserving an omitted selected size and excluded sibling", async () => {
    const nodes = [sizeLive(), sizeLive(BLUE_SMALL, " s ", "Blue"), sizeLive(LARGE, "L", "Red", "50.00"),
      sizeLive(EXCLUDED, "M", "Red", "47.00")];
    nodes[1].selectedOptions.reverse(); // A harmless live option reorder must not change membership.
    const untouched = structuredClone(nodes.slice(2));
    shopify({ nodes });
    const changes = [sizeEdit(), sizeEdit(BLUE_SMALL, { sizeOption: { name: " size ", value: " s " } })];
    const selection = { version: 1, products: [{ id: PRODUCT, variantIds: [SMALL, BLUE_SMALL, LARGE] }] };
    const result = await action(request(changes, selection));

    expect(result).toMatchObject({ successCount: 2, errorCount: 0, totalProducts: 1 });
    expect(result.undoChanges).toHaveLength(2);
    expect(result.undoChanges.map(row => row.variantId)).toEqual([SMALL, BLUE_SMALL]);
    expect(reads()).toHaveLength(2);
    expect(reads()[0][1].variables).toEqual({ ids: [SMALL, BLUE_SMALL] });
    expect(reads()[0][0]).toMatch(/selectedOptions\s*\{\s*name\s+value\s*\}/);
    expect(reads()[1][0]).toContain("query VerifyVariantPrices");
    expect(reads()[1][1].variables).toEqual({ ids: [SMALL, BLUE_SMALL] });
    expect(writes()).toHaveLength(1);
    expect(writes()[0][1].variables).toEqual({ productId: PRODUCT, variants: [
      { id: SMALL, price: "39.99" }, { id: BLUE_SMALL, price: "39.99" },
    ] });
    expect(nodes.slice(0, 2).map(node => node.price)).toEqual(["39.99", "39.99"]);
    expect(nodes.slice(2)).toEqual(untouched);
    expect(mocks.prisma.priceHistory.createMany).toHaveBeenCalledTimes(1);
    const history = mocks.prisma.priceHistory.createMany.mock.calls[0][0].data;
    expect(history).toHaveLength(2);
    expect(history.map(row => ({ variantId: row.variantId, oldPrice: row.oldPrice, newPrice: row.newPrice,
      changeType: row.changeType, changeSource: row.changeSource }))).toEqual([
      { variantId: SMALL, oldPrice: "45.00", newPrice: "39.99", changeType: "price", changeSource: "bulk_edit" },
      { variantId: BLUE_SMALL, oldPrice: "45.00", newPrice: "39.99", changeType: "price", changeSource: "bulk_edit" },
    ]);
  });

  it.each([
    ["changed size", sizeLive(LARGE, "M"), /size option changed/],
    ["substring-only size", sizeLive(LARGE, "XS"), /size option changed/],
    ["renamed option", { ...sizeLive(LARGE), selectedOptions: [{ name: "Fit", value: "S" }] }, /size option changed/],
    ["reordered changed membership", { ...sizeLive(LARGE), selectedOptions: [
      { name: "Size", value: "Red" }, { name: "Color", value: "S" },
    ] }, /size option changed/],
    ["ambiguous option", { ...sizeLive(LARGE), selectedOptions: [
      { name: "Size", value: "S" }, { name: " size ", value: "s" },
    ] }, /ambiguous/],
    ["missing live size data", live(LARGE), /size option data/],
    ["malformed live size data", { ...sizeLive(LARGE), selectedOptions: [{ name: "Size", value: null }] }, /size option data/],
    ["changed old price", sizeLive(LARGE, "S", "Blue", "46.00"), /price changed/],
    ["missing live price", { ...sizeLive(LARGE), price: undefined }, /unavailable/],
    ["malformed live price", { ...sizeLive(LARGE), price: "45oops" }, /invalid/],
  ])("blocks every product write if the later selected row has %s", async (_, staleNode, expectedError) => {
    const nodes = [sizeLive(), staleNode];
    const before = structuredClone(nodes);
    shopify({ nodes });
    const changes = [sizeEdit(), sizeEdit(LARGE),
      { ...edit(), variantId: null, field: "title", oldValue: "Synthetic Hoodie", newValue: "Renamed" },
      { ...edit(), variantId: null, field: "metafield::custom::test", oldValue: "old", newValue: "new" },
    ];
    const result = await action(request(changes));
    expect(result).toMatchObject({ successCount: 0, errorCount: 4, undoChanges: [] });
    expect(result.errors[0].errors[0]).toMatch(expectedError);
    expect(result.errors[0].errors[0]).toMatch(/Reload Bulk Editor/);
    expect(reads()).toHaveLength(1);
    expect(writes()).toHaveLength(0);
    expect(nodes).toEqual(before);
    const history = mocks.prisma.priceHistory.createMany.mock.calls[0][0].data;
    expect(history).toHaveLength(4);
    expect(history.every(row => row.changeSource === "bulk_edit_failed")).toBe(true);
  });

  it.each([
    ["missing reviewed size", { sizeOption: undefined }],
    ["null reviewed size", { sizeOption: null }],
    ["malformed reviewed size", { sizeOption: { name: "Size" } }],
    ["blank reviewed size", { sizeOption: { name: "Size", value: " " } }],
    ["missing new price", { newValue: undefined }],
    ["negative new price", { newValue: "-1.00" }],
    ["numeric rather than canonical new price", { newValue: 40 }],
    ["noncanonical new price", { newValue: "40.0" }],
    ["missing modification marker", { modificationType: undefined }],
    ["inconsistent modification marker", { modificationType: "exact" }],
    ["non-price size edit", { field: "compareAtPrice", oldValue: "" }],
  ])("rejects %s without reading or writing Shopify", async (_, overrides) => {
    const result = await action(request([sizeEdit(SMALL, overrides)]));
    expect(result).toMatchObject({ successCount: 0, errorCount: 1, undoChanges: [] });
    expect(result.errors[0].errors[0]).toMatch(/Reload Bulk Editor/);
    expect(mocks.graphql).not.toHaveBeenCalled();
    expect(mocks.prisma.priceHistory.createMany.mock.calls[0][0].data).toHaveLength(1);
    expect(mocks.prisma.priceHistory.createMany.mock.calls[0][0].data[0].changeSource).toBe("bulk_edit_failed");
  });

  it("rejects a missing reviewed old price before mutation even if size membership matches", async () => {
    shopify({ nodes: [sizeLive()] });
    const result = await action(request([sizeEdit(SMALL, { oldValue: undefined })]));
    expect(result).toMatchObject({ successCount: 0, errorCount: 1, undoChanges: [] });
    expect(result.errors[0].errors[0]).toMatch(/unavailable.*Reload/);
    expect(writes()).toHaveLength(0);
  });

  it("retains ordinary exact-price behavior without requiring size context or canonical target formatting", async () => {
    shopify({ nodes: [live()] });
    const result = await action(request([edit("price", "45", "40")]));
    expect(result).toMatchObject({ successCount: 1, errorCount: 0 });
    expect(writes()[0][1].variables.variants).toEqual([{ id: SMALL, price: "40" }]);
  });
});
