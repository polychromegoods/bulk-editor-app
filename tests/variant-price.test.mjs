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
