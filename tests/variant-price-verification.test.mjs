import { describe, expect, it, vi } from "vitest";
import { verifyVariantPriceChanges } from "../app/lib/variant-price.server.js";

const PRODUCT = "gid://shopify/Product/offline";
const edit = (variantId = "selected", newValue = "39.99", overrides = {}) => ({
  productId: PRODUCT, variantId, field: "price", modificationType: "by_size",
  oldValue: "45.00", newValue, sizeOption: { name: "Size", value: "S" }, ...overrides,
});
const node = (id = "selected", price = "39.99", productId = PRODUCT) => ({ id, price, product: { id: productId } });
const response = result => ({ json: async () => result });
const resultAdmin = result => ({ graphql: vi.fn(async () => response(result)) });
const adminWith = nodes => ({ graphql: vi.fn(async (_, { variables }) => response({ data: {
  nodes: variables.ids.map(id => nodes.find(variant => variant.id === id) ?? null),
} })) });

describe("saved by-size prices: fresh exact-variant read-back", () => {
  it("does no API work for empty, ordinary price, compare-at, or unrelated edits", async () => {
    const admin = adminWith([]);
    await verifyVariantPriceChanges(admin, PRODUCT, []);
    await verifyVariantPriceChanges(admin, PRODUCT, [
      edit("ordinary", "40", { modificationType: "exact" }),
      edit("percentage", "41", { modificationType: "percentage_increase" }),
      edit("compare", "50", { field: "compareAtPrice", modificationType: "exact" }),
      edit("title", "A title", { field: "variantTitle", modificationType: "exact" }),
    ]);
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it("only reads IDs with by-size price rows, ignoring other selected variant fields", async () => {
    const admin = adminWith([node()]);
    await verifyVariantPriceChanges(admin, PRODUCT, [edit(),
      edit("ordinary", "40", { modificationType: "exact" }),
      edit("compare", "50", { field: "compareAtPrice", modificationType: "exact" }),
      edit("title", "A title", { field: "variantTitle", modificationType: "exact" }),
    ]);
    expect(admin.graphql).toHaveBeenCalledTimes(1);
    const [query, options] = admin.graphql.mock.calls[0];
    expect(query).toContain("query VerifyVariantPrices");
    expect(query).toContain("nodes(ids: $ids)");
    expect(query).toMatch(/id\s+product\s*\{\s*id\s*\}\s+price/);
    expect(query).not.toMatch(/mutation|\bvariants\s*\(/);
    expect(options).toEqual({ variables: { ids: ["selected"] } });
  });

  it("matches each returned ID to its own price regardless of response order", async () => {
    const admin = resultAdmin({ data: { nodes: [node("b", "50.00"), node("a", "0.00")] } });
    await expect(verifyVariantPriceChanges(admin, PRODUCT, [edit("a", "0.00"), edit("b", "50.00")]))
      .resolves.toBeUndefined();
  });

  it("rejects swapped prices even when all requested prices occur in the response", async () => {
    const admin = resultAdmin({ data: { nodes: [node("b", "10.00"), node("a", "20.00")] } });
    await expect(verifyVariantPriceChanges(admin, PRODUCT, [edit("a", "10.00"), edit("b", "20.00")]))
      .rejects.toThrow(/saved by-size price.*does not match/);
    expect(admin.graphql).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["0.00", "0"], ["39.99", "039.9900"], ["9007199254740993.01", "9007199254740993.0100"],
  ])("accepts exact decimal equality without rounding: %s and %s", async (expected, saved) => {
    await expect(verifyVariantPriceChanges(adminWith([node("selected", saved)]), PRODUCT, [edit("selected", expected)]))
      .resolves.toBeUndefined();
  });

  it.each([
    ["39.99", "45.00"], ["39.99", "39.9901"], ["9007199254740993.00", "9007199254740993.01"],
  ])("rejects incorrect or imprecisely similar saved amounts: %s and %s", async (expected, saved) => {
    await expect(verifyVariantPriceChanges(adminWith([node("selected", saved)]), PRODUCT, [edit("selected", expected)]))
      .rejects.toThrow(/saved by-size price.*does not match/);
  });

  it.each([
    ["missing response", undefined],
    ["null response", null],
    ["missing data", {}],
    ["null data", { data: null }],
    ["missing nodes", { data: {} }],
    ["malformed nodes", { data: { nodes: {} } }],
    ["empty nodes", { data: { nodes: [] } }],
    ["null node", { data: { nodes: [null] } }],
    ["unrelated variant", { data: { nodes: [node("unselected-sibling")] } }],
    ["extra variant", { data: { nodes: [node(), node("unselected-sibling")] } }],
    ["wrong owner", { data: { nodes: [node("selected", "39.99", "other-product")] } }],
    ["missing owner", { data: { nodes: [{ id: "selected", price: "39.99" }] } }],
    ["missing ID", { data: { nodes: [{ price: "39.99", product: { id: PRODUCT } }] } }],
    ["GraphQL errors despite correct data", { errors: [{ message: "denied" }], data: { nodes: [node()] } }],
    ["mutation echo instead of read-back", { data: { productVariantsBulkUpdate: { productVariants: [node()], userErrors: [] } } }],
  ])("fails unverified on %s without mutation or retry", async (_, result) => {
    const admin = resultAdmin(result);
    let failure;
    try { await verifyVariantPriceChanges(admin, PRODUCT, [edit()]); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/did not confirm the expected saved by-size price/);
    expect(failure.message).not.toMatch(/nothing was applied|Reload Bulk Editor/);
    expect(admin.graphql).toHaveBeenCalledTimes(1);
    expect(admin.graphql.mock.calls[0][0]).not.toMatch(/mutation/);
  });

  it.each([undefined, null, "", "n/a", "39.99oops", "Infinity", "NaN", -1, false, {}, []])(
    "rejects missing or malformed saved price %j", async saved => {
      await expect(verifyVariantPriceChanges(adminWith([{ ...node(), price: saved }]), PRODUCT, [edit()]))
        .rejects.toThrow(/saved by-size price/);
    },
  );

  it("does not accept repeated returned IDs instead of another selected variant", async () => {
    const admin = resultAdmin({ data: { nodes: [node("a"), node("a")] } });
    await expect(verifyVariantPriceChanges(admin, PRODUCT, [edit("a"), edit("b")]))
      .rejects.toThrow(/saved by-size price.*duplicated/);
  });

  it("deduplicates identical target rows and chunks 501 exact selected IDs at 250", async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `selected-${i}`);
    const admin = adminWith(ids.map(id => node(id)));
    await verifyVariantPriceChanges(admin, PRODUCT, [...ids.map(id => edit(id)), edit(ids[0])]);
    expect(admin.graphql).toHaveBeenCalledTimes(3);
    expect(admin.graphql.mock.calls.map(([, options]) => options.variables.ids.length)).toEqual([250, 250, 1]);
    expect(admin.graphql.mock.calls.flatMap(([, options]) => options.variables.ids)).toEqual(ids);
    expect(admin.graphql.mock.calls.every(([query]) => !/mutation|\bvariants\s*\(/.test(query))).toBe(true);
  });

  it("fails the complete verification if a later chunk contains a missing selected ID", async () => {
    const ids = Array.from({ length: 251 }, (_, i) => `selected-${i}`);
    const admin = adminWith(ids.slice(0, 250).map(id => node(id)));
    await expect(verifyVariantPriceChanges(admin, PRODUCT, ids.map(id => edit(id)))).rejects.toThrow(/saved by-size price/);
    expect(admin.graphql).toHaveBeenCalledTimes(2);
  });

  it("rejects an ID from another chunk instead of treating an earlier saved variant as the missing one", async () => {
    const ids = Array.from({ length: 251 }, (_, i) => `selected-${i}`);
    const admin = adminWith(ids.map(id => node(id)));
    admin.graphql.mockImplementationOnce(async (_, { variables }) => response({ data: {
      nodes: variables.ids.map(id => node(id)),
    } })).mockImplementationOnce(async () => response({ data: { nodes: [node(ids[0])] } }));
    await expect(verifyVariantPriceChanges(admin, PRODUCT, ids.map(id => edit(id)))).rejects.toThrow(/saved by-size price/);
    expect(admin.graphql).toHaveBeenCalledTimes(2);
  });

  it.each(["network", "JSON"])("fails safely on %s read failure without retry", async mode => {
    const admin = { graphql: vi.fn(async () => {
      if (mode === "network") throw new Error("Offline network error");
      return { json: async () => { throw new Error("Offline JSON parse error"); } };
    }) };
    await expect(verifyVariantPriceChanges(admin, PRODUCT, [edit()])).rejects.toThrow(/saved prices could not be read/);
    expect(admin.graphql).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null, ""])("fails closed on missing expected variant ID %j before reading", async variantId => {
    const admin = adminWith([]);
    await expect(verifyVariantPriceChanges(admin, PRODUCT, [{ ...edit(), variantId }])).rejects.toThrow(/saved by-size price/);
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it("fails closed on missing product or conflicting target amounts before reading", async () => {
    const admin = adminWith([]);
    await expect(verifyVariantPriceChanges(admin, "", [edit()])).rejects.toThrow(/expected product is missing/);
    await expect(verifyVariantPriceChanges(admin, PRODUCT, [edit(), edit("selected", "49.99")]))
      .rejects.toThrow(/conflicting expected prices/);
    expect(admin.graphql).not.toHaveBeenCalled();
  });
});
