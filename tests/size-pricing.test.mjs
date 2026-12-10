import { sizeBatchProblem } from "../app/lib/size-pricing.js";
import { describe, expect, it } from "vitest";
import {
  buildSizeCatalog,
  sizeGroups,
  sizePriceProblem,
  sizePriceRows,
} from "../app/lib/size-pricing.js";

const option = (name, value) => ({ name, value });
const variant = (id, selectedOptions, price = "20.00", title = "Unreliable variant title") => ({ id, title, price, selectedOptions });
const product = (id, variants, title = `Product ${id}`) => ({ id, title, variants: { edges: variants.map(node => ({ node })) } });
const mod = (sizePrices, sizeOptionKey = "size") => ({ field: "price", type: "by_size", sizeOptionKey, sizePrices });
const oneSize = (value = "M", price = "20.00") => buildSizeCatalog([
  product("p", [variant("v", [option("Size", value)], price)]),
]);

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

describe("size catalog and dimension choice", () => {
  it("normalizes names and values by trim/case only, and groups across colors and products", () => {
    const catalog = buildSizeCatalog([
      product("a", [
        variant("a-red-m", [option("Color", "Red"), option(" Size ", " M ")], "20.00"),
        variant("a-blue-m", [option("Size", "m"), option("Color", "Blue")], "22.5"),
        variant("a-l", [option("Color", "Red"), option("Size", "L")], "24.00"),
      ]),
      product("b", [variant("b-m", [option(" size ", "m"), option("Color", "Green")], "19.99")]),
    ]);
    expect(catalog.options).toEqual([{ key: "color", label: "Color" }, { key: "size", label: "Size" }]);
    expect(catalog.defaultKey).toBe("size");
    expect(catalog.total).toBe(4);
    expect(sizeGroups(catalog, " SIZE ")).toEqual([
      { key: "m", label: "M", count: 3, minPrice: "19.99", maxPrice: "22.50" },
      { key: "l", label: "L", count: 1, minPrice: "24.00", maxPrice: "24.00" },
    ]);
  });

  it.each(["Size", " SIZE ", "Shirt Size", "Shoe size", "Ring-size", "Sizes"])(
    "auto-selects an unambiguous size-like name: %s",
    name => {
      const catalog = buildSizeCatalog([product("p", [variant("v", [option("Color", "Blue"), option(name, "M")])])]);
      expect(catalog.defaultKey).toBe(name.trim().toLowerCase());
    },
  );

  it("prefers literal Size even when other size-like dimensions exist", () => {
    const catalog = buildSizeCatalog([product("p", [variant("v", [option("Shoe Size", "8"), option("Size", "M")])])]);
    expect(catalog.defaultKey).toBe("size");
  });

  it("requires choosing when two size-like dimensions exist without literal Size", () => {
    const catalog = buildSizeCatalog([product("p", [variant("v", [option("Shirt Size", "M"), option("Shoe Size", "8")])])]);
    expect(catalog.defaultKey).toBe("");
    expect(sizePriceProblem(catalog, mod({ m: "10" }, ""))).toMatch(/choose.*option/i);
    expect(sizePriceRows(catalog, mod({ m: "10" }, "shirt size"))).toHaveLength(1);
  });

  it.each(["Color", "Colour", "Capacity", "Format", "Oversized", "Resize", "Option1"])(
    "offers %s explicitly but never auto-targets it",
    name => {
      const catalog = buildSizeCatalog([product("p", [variant("v", [option(name, "M")])])]);
      expect(catalog.options).toEqual([{ key: name.toLowerCase(), label: name }]);
      expect(catalog.defaultKey).toBe("");
      expect(sizePriceProblem(catalog, mod({ m: "10" }, ""))).not.toBeNull();
      expect(sizePriceRows(catalog, mod({ m: "10" }, name.toLowerCase()))).toHaveLength(1);
    },
  );

  it("skips default Title without guessing from titles, product options or option positions", () => {
    const items = [
      variant("default", [option(" Title ", "Default Title")]),
      variant("title-size", [option("TITLE", "M")]),
      variant("no-options", undefined, "20", "M / Blue"),
      variant("no-name", [{ value: "M", position: 1 }]),
      variant("empty-name", [option(" ", "M")]),
    ];
    const input = product("p", items);
    input.options = [{ name: "Size", values: ["M"] }];
    const catalog = buildSizeCatalog([input]);
    expect(catalog.total).toBe(5);
    expect(catalog.options).toEqual([]);
    expect(catalog.defaultKey).toBe("");
    expect(sizeGroups(catalog, "size")).toEqual([]);
    expect(sizePriceRows(catalog, mod({ m: "10" }))).toEqual([]);
  });

  it("matches exact normalized values, not substrings or guessed abbreviations", () => {
    const values = ["M", "Medium", "M / L", "M Tall", "15 oz", "115 oz", "15oz", "15  oz"];
    const catalog = buildSizeCatalog([product("p", values.map((value, index) => variant(String(index), [option("Size", value)])))]);
    expect(sizeGroups(catalog, "size")).toHaveLength(values.length);
    expect(sizePriceRows(catalog, mod({ m: "10", "15 oz": "12" })).map(row => row.variantId)).toEqual(["0", "4"]);
  });

  it("skips only ambiguous duplicate names, even when duplicate values are identical", () => {
    const catalog = buildSizeCatalog([product("p", [
      variant("duplicate", [option("Size", "M"), option(" size ", "L"), option("Color", "Red")]),
      variant("identical", [option("Size", "M"), option("SIZE", "m")]),
      variant("blank-duplicate", [option("Size", "M"), option("SIZE", "")]),
      variant("valid", [option("Size", "M")]),
    ])]);
    expect(catalog.total).toBe(4);
    expect(sizeGroups(catalog, "size")).toEqual([{ key: "m", label: "M", count: 1, minPrice: "20.00", maxPrice: "20.00" }]);
    expect(sizePriceRows(catalog, mod({ m: "10" })).map(row => row.variantId)).toEqual(["valid"]);
    expect(sizePriceRows(catalog, mod({ red: "10" }, "color")).map(row => row.variantId)).toEqual(["duplicate"]);
  });

  it("does not expose dimensions found only on excluded variants", () => {
    const catalog = buildSizeCatalog([product("p", [
      variant("excluded", [option("Size", "L")]),
      variant("selected", [option("Color", "Blue")]),
    ])], new Set(["excluded", "not-present"]));
    expect(catalog.total).toBe(1);
    expect(catalog.options).toEqual([{ key: "color", label: "Color" }]);
    expect(catalog.defaultKey).toBe("");
  });

  it("accepts an exclusion array without expanding its scope", () => {
    const catalog = buildSizeCatalog([product("p", [variant("v", [option("Size", "M")])])], ["v"]);
    expect(catalog.total).toBe(0);
    expect(catalog.options).toEqual([]);
  });

  it("tolerates absent products, connections, edges, nodes, ids and malformed metadata", () => {
    const catalog = buildSizeCatalog([
      null, {}, { id: "no-connection" }, { id: "no-edges", variants: {} },
      { id: "p", variants: { edges: [null, {}, { node: null }, { node: {} },
        { node: variant("valid", [null, {}, option(null, "M"), option("Size", null), option("Capacity", 12)]) },
      ] } },
    ]);
    expect(catalog.total).toBe(1);
    expect(catalog.options).toEqual([]);
    for (const selected of [undefined, null, {}, []]) {
      expect(buildSizeCatalog(selected)).toEqual({ options: [], defaultKey: "", total: 0, variants: [] });
    }
    expect(sizeGroups(catalog, "missing")).toEqual([]);
    expect(sizeGroups(catalog, null)).toEqual([]);
  });

  it("deduplicates repeated product/variant records and drops conflicting ownership", () => {
    const first = product("a", [variant("a1", [option("Size", "M")])]);
    const catalog = buildSizeCatalog([first, first]);
    expect(catalog.total).toBe(1);
    expect(sizePriceRows(catalog, mod({ m: "10" }))).toHaveLength(1);
    const conflicting = buildSizeCatalog([first, product("b", [variant("a1", [option("Size", "M")])]), first]);
    expect(conflicting.total).toBe(0);
  });
});

describe("canonical price rows and selection safety", () => {
  it("keeps the product/variant boundary across products and different option positions", () => {
    const selected = [
      product("a", [
        variant("a-m", [option("Color", "Red"), option("Size", "M")], "19.90", "Red / M"),
        variant("a-excluded", [option("Color", "Blue"), option("Size", "M")], "21", "Blue / M"),
        variant("a-l", [option("Color", "Red"), option("Size", "L")]),
      ], "Shirt"),
      product("b", [
        variant("b-m", [option(" size ", " m "), option("Colour", "Green")], "25.00", "m / Green"),
        variant("b-no-size", [option("Color", "M")], "8", "M"),
      ], "Sweatshirt"),
    ];
    const catalog = buildSizeCatalog(selected, new Set(["a-excluded"]));
    expect(catalog.total).toBe(4);
    expect(sizeGroups(catalog, "size")[0].count).toBe(2);
    expect(sizePriceProblem(catalog, mod({ m: "12.3" }))).toBeNull();
    expect(sizePriceRows(catalog, mod({ m: "12.3" }))).toEqual([
      { productId: "a", productTitle: "Shirt", variantId: "a-m", variantTitle: "Red / M", field: "price", oldValue: "19.90", newValue: "12.30", modificationType: "by_size", sizeOption: { name: "Size", value: "M" } },
      { productId: "b", productTitle: "Sweatshirt", variantId: "b-m", variantTitle: "m / Green", field: "price", oldValue: "25.00", newValue: "12.30", modificationType: "by_size", sizeOption: { name: "size", value: "m" } },
    ]);
  });

  it("treats blank group values as untouched, and zero as an explicit price", () => {
    const catalog = buildSizeCatalog([product("p", [
      variant("m", [option("Size", "M")]),
      variant("l", [option("Size", "L")]),
      variant("xl", [option("Size", "XL")]),
    ])]);
    const edit = mod({ m: "0", l: " ", xl: "" });
    expect(sizePriceProblem(catalog, edit)).toBeNull();
    expect(sizePriceRows(catalog, edit).map(row => [row.variantId, row.newValue])).toEqual([["m", "0.00"]]);
  });

  it.each(["20", "20.0", "20.00", "00020.00", " 20.00 "])(
    "accepts %s as an unchanged valid price",
    amount => {
      const catalog = oneSize();
      expect(sizePriceProblem(catalog, mod({ m: amount }))).toBeNull();
      expect(sizePriceRows(catalog, mod({ m: amount }))).toEqual([]);
    },
  );

  it("omits only unchanged rows within a group", () => {
    const catalog = buildSizeCatalog([product("p", [
      variant("same", [option("Size", "M")], "12.00"),
      variant("different", [option("Size", "M")], "12.01"),
    ])]);
    expect(sizePriceRows(catalog, mod({ m: "12" })).map(row => row.variantId)).toEqual(["different"]);
  });

  it.each([undefined, null, "", "not loaded", "-1", "1e2", 12])(
    "blocks the entire edit when a priced group has unavailable current price %j",
    price => {
      const catalog = buildSizeCatalog([product("p", [
        { ...variant("missing", [option("Size", "M")]), price },
        variant("valid", [option("Size", "M")]),
        variant("another-group", [option("Size", "L")]),
      ])]);
      expect(sizePriceProblem(catalog, mod({ m: "10", l: "11" }))).toMatch(/current price.*unavailable or invalid/i);
      expect(sizePriceRows(catalog, mod({ m: "10", l: "11" }))).toEqual([]);
    },
  );

  it("does not fabricate old prices when an entire priced group lacks current prices", () => {
    const prices = [undefined, null, "", "not loaded", "-1", "1e2", 12];
    const variants = prices.map((price, index) => ({ ...variant(`v${index}`, [option("Size", "M")]), price }));
    const catalog = buildSizeCatalog([product("p", variants)]);
    expect(sizeGroups(catalog, "size")).toEqual([{ key: "m", label: "M", count: prices.length, minPrice: null, maxPrice: null }]);
    expect(sizePriceProblem(catalog, mod({ m: "10" }))).toMatch(/current price.*unavailable or invalid/i);
    expect(sizePriceRows(catalog, mod({ m: "10" }))).toEqual([]);
  });

  it("ignores unreadable prices when calculating a usable group's range", () => {
    const catalog = buildSizeCatalog([product("p", [
      variant("invalid", [option("Size", "M")], null),
      variant("valid", [option("Size", "M")], "9.50"),
    ])]);
    expect(sizeGroups(catalog, "size")).toEqual([{ key: "m", label: "M", count: 2, minPrice: "9.50", maxPrice: "9.50" }]);
    expect(sizePriceProblem(catalog, mod({ m: "10" }))).toMatch(/current price.*unavailable or invalid/i);
    expect(sizePriceRows(catalog, mod({ m: "10" }))).toEqual([]);
  });

  it.each([undefined, null, "", "not loaded", "-1", "1e2", 12])(
    "ignores unavailable current price %j in an unpriced group",
    price => {
      const catalog = buildSizeCatalog([product("p", [
        { ...variant("unpriced", [option("Size", "L")]), price },
        variant("priced", [option("Size", "M")]),
      ])]);
      for (const edit of [mod({ m: "10" }), mod({ m: "10", l: " " })]) {
        expect(sizePriceProblem(catalog, edit)).toBeNull();
        expect(sizePriceRows(catalog, edit).map(row => row.variantId)).toEqual(["priced"]);
      }
    },
  );

  it("does not let excluded, missing-option or ambiguous variants block a priced group", () => {
    const catalog = buildSizeCatalog([product("p", [
      variant("excluded", [option("Size", "M")], null),
      variant("no-option", undefined, null),
      variant("other-option", [option("Color", "M")], null),
      variant("ambiguous", [option("Size", "M"), option("SIZE", "M")], null),
      variant("priced", [option("Size", "M")]),
    ])], new Set(["excluded"]));
    expect(sizePriceProblem(catalog, mod({ m: "10" }))).toBeNull();
    expect(sizePriceRows(catalog, mod({ m: "10" })).map(row => row.variantId)).toEqual(["priced"]);
  });

  it("does not mutate products, exclusions, catalog or modification objects", () => {
    const selected = deepFreeze([product("p", [variant("v", [option("Size", "M")])])]);
    const exclusions = new Set(["other"]);
    const before = JSON.stringify(selected);
    const catalog = deepFreeze(buildSizeCatalog(selected, exclusions));
    const edit = deepFreeze(mod({ m: "5", l: "" }));
    const snapshot = JSON.stringify(catalog);
    const first = sizePriceRows(catalog, edit);
    expect(sizePriceRows(catalog, edit)).toEqual(first);
    expect(sizePriceProblem(catalog, edit)).toBeNull();
    expect(sizeGroups(catalog, "size")).toHaveLength(1);
    expect(JSON.stringify(selected)).toBe(before);
    expect(JSON.stringify(catalog)).toBe(snapshot);
    expect([...exclusions]).toEqual(["other"]);
  });

  it("snapshots options and prices rather than retaining mutable source metadata", () => {
    const selected = [product("p", [variant("v", [option("Size", "M")])])];
    const catalog = buildSizeCatalog(selected);
    selected[0].variants.edges[0].node.price = "100";
    selected[0].variants.edges[0].node.selectedOptions[0].value = "L";
    expect(sizePriceRows(catalog, mod({ m: "10" }))[0]).toMatchObject({ oldValue: "20.00", sizeOption: { name: "Size", value: "M" } });
  });
});

describe("strict decimal validation and exact normalization", () => {
  it.each([
    ["0", "0.00"], ["00", "0.00"], ["0.01", "0.01"], [".5", "0.50"],
    [".05", "0.05"], ["1", "1.00"], ["1.2", "1.20"], ["00001.20", "1.20"],
    [" 9.99 ", "9.99"], ["1.01", "1.01"], ["1.99", "1.99"],
    ["999999999999999999999999999999.99", "999999999999999999999999999999.99"],
  ])("normalizes %s without binary rounding", (input, expected) => {
    const catalog = oneSize();
    expect(sizePriceProblem(catalog, mod({ m: input }))).toBeNull();
    expect(sizePriceRows(catalog, mod({ m: input }))[0].newValue).toBe(expected);
  });

  it.each([
    "-1", "-0", "+1", "1e2", "1E+2", "0x10", "NaN", "Infinity", "1.001", "1.000",
    "1,00", "1,000.00", "$10", "1.", ".", "1 0", "1\n0", "１２", true, false, 0, 10, {}, [],
  ])("rejects invalid typed amount %j and returns no partial rows", input => {
    const catalog = buildSizeCatalog([product("p", [variant("m", [option("Size", "M")]), variant("l", [option("Size", "L")])])]);
    expect(sizePriceProblem(catalog, mod({ m: "10", l: input }))).toMatch(/nonnegative.*decimal/i);
    expect(sizePriceRows(catalog, mod({ m: "10", l: input }))).toEqual([]);
  });

  it("does not collapse very large neighboring cents or invent a platform limit", () => {
    const catalog = oneSize("M", "9007199254740992.01");
    const edit = mod({ m: "9007199254740992.02" });
    expect(sizePriceProblem(catalog, edit)).toBeNull();
    expect(sizePriceRows(catalog, edit)[0]).toMatchObject({ oldValue: "9007199254740992.01", newValue: "9007199254740992.02" });
  });

  it("sorts price ranges exactly rather than lexically or with Number precision loss", () => {
    const catalog = buildSizeCatalog([product("p", [
      variant("a", [option("Size", "M")], "9.90"),
      variant("b", [option("Size", "M")], "10"),
      variant("c", [option("Size", "M")], "9007199254740992.01"),
      variant("d", [option("Size", "M")], "9007199254740992.02"),
    ])]);
    expect(sizeGroups(catalog, "size")[0]).toMatchObject({ minPrice: "9.90", maxPrice: "9007199254740992.02" });
  });

  it("preserves existing sub-cent precision instead of rounding old values into no-ops", () => {
    const catalog = oneSize("M", "1.001");
    expect(sizeGroups(catalog, "size")[0]).toMatchObject({ minPrice: "1.001", maxPrice: "1.001" });
    expect(sizePriceRows(catalog, mod({ m: "1.00" }))[0]).toMatchObject({ oldValue: "1.001", newValue: "1.00" });
    expect(sizePriceRows(oneSize("M", "1.0000"), mod({ m: "1.00" }))).toEqual([]);
  });
});

describe("configuration validation fails closed", () => {
  it.each([undefined, null, {}, { m: "" }, { m: " " }, { m: null }, { stale: "" }])(
    "requires at least one nonblank price for %j",
    sizePrices => {
      const catalog = oneSize();
      expect(sizePriceProblem(catalog, mod(sizePrices))).toMatch(/at least one size/i);
      expect(sizePriceRows(catalog, mod(sizePrices))).toEqual([]);
    },
  );

  it.each(["missing", "", "Title", null, undefined])("rejects unavailable option %j", key => {
    const edit = { ...mod({ m: "10" }), sizeOptionKey: key };
    expect(sizePriceProblem(oneSize(), edit)).toMatch(/choose.*option/i);
    expect(sizePriceRows(oneSize(), edit)).toEqual([]);
  });

  it.each(["", "10", 10, true, []])("rejects malformed sizePrices containers: %j", sizePrices => {
    expect(sizePriceProblem(oneSize(), mod(sizePrices))).not.toBeNull();
    expect(sizePriceRows(oneSize(), mod(sizePrices))).toEqual([]);
  });

  it("rejects a stale nonblank key even when another key would produce a valid row", () => {
    const catalog = oneSize();
    expect(sizePriceProblem(catalog, mod({ m: "10", l: "12" }))).toMatch(/no longer.*selected option/i);
    expect(sizePriceRows(catalog, mod({ m: "10", l: "12" }))).toEqual([]);
    expect(sizePriceProblem(catalog, mod({ m: "10", l: " " }))).toBeNull();
    expect(sizePriceRows(catalog, mod({ m: "10", l: " " }))).toHaveLength(1);
  });

  it("requires actual group keys, not relabeled values or substrings", () => {
    for (const key of ["M", " m ", "med", "m / l"]) {
      expect(sizePriceProblem(oneSize(), mod({ [key]: "10" }))).toMatch(/no longer/i);
    }
  });

  it("does not let prototype properties supply a price or masquerade as groups", () => {
    const inherited = Object.create({ m: "10" });
    expect(sizePriceProblem(oneSize(), mod(inherited))).toMatch(/at least one/i);
    const catalog = oneSize("__proto__");
    const prices = JSON.parse('{"__proto__":"10"}');
    expect(sizePriceProblem(catalog, mod(prices))).toBeNull();
    expect(sizePriceRows(catalog, mod(prices))[0].newValue).toBe("10.00");
    const constructor = oneSize("constructor");
    expect(sizePriceRows(constructor, mod({ constructor: "11" }))[0].newValue).toBe("11.00");
  });

  it("rejects stale keys after excluded variants disappear from the selected scope", () => {
    const catalog = buildSizeCatalog([product("p", [
      variant("m", [option("Size", "M")]), variant("l", [option("Size", "L")]),
    ])], new Set(["l"]));
    expect(sizePriceProblem(catalog, mod({ l: "10" }))).toMatch(/no longer/i);
    expect(sizePriceRows(catalog, mod({ l: "10" }))).toEqual([]);
  });

  it("does not accept another modification field or type", () => {
    const catalog = oneSize();
    for (const edit of [null, {}, { ...mod({ m: "10" }), field: "compareAtPrice" }, { ...mod({ m: "10" }), type: "exact" }]) {
      expect(sizePriceProblem(catalog, edit)).toMatch(/price by size/i);
      expect(sizePriceRows(catalog, edit)).toEqual([]);
    }
  });
});


it('caps the actual variant inputs per product, not the number of products or duplicate fields', () => {
  const changes = Array.from({length: 250}, (_,i) => ({productId:'p',productTitle:'Oversized',variantId:`v${i}`,field:'price',modificationType:'by_size'}));
  expect(sizeBatchProblem([...changes,{...changes[0],field:'sku'}])).toBeNull();
  expect(sizeBatchProblem([...changes,{...changes[0],variantId:'new'}])).toContain('250');
  expect(sizeBatchProblem([...changes,{...changes[0],productId:'another',variantId:'new'}])).toBeNull();
});
