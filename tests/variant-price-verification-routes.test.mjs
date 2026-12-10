import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  graphql: vi.fn(), authenticate: vi.fn(),
  prisma: {
    shopPlan: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    bulkEdit: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    priceHistory: { createMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("../app/shopify.server", () => ({ authenticate: { admin: mocks.authenticate } }));
vi.mock("../app/db.server", () => ({ default: mocks.prisma }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({ boundary: {} }));

import { action } from "../app/routes/app.bulk-edit.jsx";

const PRODUCT = "gid://shopify/Product/offline-price-readback";
const SELECTED = "gid://shopify/ProductVariant/offline-selected";
const OTHER = "gid://shopify/ProductVariant/offline-other";
const node = (id = SELECTED, price = "39.99", productId = PRODUCT) => ({
  id, price, product: { id: productId }, compareAtPrice: null,
  selectedOptions: [{ name: "Color", value: "Red" }, { name: "Size", value: "S" }],
});
const edit = (variantId = SELECTED, newValue = "39.99") => ({
  productId: PRODUCT, productTitle: "Offline Shirt", variantId, variantTitle: "Red / S",
  field: "price", oldValue: "45.00", newValue, modificationType: "by_size", sizeOption: { name: "Size", value: "S" },
});
const response = result => ({ json: async () => result });
const writes = () => mocks.graphql.mock.calls.filter(([query]) => /\bmutation\b/.test(query));
const reads = () => mocks.graphql.mock.calls.filter(([query]) => /\bquery\b/.test(query));
const history = () => mocks.prisma.priceHistory.createMany.mock.calls.flatMap(([options]) => options.data);
const request = changes => ({ request: new Request("https://offline.example/app/bulk-edit", {
  method: "POST", body: new URLSearchParams({ intent: "execute", changes: JSON.stringify(changes),
    selection: JSON.stringify({ version: 1, products: [{ id: PRODUCT, variantIds: [SELECTED, OTHER] }] }),
  }),
}) });

function shopify(savedResult, { readFailure = false } = {}) {
  mocks.graphql.mockImplementation(async (query, { variables } = {}) => {
    if (query.includes("query VariantPricesBefore")) {
      return response({ data: { nodes: variables.ids.map(id => node(id, "45.00")) } });
    }
    if (query.includes("mutation productVariantsBulkUpdate")) {
      // Shopify claims to have accepted precisely the requested prices. This
      // mutation echo is deliberately not authoritative for saved-state checks.
      return response({ data: { productVariantsBulkUpdate: {
        productVariants: variables.variants, userErrors: [],
      } } });
    }
    if (query.includes("query VerifyVariantPrices")) {
      if (readFailure) throw new Error("Offline read-back unavailable");
      return response(savedResult);
    }
    throw new Error(`Unexpected offline operation: ${query}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authenticate.mockResolvedValue({ admin: { graphql: mocks.graphql }, session: { shop: "offline.myshopify.com" } });
  mocks.prisma.shopPlan.findUnique.mockResolvedValue({ plan: "unlimited" });
  mocks.prisma.shopPlan.update.mockResolvedValue({});
  mocks.prisma.bulkEdit.create.mockResolvedValue({ id: "offline-price-readback-run" });
  mocks.prisma.bulkEdit.update.mockResolvedValue({ id: "offline-price-readback-run" });
  mocks.prisma.bulkEdit.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.$transaction.mockImplementation(callback => callback(mocks.prisma));
  mocks.prisma.priceHistory.createMany.mockResolvedValue({ count: 1 });
});

describe("execute by-size prices: unverified saved state (fully offline)", () => {
  it.each([
    ["missing nodes", { data: {} }],
    ["missing selected variant", { data: { nodes: [null] } }],
    ["unchanged price despite successful mutation echo", { data: { nodes: [node(SELECTED, "45.00")] } }],
    ["incorrect price", { data: { nodes: [node(SELECTED, "39.98")] } }],
    ["malformed price", { data: { nodes: [{ ...node(), price: null }] } }],
    ["unrelated variant", { data: { nodes: [node("gid://shopify/ProductVariant/unselected")] } }],
    ["wrong-owner variant", { data: { nodes: [node(SELECTED, "39.99", "gid://shopify/Product/another")] } }],
    ["GraphQL partial error", { errors: [{ message: "Offline denied" }], data: { nodes: [node()] } }],
  ])("does not count %s as saved or retry the mutation", async (_, savedResult) => {
    shopify(savedResult);
    const result = await action(request([edit()]));
    expect(result).toMatchObject({ successCount: 0, errorCount: 1 });
    expect(result.errors.flatMap(error => error.errors).join(" ")).toMatch(/saved state could not be verified.*saved by-size price/);
    expect(history()).toHaveLength(1);
    expect(history()[0]).toMatchObject({ variantId: SELECTED, oldPrice: "45.00", newPrice: "39.99", changeSource: "bulk_edit_unverified" });
    expect(writes()).toHaveLength(1);
    expect(reads()).toHaveLength(2);
    expect(mocks.graphql.mock.calls.map(([query]) => /query VariantPricesBefore/.test(query) ? "before"
      : /query VerifyVariantPrices/.test(query) ? "verify" : "mutation")).toEqual(["before", "mutation", "verify"]);
    expect(reads()[1][1]).toEqual({ variables: { ids: [SELECTED] } });
  });

  it("fails unverified after a read-back network failure, with exactly one mutation", async () => {
    shopify(undefined, { readFailure: true });
    const result = await action(request([edit()]));
    expect(result).toMatchObject({ successCount: 0, errorCount: 1 });
    expect(history()[0].changeSource).toBe("bulk_edit_unverified");
    expect(result.errors.flatMap(error => error.errors).join(" ")).toMatch(/saved prices could not be read/);
    expect(writes()).toHaveLength(1);
    expect(reads()).toHaveLength(2);
  });

  it("does not verify two swapped selected prices as successful", async () => {
    shopify({ data: { nodes: [node(OTHER, "39.99"), node(SELECTED, "49.99")] } });
    const result = await action(request([edit(), edit(OTHER, "49.99")]));
    expect(result).toMatchObject({ successCount: 0, errorCount: 2 });
    expect(history()).toHaveLength(2);
    expect(history().every(row => row.changeSource === "bulk_edit_unverified")).toBe(true);
    expect(writes()).toHaveLength(1);
    expect(reads()[1][1]).toEqual({ variables: { ids: [SELECTED, OTHER] } });
  });

  it("records success only after a fresh exact-ID price read-back matches", async () => {
    shopify({ data: { nodes: [node(OTHER, "049.9900"), node(SELECTED, "039.9900")] } });
    const result = await action(request([edit(), edit(OTHER, "49.99")]));
    expect(result).toMatchObject({ successCount: 2, errorCount: 0 });
    expect(history()).toHaveLength(2);
    expect(history().every(row => row.changeSource === "bulk_edit")).toBe(true);
    expect(writes()).toHaveLength(1);
    expect(reads()).toHaveLength(2);
  });
});
