import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { decodeVariantTitle, encodeVariantTitle } from "../app/lib/variant-title.js";
import { decodeInventoryValue, encodeInventoryValue } from "../app/lib/variant-inventory.js";

const mocks = vi.hoisted(() => ({
  admin: { graphql: vi.fn() },
  authenticate: vi.fn(),
  prisma: {
    shopPlan: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    bulkEdit: { create: vi.fn(), update: vi.fn(), findFirst: vi.fn() },
    priceHistory: { createMany: vi.fn(), findMany: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(),
  },
  render: false,
  hookIndex: 0,
  step: 2,
  excluded: new Set(),
  loader: null,
  mods: null,
  mod: { id: 1, field: "variantTitle", type: "find_replace", value: "15", value2: "20", caseInsensitive: true },
}));

vi.mock("../app/shopify.server", () => ({ authenticate: { admin: mocks.authenticate } }));
vi.mock("../app/db.server", () => ({ default: mocks.prisma }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({ boundary: {} }));
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => ({ toast: { show: vi.fn() } }) }));
vi.mock("react-router", async (importOriginal) => ({
  ...await importOriginal(),
  useLoaderData: () => mocks.loader,
  useFetcher: () => ({ state: "idle", data: null, submit: vi.fn(), load: vi.fn() }),
  useNavigate: () => vi.fn(),
  useRevalidator: () => ({state: "idle", revalidate: vi.fn()}),
  useLocation: () => ({ key: "test" }),
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useState(initial) {
      if (!mocks.render) return actual.useState(initial);
      const index = mocks.hookIndex++;
      if (index === 4) initial = mocks.step;
      if (index === 6) initial = new Set(["p1"]);
      if (index === 7) initial = new Set(["v15"]);
      if (initial?.name === "initialLockedSelection") initial = {
        selected: mocks.loader.products, excluded: mocks.excluded, count: 1, rules: [],
        scope: { version: 1, products: [{ id: "p1", variantIds: ["v15"] }] },
      };
      if (index === 14) initial = mocks.mods || [mocks.mod];
      return actual.useState(initial);
    },
  };
});

import BulkEdit, { action as bulkAction } from "../app/routes/app.bulk-edit.jsx";
import { action as historyAction } from "../app/routes/app.history.jsx";

const variant = (id, title) => ({
  id, title, product: { id: "p1" }, selectedOptions: [{ name: "Size", value: title }], price: "20.00",
  inventoryItem: { id: `item-${id}`, tracked: true, unitCost: { amount: "2.00", currencyCode: "USD" }, measurement: { weight: { value: 1.25, unit: "KILOGRAMS" } } },
});
const original = variant("v15", "15 oz");
const sibling = variant("v11", "11 oz");
const changed = variant("v15", "20 oz");
const change = {
  productId: "p1", productTitle: "Mug", variantId: "v15", variantTitle: "15 oz",
  field: "variantTitle", oldValue: "15 oz", newValue: "20 oz", modificationType: "find_replace",
};
const response = (value) => ({ json: async () => value });

function request(intent, payload) {
  return { request: new Request("https://app.example/app/bulk-edit", {
    method: "POST", body: new URLSearchParams({ intent, ...(intent === "execute" ? { selection: JSON.stringify({version: 1, products: [{id: "p1", variantIds: ["v15"]}]}) } : {}), ...payload }),
  }) };
}

function mockShopify({ current = [original, sibling], saved = [changed], userErrors = [], topErrors = null } = {}) {
  mocks.admin.graphql.mockImplementation(async (query, { variables } = {}) => {
    if (query.includes("VariantTitleOptions")) return response({ data: { product: { variants: {
      nodes: current, pageInfo: { hasNextPage: false, endCursor: null },
    } } } });
    if (query.includes("VerifyVariantTitles")) return response({ data: { nodes: saved } });
    if (query.includes("VariantInventoryBefore")) return response({ data: { nodes: current.filter(node => variables.ids.includes(node.id)) } });
    if (query.includes("VerifyVariantInventory")) return response({ data: { nodes: saved.filter(node => variables.ids.includes(node.id)) } });
    if (query.includes("mutation productVariantsBulkUpdate")) return response(topErrors ? { errors: topErrors } : {
      data: { productVariantsBulkUpdate: { productVariants: saved, userErrors } },
    });
    throw new Error(`Unexpected query ${query}`);
  });
}

function mutations() {
  return mocks.admin.graphql.mock.calls.filter(([query]) => query.includes("mutation"));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.render = false;
  mocks.hookIndex = 0;
  mocks.step = 2;
  mocks.excluded = new Set(["v11"]);
  mocks.mods = null;
  mocks.mod = { id: 1, field: "variantTitle", type: "find_replace", value: "15", value2: "20", caseInsensitive: true };
  mocks.authenticate.mockResolvedValue({ admin: mocks.admin, session: { shop: "test.myshopify.com" } });
  mocks.prisma.shopPlan.findUnique.mockResolvedValue({ plan: "unlimited" });
  mocks.prisma.bulkEdit.create.mockResolvedValue({ id: "run1" });
  mocks.prisma.bulkEdit.update.mockResolvedValue({ id: "run1" });
  mocks.prisma.bulkEdit.findFirst.mockResolvedValue({ id: "run1", status: "completed" });
  mocks.prisma.$transaction.mockImplementation(callback => callback(mocks.prisma));
  mocks.prisma.priceHistory.createMany.mockResolvedValue({ count: 1 });
  mocks.prisma.priceHistory.findMany.mockResolvedValue([]);
  mocks.loader = {
    products: [{ id: "p1", title: "Mug", variants: { edges: [original, sibling].map(node => ({ node })) } }],
    vendors: [], productTypes: [], allTags: [], collections: [], recentEdits: [], metafieldDefinitions: [],
    currentPlan: "unlimited", productsPerEdit: 999, monthlyEdits: 0, hasNextPage: false,
  };
  mockShopify();
  global.React = React;
});

describe("actual Bulk Edit UI", () => {
  it("renders Variant Title as an editable Variant Fields dropdown option, not only a filter", () => {
    mocks.render = true;
    const html = renderToStaticMarkup(React.createElement(BulkEdit));
    expect(html).toContain('<optgroup label="Variant Fields"><option value="variantTitle" selected="">Variant Title</option>');
    expect(html).toContain("Search/Replace");
    expect(html).toContain("This changes only selected variants");
    expect(html).toContain("15 oz");
    expect(html).toContain("20 oz");
    expect(html).not.toContain("11 oz");
  });

  it("review shows only the included variant and its exact before/after title", () => {
    mocks.render = true;
    mocks.step = 3;
    const html = renderToStaticMarkup(React.createElement(BulkEdit));
    expect(html).toContain("All Changes (1)");
    expect(html).toContain("15 oz");
    expect(html).toContain("20 oz");
    expect(html).not.toContain("11 oz");
  });
});

describe("actual Bulk Edit action", () => {
  it.each([
    ["old tab without reviewed IDs", {selection: ""}],
    ["malformed manifest", {selection: "{"}],
    ["variant outside the selection", {changes: JSON.stringify([{...change, variantId: "v11"}])}],
    ["product outside the selection", {changes: JSON.stringify([{...change, productId: "p2"}])}],
  ])("rejects %s before any Shopify write or history record", async (_, override) => {
    const result = await bulkAction(request("execute", {changes: JSON.stringify([change]), ...override}));
    expect(result).toMatchObject({success: false, successCount: 0, errorCount: 1});
    expect(result.errors[0].errors[0]).toContain("Nothing was applied");
    expect(mocks.admin.graphql).not.toHaveBeenCalled();
    expect(mocks.prisma.bulkEdit.create).not.toHaveBeenCalled();
  });

  it("writes only the requested variant via optionValues, verifies the saved title and stores exact undo data", async () => {
    const result = await bulkAction(request("execute", { changes: JSON.stringify([change]), editName: "Title edit" }));
    expect(result).toMatchObject({ successCount: 1, errorCount: 0 });
    expect(mutations()).toHaveLength(1);
    expect(mutations()[0][1].variables).toEqual({ productId: "p1", variants: [
      { id: "v15", optionValues: [{ optionName: "Size", name: "20 oz" }] },
    ] });
    expect(mocks.admin.graphql.mock.calls.some(([query]) => query.includes("VerifyVariantTitles"))).toBe(true);
    const history = mocks.prisma.priceHistory.createMany.mock.calls[0][0].data[0];
    expect(history.changeType).toBe("variantTitle");
    expect(decodeVariantTitle(history.oldPrice)).toEqual({ title: original.title, selectedOptions: original.selectedOptions });
    expect(decodeVariantTitle(history.newPrice)).toEqual({ title: changed.title, selectedOptions: changed.selectedOptions });
    expect(result.undoChanges[0]).toMatchObject({ field: "variantTitle", oldValue: history.oldPrice, newValue: history.newPrice });
  });

  it("does not write any field on a product when its title would duplicate an unselected sibling", async () => {
    const result = await bulkAction(request("execute", { changes: JSON.stringify([
      { ...change, newValue: "11 oz" }, { ...change, variantId: null, field: "title", oldValue: "Mug", newValue: "Cup" },
    ]) }));
    expect(result).toMatchObject({ successCount: 0, errorCount: 2, undoChanges: [] });
    expect(result.errors[0].errors[0]).toMatch(/duplicate/i);
    expect(mutations()).toHaveLength(0);
  });

  it.each([
    { label: "Shopify user errors", userErrors: [{ message: "Option value is invalid" }] },
    { label: "top-level GraphQL errors", topErrors: [{ message: "Access denied" }] },
  ])("does not count $label as a successful title edit", async (options) => {
    mockShopify(options);
    const result = await bulkAction(request("execute", { changes: JSON.stringify([change]) }));
    expect(result).toMatchObject({ successCount: 0, errorCount: 1, undoChanges: [] });
    expect(mocks.prisma.priceHistory.createMany.mock.calls[0][0].data[0].changeSource).toBe("bulk_edit_failed");
  });

  it.each(["mismatched saved state", "verification network failure"])("preserves exact undo snapshots after %s without claiming saved success", async (scenario) => {
    mockShopify({ saved: [original] });
    if (scenario === "verification network failure") {
      const originalImplementation = mocks.admin.graphql.getMockImplementation();
      mocks.admin.graphql.mockImplementation((query, options) => {
        if (query.includes("VerifyVariantTitles")) throw new Error("Network unavailable");
        return originalImplementation(query, options);
      });
    }
    const result = await bulkAction(request("execute", { changes: JSON.stringify([change]) }));
    expect(result).toMatchObject({ successCount: 0, errorCount: 1 });
    expect(result.errors[0].errors[0]).toContain("Undo data has been preserved");
    const history = mocks.prisma.priceHistory.createMany.mock.calls[0][0].data[0];
    expect(history.changeSource).toBe("bulk_edit_unverified");
    expect(decodeVariantTitle(history.oldPrice).selectedOptions).toEqual(original.selectedOptions);
    expect(decodeVariantTitle(history.newPrice).selectedOptions).toEqual(changed.selectedOptions);
    expect(result.undoChanges).toHaveLength(1);
    expect(result.undoChanges[0].oldValue).toBe(history.oldPrice);
  });

  it("immediate undo restores the exact original option snapshot and verifies it", async () => {
    mockShopify({ current: [changed, sibling], saved: [original] });
    const undoChange = { ...change, oldValue: encodeVariantTitle(original.title, original.selectedOptions), newValue: encodeVariantTitle(changed.title, changed.selectedOptions) };
    const result = await bulkAction(request("revert", { changes: JSON.stringify([undoChange]) }));
    expect(result).toMatchObject({ success: true, reverted: true, successCount: 1, errorCount: 0 });
    expect(mutations()[0][1].variables.variants).toEqual([{ id: "v15", optionValues: [{ optionName: "Size", name: "15 oz" }] }]);
  });

  it("reports immediate undo errors instead of false success", async () => {
    mockShopify({ current: [changed, sibling], userErrors: [{ message: "Cannot restore option" }] });
    const result = await bulkAction(request("revert", { changes: JSON.stringify([change]) }));
    expect(result).toMatchObject({ success: false, reverted: true, successCount: 0, errorCount: 1 });
    expect(result.errors[0].errors[0]).toContain("Cannot restore");
  });
});

describe("actual History undo action", () => {
  function historyRecord() {
    return { productId: "p1", variantId: "v15", productTitle: "Mug", variantTitle: "15 oz", changeType: "variantTitle", bulkEditName: "Title edit",
      oldPrice: encodeVariantTitle(original.title, original.selectedOptions), newPrice: encodeVariantTitle(changed.title, changed.selectedOptions),
    };
  }

  it("restores titles through optionValues, checks the saved state and preserves readable lossless snapshots", async () => {
    mockShopify({ current: [changed, sibling], saved: [original] });
    mocks.prisma.priceHistory.findMany.mockResolvedValue([historyRecord()]);
    const result = await historyAction(request("revert_run", { bulkEditId: "run1" }));
    expect(result).toMatchObject({ success: true, successCount: 1, errorCount: 0 });
    expect(mutations()[0][1].variables.variants).toEqual([{ id: "v15", optionValues: [{ optionName: "Size", name: "15 oz" }] }]);
    expect(mocks.prisma.priceHistory.findMany.mock.calls[0][0].where.shop).toBe("test.myshopify.com");
    expect(mocks.prisma.priceHistory.create).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite a title changed since the original edit or record a false undo", async () => {
    mockShopify({ current: [variant("v15", "30 oz"), sibling] });
    mocks.prisma.priceHistory.findMany.mockResolvedValue([historyRecord()]);
    const result = await historyAction(request("revert_run", { bulkEditId: "run1" }));
    expect(result).toMatchObject({ success: false, successCount: 0, errorCount: 1 });
    expect(result.errors.join(" ")).toContain("changed since");
    expect(mutations()).toHaveLength(0);
    expect(mocks.prisma.priceHistory.create).not.toHaveBeenCalled();
  });
});

describe("actual filtered-variant cost and weight editing", () => {
  const inventoryEdit = (field, oldValue, newValue) => ({ ...change, field, oldValue, newValue, modificationType: "exact" });
  function savedInventory(cost = "5.75", value = 12.5, unit = "GRAMS") {
    return { ...original, inventoryItem: { ...original.inventoryItem, unitCost: { amount: cost, currencyCode: "USD" }, measurement: { weight: { value, unit } } } };
  }

  it("renders all requested fields and the four weight-unit choices in the actual editor", () => {
    mocks.render = true;
    mocks.mod = { id: 1, field: "weightUnit", type: "set", value: "GRAMS" };
    const html = renderToStaticMarkup(React.createElement(BulkEdit));
    expect(html).toContain('<option value="cost">Cost per item</option>');
    expect(html).toContain('<option value="weight">Weight</option>');
    expect(html).toContain('<option value="weightUnit" selected="">Weight Unit</option>');
    for (const label of ["g (grams)", "kg (kilograms)", "oz (ounces)", "lb (pounds)"]) expect(html).toContain(label);
    expect(html).toContain("Only selected variants are updated");
    expect(html).not.toContain("11 oz");
  });

  it("previews and reviews cost, numeric weight and unit for only the matching included variant", () => {
    mocks.render = true;
    mocks.step = 3;
    mocks.mods = [
      { id: 1, field: "cost", type: "exact", value: "5.75" },
      { id: 2, field: "weight", type: "exact", value: "12.5" },
      { id: 3, field: "weightUnit", type: "set", value: "GRAMS" },
    ];
    const html = renderToStaticMarkup(React.createElement(BulkEdit));
    expect(html).toContain("All Changes (3)");
    expect(html).toContain("1.25 kg");
    expect(html).toContain("12.5 g");
    expect(html).toContain("$5.75");
    expect(html).not.toContain("11 oz");
    expect(html).not.toContain("NaN");
  });

  it("does not skip changing a blank cost to zero and displays it as not set beforehand", () => {
    mocks.render = true;
    mocks.step = 3;
    mocks.mod = { id: 1, field: "cost", type: "exact", value: "0" };
    mocks.loader.products[0].variants.edges[0].node = { ...original, inventoryItem: { ...original.inventoryItem, unitCost: null } };
    const html = renderToStaticMarkup(React.createElement(BulkEdit));
    expect(html).toContain("All Changes (1)");
    expect(html).toContain("(not set)");
    expect(html).toContain("$0.00");
    expect(html).not.toContain("NaN");
  });

  it("sends cost, numeric weight, unit and tracking together without changing an excluded sibling", async () => {
    const saved = savedInventory();
    mockShopify({ current: [original, sibling], saved: [saved] });
    const result = await bulkAction(request("execute", { changes: JSON.stringify([
      inventoryEdit("cost", "2.00", "5.75"), inventoryEdit("weight", "1.25", "12.5"),
      inventoryEdit("weightUnit", "KILOGRAMS", "GRAMS"), inventoryEdit("tracked", "true", "false"),
    ]) }));
    expect(result).toMatchObject({ successCount: 4, errorCount: 0 });
    expect(mutations()).toHaveLength(1);
    expect(mutations()[0][1].variables.variants).toEqual([{ id: "v15", inventoryItem: {
      cost: "5.75", measurement: { weight: { value: 12.5, unit: "GRAMS" } }, tracked: false,
    } }]);
    const records = mocks.prisma.priceHistory.createMany.mock.calls[0][0].data;
    for (const record of records.filter(record => record.changeType !== "tracked")) {
      expect(decodeInventoryValue(record.oldPrice)).not.toBeNull();
      expect(decodeInventoryValue(record.newPrice)).not.toBeNull();
    }
    expect(result.undoChanges).toHaveLength(4);
  });

  it("numeric weight alone preserves kg instead of forcing pounds", async () => {
    mockShopify({ saved: [savedInventory("2.00", 8, "KILOGRAMS")] });
    const result = await bulkAction(request("execute", { changes: JSON.stringify([inventoryEdit("weight", "1.25", "8")]) }));
    expect(result).toMatchObject({ successCount: 1, errorCount: 0 });
    expect(mutations()[0][1].variables.variants[0].inventoryItem).toEqual({ measurement: { weight: { value: 8, unit: "KILOGRAMS" } } });
  });

  it("weight unit alone preserves the number, without converting or touching cost", async () => {
    mockShopify({ saved: [savedInventory("2.00", 1.25, "OUNCES")] });
    const result = await bulkAction(request("execute", { changes: JSON.stringify([inventoryEdit("weightUnit", "KILOGRAMS", "OUNCES")]) }));
    expect(result).toMatchObject({ successCount: 1, errorCount: 0 });
    expect(mutations()[0][1].variables.variants[0].inventoryItem).toEqual({ measurement: { weight: { value: 1.25, unit: "OUNCES" } } });
  });

  it("cost-only adds a previously empty cost including zero without touching weight", async () => {
    const current = { ...original, inventoryItem: { ...original.inventoryItem, unitCost: null } };
    mockShopify({ current: [current, sibling], saved: [savedInventory("0.00", 1.25, "KILOGRAMS")] });
    const result = await bulkAction(request("execute", { changes: JSON.stringify([inventoryEdit("cost", "", "0")]) }));
    expect(result).toMatchObject({ successCount: 1, errorCount: 0 });
    expect(mutations()[0][1].variables.variants[0].inventoryItem).toEqual({ cost: "0" });
    expect(decodeInventoryValue(result.undoChanges[0].oldValue).value).toBeNull();
  });

  it("immediate undo restores exact original cost, number and unit in a single variant input", async () => {
    const current = savedInventory();
    mockShopify({ current: [current, sibling], saved: [original] });
    const undoChanges = [
      inventoryEdit("cost", encodeInventoryValue("cost", "2.00"), encodeInventoryValue("cost", "5.75")),
      inventoryEdit("weight", encodeInventoryValue("weight", 1.25, "KILOGRAMS"), encodeInventoryValue("weight", 12.5, "GRAMS")),
      inventoryEdit("weightUnit", encodeInventoryValue("weightUnit", 1.25, "KILOGRAMS"), encodeInventoryValue("weightUnit", 12.5, "GRAMS")),
    ];
    const result = await bulkAction(request("revert", { changes: JSON.stringify(undoChanges) }));
    expect(result).toMatchObject({ success: true, successCount: 3, errorCount: 0 });
    expect(mutations()[0][1].variables.variants).toEqual([{ id: "v15", inventoryItem: {
      cost: "2.00", measurement: { weight: { value: 1.25, unit: "KILOGRAMS" } },
    } }]);
  });

  it("History undo restores original cost and full weight snapshots, not a top-level variant weight", async () => {
    mockShopify({ current: [savedInventory(), sibling], saved: [original] });
    mocks.prisma.priceHistory.findMany.mockResolvedValue([
      { ...change, changeType: "weightUnit", oldPrice: encodeInventoryValue("weightUnit", 1.25, "KILOGRAMS"), newPrice: encodeInventoryValue("weightUnit", 12.5, "GRAMS") },
      { ...change, changeType: "weight", oldPrice: encodeInventoryValue("weight", 1.25, "KILOGRAMS"), newPrice: encodeInventoryValue("weight", 12.5, "GRAMS") },
      { ...change, changeType: "cost", oldPrice: encodeInventoryValue("cost", "2.00"), newPrice: encodeInventoryValue("cost", "5.75") },
    ]);
    const result = await historyAction(request("revert_run", { bulkEditId: "run1" }));
    expect(result).toMatchObject({ success: true, successCount: 3, errorCount: 0 });
    expect(mutations()[0][1].variables.variants).toEqual([{ id: "v15", inventoryItem: {
      measurement: { weight: { value: 1.25, unit: "KILOGRAMS" } }, cost: "2.00",
    } }]);
  });

  it("can add an initial weight with an explicit unit, then undo back to an unset weight", async () => {
    const blank = { ...original, inventoryItem: { ...original.inventoryItem, measurement: { weight: null } } };
    const saved = savedInventory("2.00", 0, "GRAMS");
    mockShopify({ current: [blank, sibling], saved: [saved] });
    const result = await bulkAction(request("execute", { changes: JSON.stringify([
      inventoryEdit("weight", "", "0"), inventoryEdit("weightUnit", "", "GRAMS"),
    ]) }));
    expect(result).toMatchObject({ successCount: 2, errorCount: 0 });
    expect(mutations()[0][1].variables.variants[0].inventoryItem.measurement.weight).toEqual({ value: 0, unit: "GRAMS" });
    mockShopify({ current: [saved, sibling], saved: [blank] });
    const undone = await bulkAction(request("revert", { changes: JSON.stringify(result.undoChanges) }));
    expect(undone).toMatchObject({ success: true, successCount: 2, errorCount: 0 });
    expect(mutations().at(-1)[1].variables.variants[0].inventoryItem.measurement.weight).toBeNull();
  });

  it("reviews an initial zero weight plus explicit unit without skipping the numeric field", () => {
    mocks.render = true;
    mocks.step = 3;
    mocks.mods = [{ id: 1, field: "weight", type: "exact", value: "0" }, { id: 2, field: "weightUnit", type: "set", value: "GRAMS" }];
    mocks.loader.products[0].variants.edges[0].node = { ...original, inventoryItem: { ...original.inventoryItem, measurement: { weight: null } } };
    const html = renderToStaticMarkup(React.createElement(BulkEdit));
    expect(html).toContain("All Changes (2)");
    expect(html).toContain("0 g");
    expect(html).toContain("(not set)");
    expect(html).not.toContain("Check cost / weight changes");
  });

  it("rejects stale cost before applying any other product fields", async () => {
    const result = await bulkAction(request("execute", { changes: JSON.stringify([
      inventoryEdit("cost", "1.00", "5"), { ...change, variantId: null, field: "title", oldValue: "Mug", newValue: "Cup" },
    ]) }));
    expect(result).toMatchObject({ successCount: 0, errorCount: 2 });
    expect(result.errors[0].errors[0]).toContain("cost changed");
    expect(mutations()).toHaveLength(0);
  });
});
