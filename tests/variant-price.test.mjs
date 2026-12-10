import { describe, expect, it, vi } from "vitest";
import { preflightVariantPriceChanges } from "../app/lib/variant-price.server.js";

const productId = "gid://shopify/Product/offline-hoodie";
const node = (id, price = "45.00", compareAtPrice = null) => ({ id, product: { id: productId }, price, compareAtPrice });
const edit = (variantId = "selected", oldValue = "45", field = "price") => ({ variantId, field, oldValue, newValue: "40.00" });
const response = value => ({ json: async () => value });
function adminWith(nodes) {
  return { graphql: vi.fn(async (_, { variables }) => response({ data: {
    nodes: variables.ids.map(id => nodes.find(n => n.id === id) ?? null),
  } })) };
}

describe("selected-ID price preflight helper", () => {
  it("does no API work for unrelated fields", async () => {
    const admin = adminWith([]);
    await preflightVariantPriceChanges(admin, productId, [edit("selected", "a title", "variantTitle")]);
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it("deduplicates price/compare-at rows and chunks 501 selected IDs at 250", async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `selected-${i}`);
    const admin = adminWith(ids.map(id => node(id)));
    await preflightVariantPriceChanges(admin, productId, [
      ...ids.map(id => edit(id)), edit(ids[0], "", "compareAtPrice"),
    ]);
    expect(admin.graphql).toHaveBeenCalledTimes(3);
    expect(admin.graphql.mock.calls.map(([, opts]) => opts.variables.ids.length)).toEqual([250, 250, 1]);
    expect(admin.graphql.mock.calls.flatMap(([, opts]) => opts.variables.ids)).toEqual(ids);
    for (const [query, options] of admin.graphql.mock.calls) {
      expect(query).toMatch(/query VariantPricesBefore\(/);
      expect(query).not.toMatch(/mutation|variants\(/);
      expect(Object.keys(options.variables)).toEqual(["ids"]);
    }
  });

  it("fails closed if a later chunk is unavailable", async () => {
    const ids = Array.from({ length: 251 }, (_, i) => `selected-${i}`);
    const admin = adminWith(ids.slice(0, 250).map(id => node(id)));
    await expect(preflightVariantPriceChanges(admin, productId, ids.map(id => edit(id))))
      .rejects.toThrow(/missing.*Reload/);
    expect(admin.graphql).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["45.00", "045.0000"], ["0.00", 0], ["9007199254740993.00", "9007199254740993"],
  ])("accepts numeric equality without format/precision mistakes: %j and %j", async (current, oldValue) => {
    await expect(preflightVariantPriceChanges(adminWith([node("selected", current)]), productId, [edit("selected", oldValue)]))
      .resolves.toBeUndefined();
  });

  it("does not round distinct large decimal prices into equality", async () => {
    await expect(preflightVariantPriceChanges(adminWith([node("selected", "9007199254740993.01")]), productId,
      [edit("selected", "9007199254740993.00")])).rejects.toThrow(/price changed/);
  });

  it.each([
    ["missing data", {}],
    ["missing nodes", { data: {} }],
    ["short nodes", { data: { nodes: [] } }],
    ["null node", { data: { nodes: [null] } }],
    ["unexpected sibling", { data: { nodes: [node("excluded")] } }],
    ["GraphQL error alongside valid data", { errors: [{ message: "denied" }], data: { nodes: [node("selected")] } }],
  ])("fails closed on %s", async (_, result) => {
    const admin = { graphql: vi.fn(async () => response(result)) };
    await expect(preflightVariantPriceChanges(admin, productId, [edit()])).rejects.toThrow(/Reload Bulk Editor/);
  });

  it("fails closed on repeated IDs rather than accepting one missing selected ID", async () => {
    const admin = { graphql: vi.fn(async () => response({ data: { nodes: [node("selected"), node("selected")] } })) };
    await expect(preflightVariantPriceChanges(admin, productId, [edit(), edit("other-selected")])).rejects.toThrow(/missing.*Reload/);
  });

  it("uses returned IDs rather than relying on node order", async () => {
    const admin = { graphql: vi.fn(async () => response({ data: { nodes: [node("b", "50.00"), node("a")] } })) };
    await expect(preflightVariantPriceChanges(admin, productId, [edit("a"), edit("b", "50")])).resolves.toBeUndefined();
  });

  it.each(["", null, undefined, "not a price", "45oops", "Infinity", -1, false, {}])("rejects invalid reviewed price %j", async oldValue => {
    await expect(preflightVariantPriceChanges(adminWith([node("selected")]), productId, [{ ...edit(), oldValue }]))
      .rejects.toThrow(/Reload Bulk Editor/);
  });

  it("does not interpret missing compare-at property as a real blank value", async () => {
    const current = node("selected");
    delete current.compareAtPrice;
    await expect(preflightVariantPriceChanges(adminWith([current]), productId, [edit("selected", "", "compareAtPrice")]))
      .rejects.toThrow(/unavailable.*Reload/);
  });
});

const sizeEdit = (overrides = {}) => ({
  ...edit(), modificationType: "by_size", sizeOption: { name: "Size", value: "S" }, ...overrides,
});
const sizedNode = (options = [{ name: "Color", value: "Red" }, { name: "Size", value: "S" }]) => ({
  ...node("selected"), selectedOptions: options,
});

describe("reviewed by-size price preflight", () => {
  it("reads selectedOptions in the existing selected-ID price query", async () => {
    const admin = adminWith([sizedNode()]);
    await preflightVariantPriceChanges(admin, productId, [sizeEdit()]);
    expect(admin.graphql).toHaveBeenCalledTimes(1);
    expect(admin.graphql.mock.calls[0][0]).toMatch(/selectedOptions\s*\{\s*name\s+value\s*\}/);
    expect(admin.graphql.mock.calls[0][1].variables).toEqual({ ids: ["selected"] });
  });

  it("accepts exact trimmed case-insensitive size membership regardless of color or option order", async () => {
    const admin = adminWith([
      sizedNode([{ name: "Color", value: "Red" }, { name: " SIZE ", value: " s " }]),
      { ...node("blue"), selectedOptions: [{ name: "size", value: "S" }, { name: "Color", value: "Blue" }] },
    ]);
    await expect(preflightVariantPriceChanges(admin, productId, [
      sizeEdit({ sizeOption: { name: " size ", value: " s " } }), sizeEdit({ variantId: "blue" }),
    ])).resolves.toBeUndefined();
    expect(admin.graphql.mock.calls[0][1].variables).toEqual({ ids: ["selected", "blue"] });
  });

  it.each(["0.00", "0.01", "123.45", "9007199254740993.01"])("accepts canonical price %j without Number coercion", async newValue => {
    await expect(preflightVariantPriceChanges(adminWith([sizedNode()]), productId, [sizeEdit({ newValue })]))
      .resolves.toBeUndefined();
  });

  it.each([
    undefined, null, "", " ", 40, 0, false, {}, [], "40", "40.0", "40.000", ".50", "00.00", "040.00",
    "-1.00", "-0.00", "+40.00", "4e1", "Infinity", "NaN", "$40.00", "1,000.00", "40.00oops", " 40.00", "40.00 ", "40.00\n",
  ].map(newValue => ({ newValue })))("rejects malformed or noncanonical target price %j before reading Shopify", async ({ newValue }) => {
    const admin = adminWith([sizedNode()]);
    await expect(preflightVariantPriceChanges(admin, productId, [sizeEdit({ newValue })]))
      .rejects.toThrow(/canonical 0\.00.*Reload/);
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it.each([
    undefined, null, "Size/S", [], {}, { name: "Size" }, { value: "S" },
    { name: " ", value: "S" }, { name: "Size", value: " " },
    { name: 1, value: "S" }, { name: "Size", value: 1 },
  ].map(sizeOption => ({ sizeOption })))("rejects missing or malformed reviewed size context %j before reading Shopify", async ({ sizeOption }) => {
    const admin = adminWith([sizedNode()]);
    await expect(preflightVariantPriceChanges(admin, productId, [sizeEdit({ sizeOption })]))
      .rejects.toThrow(/size option data.*Reload/);
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it("rejects a by-size row with the size context property absent", async () => {
    const change = sizeEdit();
    delete change.sizeOption;
    const admin = adminWith([sizedNode()]);
    await expect(preflightVariantPriceChanges(admin, productId, [change])).rejects.toThrow(/size option data.*Reload/);
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it.each([
    { modificationType: "exact" }, { modificationType: undefined }, { modificationType: "BY_SIZE" },
    { field: "compareAtPrice" }, { field: "sku" }, { modificationType: "exact", sizeOption: null },
  ])("rejects inconsistent size marker/field %j before reading Shopify", async overrides => {
    const admin = adminWith([sizedNode()]);
    await expect(preflightVariantPriceChanges(admin, productId, [sizeEdit(overrides)]))
      .rejects.toThrow(/context is inconsistent.*Reload/);
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it.each([
    undefined, null, {}, "Size/S", [], [null], [{ name: "Size" }], [{ name: "Size", value: " " }],
    [{ name: 123, value: "S" }], [{ name: "Size", value: "S" }, { name: "Color", value: null }],
  ].map(selectedOptions => ({ selectedOptions })))("fails closed on missing or malformed live selectedOptions %j", async ({ selectedOptions }) => {
    await expect(preflightVariantPriceChanges(adminWith([{ ...node("selected"), selectedOptions }]), productId, [sizeEdit()]))
      .rejects.toThrow(/size option data.*Reload/);
  });

  it.each([
    [{ name: "Size", value: "S" }, { name: " size ", value: "s" }],
    [{ name: "Size", value: "S" }, { name: "Size", value: "M" }],
    [{ name: "Size", value: "S" }, { name: "Color", value: "Red" }, { name: " COLOR ", value: "Blue" }],
  ].map(selectedOptions => ({ selectedOptions })))("rejects ambiguous duplicate normalized option names %j", async ({ selectedOptions }) => {
    await expect(preflightVariantPriceChanges(adminWith([sizedNode(selectedOptions)]), productId, [sizeEdit()]))
      .rejects.toThrow(/ambiguous.*Reload/);
  });

  it.each([
    [{ name: "Size", value: "XS" }], [{ name: "Size", value: "S/M" }], [{ name: "Size", value: "M" }],
    [{ name: "Shirt Size", value: "S" }], [{ name: "Fit", value: "S" }],
    [{ name: "Color", value: "S" }], [{ name: "Size", value: "Red" }, { name: "Color", value: "S" }],
  ].map(selectedOptions => ({ selectedOptions })))("rejects renamed, substring-only, or reordered changed size membership %j", async ({ selectedOptions }) => {
    await expect(preflightVariantPriceChanges(adminWith([sizedNode(selectedOptions)]), productId, [sizeEdit()]))
      .rejects.toThrow(/size option changed.*Reload/);
  });

  it("still rejects stale reviewed prices when live size membership matches", async () => {
    await expect(preflightVariantPriceChanges(adminWith([{ ...sizedNode(), price: "46.00" }]), productId, [sizeEdit()]))
      .rejects.toThrow(/price changed.*Reload/);
  });

  it("requires valid reviewed and live prices even with matching sizes", async () => {
    for (const invalid of [undefined, null, "", "45oops", -1]) {
      await expect(preflightVariantPriceChanges(adminWith([sizedNode()]), productId, [sizeEdit({ oldValue: invalid })]))
        .rejects.toThrow(/Reload Bulk Editor/);
      await expect(preflightVariantPriceChanges(adminWith([{ ...sizedNode(), price: invalid }]), productId, [sizeEdit()]))
        .rejects.toThrow(/Reload Bulk Editor/);
    }
  });

  it("does not add size validation or target amount restrictions to regular edits", async () => {
    const admin = adminWith([{ ...node("selected"), selectedOptions: [{ name: null }] }]);
    await expect(preflightVariantPriceChanges(admin, productId, [
      { ...edit(), modificationType: "exact", newValue: "40" }, edit("selected", "", "compareAtPrice"),
    ])).resolves.toBeUndefined();
    expect(admin.graphql).toHaveBeenCalledTimes(1);
  });
});
