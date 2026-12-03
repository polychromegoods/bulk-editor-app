import { describe, expect, it, vi } from "vitest";
import {
  VARIANT_TITLE_FIELD,
  parseVariantTitle,
  titleFromOptions,
  encodeVariantTitle,
  decodeVariantTitle,
  displayHistoryValue,
  variantUpdateErrors,
} from "../app/lib/variant-title.js";
import {
  prepareVariantTitleChanges,
  verifyVariantTitleChanges,
} from "../app/lib/variant-title.server.js";

const PRODUCT_ID = "gid://shopify/Product/100";
const V1 = "gid://shopify/ProductVariant/101";
const V2 = "gid://shopify/ProductVariant/102";
const V3 = "gid://shopify/ProductVariant/103";
const SNAPSHOT_PREFIX = "variant-title:v1:";

function options(values, names = ["Color", "Size", "Material"]) {
  return values.map((value, index) => ({ name: names[index], value }));
}

function variant(id, selectedOptions, title = selectedOptions.map(({ value }) => value).join(" / ")) {
  return { id, title, selectedOptions };
}

function change(current, newValue, oldValue = current.title) {
  return { variantId: current.id, oldValue, newValue };
}

function productPage(nodes, hasNextPage = false, endCursor = null) {
  return {
    data: {
      product: { variants: { nodes, pageInfo: { hasNextPage, endCursor } } },
    },
  };
}

// Fail closed on unexpected operations: these tests never invoke mutations,
// authentication, a database, or a real Shopify client.
function mockAdmin({ pages = [], verification = [] } = {}) {
  let pageIndex = 0;
  let verificationIndex = 0;
  return {
    graphql: vi.fn(async (query) => {
      let result;
      if (/query VariantTitleOptions\(/.test(query)) {
        result = pages[pageIndex++];
      } else if (/query VerifyVariantTitles\(/.test(query)) {
        result = verification[verificationIndex++];
      } else {
        throw new Error("Unexpected GraphQL operation in unit test");
      }
      if (result === undefined) throw new Error("Unexpected extra GraphQL request in unit test");
      if (result instanceof Error) throw result;
      return { json: vi.fn(async () => result) };
    }),
  };
}

function savedPlan(id = V1, selectedOptions = options(["Blue", "Small"])) {
  return new Map([[id, {
    title: selectedOptions.map(({ value }) => value).join(" / "),
    selectedOptions,
  }]]);
}

function savedNodes(plans) {
  return [...plans].map(([id, plan]) => ({
    id,
    title: plan.title,
    selectedOptions: plan.selectedOptions.map((option) => ({ ...option })),
  }));
}

describe("VARIANT_TITLE_FIELD", () => {
  it("exports a text field at variant level using variant.title, not the product title", () => {
    expect(VARIANT_TITLE_FIELD).toMatchObject({
      value: "variantTitle", label: "Variant Title", category: "text", level: "variant",
    });
    expect(VARIANT_TITLE_FIELD.accessor({
      title: "Red / Small", product: { title: "Product title" }, displayName: "Other name",
    })).toBe("Red / Small");
  });

  it.each([{}, { title: null }, { title: undefined }, { title: "" }])(
    "uses an empty string for an absent variant title: %j",
    (value) => expect(VARIANT_TITLE_FIELD.accessor(value)).toBe(""),
  );
});

describe("parseVariantTitle", () => {
  it.each(["Blue/White", "15 / 20 oz", "A / B / C", "Café / 白 / 🌈", "Blue  White"])(
    "preserves the entire slash-containing or internally spaced single option %j",
    (title) => {
      expect(parseVariantTitle(title, options(["Original"], ["Style"])))
        .toEqual([{ name: "Style", value: title }]);
    },
  );

  it("maps two values to existing option names and preserves their order", () => {
    const current = options(["Small", "Red"], ["Size", "Colour"]);
    const before = structuredClone(current);
    expect(parseVariantTitle("Large / Blue/White", current)).toEqual([
      { name: "Size", value: "Large" }, { name: "Colour", value: "Blue/White" },
    ]);
    expect(current).toEqual(before);
  });

  it("maps all three values without sorting names or dropping the last value", () => {
    expect(parseVariantTitle("Cotton / XL / Navy", options(["Old", "Old", "Old"], ["Fabric", "Size", "Color"])))
      .toEqual([
        { name: "Fabric", value: "Cotton" },
        { name: "Size", value: "XL" },
        { name: "Color", value: "Navy" },
      ]);
  });

  it.each([
    ["Red", 2], ["Red/Small", 2], ["Red / Small / Cotton", 2],
    ["Red / Small", 3], ["Red / Small / Cotton / Extra", 3],
  ])("requires exactly the existing option count for %j with %i options", (title, count) => {
    expect(() => parseVariantTitle(title, options(Array(count).fill("Old"))))
      .toThrow(new RegExp(`must contain ${count} option values`));
  });

  it.each([undefined, null, 7, {}, "", " ", "\t\n"])("rejects an empty or non-string title %j", (title) => {
    expect(() => parseVariantTitle(title, options(["Old"]))).toThrow(/cannot be empty/i);
  });

  it.each([
    [" Leading", ["Old"]], ["Trailing ", ["Old"]],
    ["Red / ", ["Old", "Old"]], [" / Small", ["Old", "Old"]],
    ["Red /  / Cotton", ["Old", "Old", "Old"]],
    [" Red / Small", ["Old", "Old"]], ["Red / Small ", ["Old", "Old"]],
    ["Red  / Small", ["Old", "Old"]], ["Red /  Small", ["Old", "Old"]],
    ["Red / Small / Cotton\t", ["Old", "Old", "Old"]],
  ])("rejects blank values and leading/trailing option whitespace in %j", (title, values) => {
    expect(() => parseVariantTitle(title, options(values))).toThrow(/without leading or trailing spaces/);
  });

  it.each([[undefined], [null], [[]], [[{ value: "Old" }]], [[{ name: "", value: "Old" }]]])(
    "rejects unavailable option names: %j",
    (current) => expect(() => parseVariantTitle("New", current)).toThrow(/options are unavailable/),
  );
});

describe("variant title snapshots and history display", () => {
  it("joins selected values in their existing order, including ambiguous slash values", () => {
    expect(titleFromOptions(options(["15 / 20 oz", "Blue/White", "Cotton"])))
      .toBe("15 / 20 oz / Blue/White / Cotton");
    expect(titleFromOptions([])).toBe("");
  });

  it("round-trips exact title and option names/values through the versioned snapshot", () => {
    const selectedOptions = options(['15 / 20 oz "special"', "白\\Blue"], ["Capacity", "Colour"]);
    const title = '15 / 20 oz "special" / 白\\Blue';
    const encoded = encodeVariantTitle(title, selectedOptions);
    expect(encoded.startsWith(SNAPSHOT_PREFIX)).toBe(true);
    expect(JSON.parse(encoded.slice(SNAPSHOT_PREFIX.length))).toEqual({ title, selectedOptions });
    expect(decodeVariantTitle(encoded)).toEqual({ title, selectedOptions });
    expect(displayHistoryValue(encoded)).toBe(title);
  });

  it("does not truncate long snapshot titles or option values", () => {
    const value = `Beginning / ${"long-value-".repeat(80)} / End`;
    const selectedOptions = options([value, "Large"]);
    const title = `${value} / Large`;
    const encoded = encodeVariantTitle(title, selectedOptions);
    expect(decodeVariantTitle(encoded)).toEqual({ title, selectedOptions });
    expect(displayHistoryValue(encoded)).toBe(title);
  });

  it.each([undefined, null, 7, "", "ordinary title", "variant-title:v2:{}", `${SNAPSHOT_PREFIX}{broken`])(
    "does not decode plain values or invalid versioned JSON: %j",
    (value) => {
      expect(decodeVariantTitle(value)).toBeNull();
      expect(displayHistoryValue(value)).toBe(value);
    },
  );

  it.each([
    null, {}, { title: 4, selectedOptions: options(["Red"]) },
    { title: "Red", selectedOptions: [] }, { title: "Red", selectedOptions: {} },
    { title: "Red", selectedOptions: [{ value: "Red" }] },
    { title: "Red", selectedOptions: [{ name: "Color", value: 4 }] },
    { title: "Red", selectedOptions: [null] },
  ])("rejects malformed snapshot payload %j without throwing", (payload) => {
    const encoded = SNAPSHOT_PREFIX + JSON.stringify(payload);
    expect(decodeVariantTitle(encoded)).toBeNull();
    expect(displayHistoryValue(encoded)).toBe(encoded);
  });
});

describe("variantUpdateErrors", () => {
  it("prioritizes top-level GraphQL errors", () => {
    const errors = [{ message: "Access denied" }];
    expect(variantUpdateErrors({ errors, data: { productVariantsBulkUpdate: { userErrors: [] } } }))
      .toBe(errors);
  });

  it("returns mutation user errors unchanged", () => {
    const userErrors = [{ field: ["variants", "0"], message: "Invalid option" }];
    expect(variantUpdateErrors({ data: { productVariantsBulkUpdate: { userErrors } } })).toBe(userErrors);
  });

  it("requires a mutation payload rather than treating an absent response as success", () => {
    expect(variantUpdateErrors({})).toEqual([{ message: expect.stringMatching(/did not return a variant update result/) }]);
  });

  it("accepts a present payload with no user errors", () => {
    expect(variantUpdateErrors({ data: { productVariantsBulkUpdate: { userErrors: [] } } })).toEqual([]);
    expect(variantUpdateErrors({ data: { productVariantsBulkUpdate: {} } })).toEqual([]);
  });
});

describe("prepareVariantTitleChanges", () => {
  it("returns an empty Map and performs no reads for an empty change list", async () => {
    const admin = mockAdmin();
    expect(await prepareVariantTitleChanges(admin, PRODUCT_ID, [])).toEqual(new Map());
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it("reads every sibling page even after finding the requested id, and returns only requested optionValues inputs", async () => {
    const requested = variant(V1, options(["Red", "Small"]));
    const excluded = variant(V2, options(["Green", "Small"]));
    const alsoExcluded = variant(V3, options(["Yellow", "Large"]));
    const admin = mockAdmin({ pages: [productPage([requested], true, "page-1"), productPage([excluded, alsoExcluded])] });
    const changes = [change(requested, "Blue / Medium")];
    const originalChanges = structuredClone(changes);
    const plans = await prepareVariantTitleChanges(admin, PRODUCT_ID, changes);

    expect([...plans.keys()]).toEqual([V1]);
    expect(plans.get(V1)).toEqual({
      input: { id: V1, optionValues: [{ optionName: "Color", name: "Blue" }, { optionName: "Size", name: "Medium" }] },
      title: "Blue / Medium",
      selectedOptions: options(["Blue", "Medium"]),
      before: encodeVariantTitle(requested.title, requested.selectedOptions),
      after: encodeVariantTitle("Blue / Medium", options(["Blue", "Medium"])),
    });
    expect(plans.get(V1).input).not.toHaveProperty("title");
    expect(changes).toEqual(originalChanges);
    expect(admin.graphql).toHaveBeenCalledTimes(2);
    expect(admin.graphql.mock.calls.map(([, args]) => args)).toEqual([
      { variables: { productId: PRODUCT_ID, after: null } },
      { variables: { productId: PRODUCT_ID, after: "page-1" } },
    ]);
    for (const [query] of admin.graphql.mock.calls) {
      expect(query).toMatch(/query VariantTitleOptions/);
      expect(query).toMatch(/variants\(first: 250, after: \$after\)/);
      expect(query).toMatch(/nodes\s*\{\s*id title selectedOptions\s*\{\s*name value\s*\}/);
      expect(query).toMatch(/pageInfo\s*\{\s*hasNextPage endCursor\s*\}/);
      expect(query).not.toMatch(/mutation/);
    }
  });

  it("can request a variant that appears only on a later page", async () => {
    const excluded = variant(V1, options(["Red", "Small"]));
    const requested = variant(V2, options(["Green", "Large"]));
    const admin = mockAdmin({ pages: [productPage([excluded], true, "next"), productPage([requested])] });
    const plans = await prepareVariantTitleChanges(admin, PRODUCT_ID, [change(requested, "Blue / Large")]);
    expect([...plans.keys()]).toEqual([V2]);
  });

  it("preserves a slash-containing single option in the mutation input", async () => {
    const current = variant(V1, options(["10 oz"], ["Capacity"]));
    const admin = mockAdmin({ pages: [productPage([current])] });
    const plans = await prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "15 / 20 oz")]);
    expect(plans.get(V1).input).toEqual({ id: V1, optionValues: [{ optionName: "Capacity", name: "15 / 20 oz" }] });
  });

  it("emits all three named options, without a writable title field", async () => {
    const current = variant(V1, options(["Red", "Small", "Cotton"]));
    const admin = mockAdmin({ pages: [productPage([current])] });
    const plans = await prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / Large / Linen")]);
    expect(plans.get(V1).input).toEqual({ id: V1, optionValues: [
      { optionName: "Color", name: "Blue" }, { optionName: "Size", name: "Large" }, { optionName: "Material", name: "Linen" },
    ] });
  });

  it("checks final combinations, allowing two requested variants to swap options", async () => {
    const first = variant(V1, options(["Red", "Small"]));
    const second = variant(V2, options(["Blue", "Small"]));
    const admin = mockAdmin({ pages: [productPage([first, second])] });
    const plans = await prepareVariantTitleChanges(admin, PRODUCT_ID, [change(first, second.title), change(second, first.title)]);
    expect([...plans.keys()]).toEqual([V1, V2]);
    expect(plans.get(V1).title).toBe(second.title);
    expect(plans.get(V2).title).toBe(first.title);
  });

  it("rejects duplicate final combinations within requested variants", async () => {
    const first = variant(V1, options(["Red", "Small"]));
    const second = variant(V2, options(["Blue", "Small"]));
    const admin = mockAdmin({ pages: [productPage([first, second])] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(first, "Green / Small"), change(second, "Green / Small")]))
      .rejects.toThrow(/duplicates another variant/);
  });

  it.each([false, true])("rejects a duplicate with an unselected sibling on another page (requested first: %s)", async (requestedFirst) => {
    const requested = variant(V1, options(["Red", "Small"]));
    const excluded = variant(V2, options(["Blue", "Small"]));
    const siblings = requestedFirst ? [requested, excluded] : [excluded, requested];
    const admin = mockAdmin({ pages: [productPage([siblings[0]], true, "next"), productPage([siblings[1]])] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(requested, excluded.title)]))
      .rejects.toThrow(/duplicates another variant/);
    expect(admin.graphql).toHaveBeenCalledTimes(2);
  });

  it("rejects a stale expected original plain title", async () => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [productPage([current])] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / Small", "Old / Small")]))
      .rejects.toThrow(/changed since this edit was prepared/);
  });

  it("rejects stale snapshot options even when the ambiguous display title is unchanged", async () => {
    const current = variant(V1, options(["A / B", "C"]));
    const staleOptions = options(["A", "B / C"]);
    const admin = mockAdmin({ pages: [productPage([current])] });
    const stale = encodeVariantTitle(current.title, staleOptions);
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / Small", stale)]))
      .rejects.toThrow(/changed since this edit was prepared/);
  });

  it("rejects an unknown requested variant id", async () => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [productPage([current])] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [{ variantId: V2, oldValue: current.title, newValue: "Blue / Small" }]))
      .rejects.toThrow(/no longer belongs to this product/);
  });

  it("rejects repeated modifications for the same variant id", async () => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [productPage([current])] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / Small"), change(current, "Green / Small")]))
      .rejects.toThrow(/one Variant Title modification at a time/);
  });

  it("rejects a selected variant with no current options", async () => {
    const current = variant(V1, [], "Default Title");
    const admin = mockAdmin({ pages: [productPage([current])] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "New")]))
      .rejects.toThrow(/options are unavailable/);
  });

  it("propagates parsing errors rather than truncating an ambiguous new multi-option title", async () => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [productPage([current])] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / White / Small")]))
      .rejects.toThrow(/must contain 2 option values/);
  });

  it("rejects GraphQL errors, even alongside partial product data", async () => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [{ ...productPage([current]), errors: [{ message: "Denied" }, { message: "Throttled" }] }] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / Small")]))
      .rejects.toThrow("Denied; Throttled");
  });

  it("propagates a GraphQL transport failure", async () => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [new Error("Network unavailable")] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / Small")]))
      .rejects.toThrow("Network unavailable");
  });

  it("rejects an error on a later sibling page rather than using a partial sibling list", async () => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [productPage([current], true, "next"), { errors: [{ message: "Second page failed" }] }] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / Small")]))
      .rejects.toThrow("Second page failed");
  });

  it.each([{}, { data: {} }, { data: { product: null } }, { data: { product: {} } }])(
    "rejects a missing product or variants response: %j",
    async (result) => {
      const current = variant(V1, options(["Red", "Small"]));
      const admin = mockAdmin({ pages: [result] });
      await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / Small")]))
        .rejects.toThrow(/Could not load this product's variant options/);
    },
  );

  it.each([null, "", undefined])("rejects a missing next-page cursor %j", async (endCursor) => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [productPage([current], true, endCursor)] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / Small")]))
      .rejects.toThrow(/Could not load every variant/);
    expect(admin.graphql).toHaveBeenCalledTimes(1);
  });

  it("rejects a repeated cursor rather than continuing a broken pagination loop", async () => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [productPage([current], true, "same"), productPage([], true, "same")] });
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, "Blue / Small")]))
      .rejects.toThrow(/Could not load every variant/);
    expect(admin.graphql).toHaveBeenCalledTimes(2);
  });

  it("snapshots and restores exact original options containing ' / ' after a simpler edit, without truncation", async () => {
    const originalValue = `15 / 20 oz ${"untruncated-".repeat(40)}END`;
    const original = variant(V1, options([originalValue, "Large"], ["Capacity", "Size"]));
    const originalCopy = structuredClone(original);
    const editAdmin = mockAdmin({ pages: [productPage([original])] });
    const editedPlans = await prepareVariantTitleChanges(editAdmin, PRODUCT_ID, [change(original, "Simple / Large")]);
    const edited = editedPlans.get(V1);
    expect(decodeVariantTitle(edited.before)).toEqual({ title: original.title, selectedOptions: original.selectedOptions });
    expect(decodeVariantTitle(edited.after)).toEqual({ title: "Simple / Large", selectedOptions: options(["Simple", "Large"], ["Capacity", "Size"]) });

    const now = variant(V1, edited.selectedOptions, edited.title);
    const undoAdmin = mockAdmin({ pages: [productPage([now])] });
    const restoredPlans = await prepareVariantTitleChanges(undoAdmin, PRODUCT_ID, [change(now, edited.before, edited.after)]);
    const restored = restoredPlans.get(V1);
    expect(restored.title).toBe(original.title);
    expect(restored.selectedOptions).toEqual(original.selectedOptions);
    expect(restored.input).toEqual({ id: V1, optionValues: [
      { optionName: "Capacity", name: originalValue }, { optionName: "Size", name: "Large" },
    ] });
    expect(restored.input).not.toHaveProperty("title");
    expect(decodeVariantTitle(restored.after)).toEqual({ title: original.title, selectedOptions: original.selectedOptions });
    expect(displayHistoryValue(restored.after)).toBe(original.title);
    expect(original).toEqual(originalCopy);
  });

  it.each([
    ["option count", options(["Blue"])],
    ["option name", options(["Blue", "Small"], ["Colour", "Size"])],
    ["option order", options(["Small", "Blue"], ["Size", "Color"])],
    ["blank value", options(["Blue", "   "])],
  ])("rejects an unsafe restore with changed %s", async (_label, restoredOptions) => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [productPage([current])] });
    const target = encodeVariantTitle(restoredOptions.map(({ value }) => value).join(" / "), restoredOptions);
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, target)]))
      .rejects.toThrow(/option structure changed/);
  });

  it("rejects a snapshot whose title does not match its exact option values", async () => {
    const current = variant(V1, options(["Red", "Small"]));
    const admin = mockAdmin({ pages: [productPage([current])] });
    const target = encodeVariantTitle("Wrong display title", options(["Blue", "Small"]));
    await expect(prepareVariantTitleChanges(admin, PRODUCT_ID, [change(current, target)]))
      .rejects.toThrow(/Invalid title history snapshot/);
  });
});

describe("verifyVariantTitleChanges", () => {
  it("does not query for an empty plan", async () => {
    const admin = mockAdmin();
    await expect(verifyVariantTitleChanges(admin, new Map())).resolves.toBeUndefined();
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it("queries and confirms id, title, and ordered selectedOptions for only the requested ids", async () => {
    const plans = savedPlan();
    plans.set(V2, { title: "Green / Large", selectedOptions: options(["Green", "Large"]) });
    // API node order need not match requested id order.
    const admin = mockAdmin({ verification: [{ data: { nodes: savedNodes(plans).reverse() } }] });
    await expect(verifyVariantTitleChanges(admin, plans)).resolves.toBeUndefined();
    expect(admin.graphql).toHaveBeenCalledTimes(1);
    const [query, args] = admin.graphql.mock.calls[0];
    expect(query).toMatch(/query VerifyVariantTitles\(\$ids: \[ID!\]!\)/);
    expect(query).toMatch(/nodes\(ids: \$ids\)/);
    expect(query).toMatch(/on ProductVariant\s*\{\s*id title selectedOptions\s*\{\s*name value\s*\}/);
    expect(query).not.toMatch(/mutation/);
    expect(args).toEqual({ variables: { ids: [V1, V2] } });
  });

  it.each([
    ["no response data", {}], ["missing nodes", { data: {} }],
    ["no nodes", { data: { nodes: [] } }], ["null node", { data: { nodes: [null] } }],
    ["wrong id", { data: { nodes: [variant(V2, options(["Blue", "Small"]))] } }],
  ])("rejects verification with %s", async (_label, result) => {
    const admin = mockAdmin({ verification: [result] });
    await expect(verifyVariantTitleChanges(admin, savedPlan())).rejects.toThrow(/did not confirm the expected saved Variant Title/);
  });

  it.each([
    ["title", { title: "Wrong / Small" }],
    ["missing title", { title: undefined }],
    ["option value", { selectedOptions: options(["Red", "Small"]) }],
    ["option name", { selectedOptions: options(["Blue", "Small"], ["Colour", "Size"]) }],
    ["option order", { selectedOptions: options(["Small", "Blue"], ["Size", "Color"]) }],
    ["option count", { selectedOptions: options(["Blue"]) }],
    ["missing options", { selectedOptions: undefined }],
    ["null options", { selectedOptions: null }],
    ["empty options", { selectedOptions: [] }],
  ])("rejects saved %s mismatch", async (_label, patch) => {
    const plans = savedPlan();
    const node = { ...savedNodes(plans)[0], ...patch };
    const admin = mockAdmin({ verification: [{ data: { nodes: [node] } }] });
    await expect(verifyVariantTitleChanges(admin, plans)).rejects.toThrow(/did not confirm the expected saved Variant Title/);
  });

  it("rejects ambiguous equal display titles when exact saved option boundaries differ", async () => {
    const plans = savedPlan(V1, options(["A / B", "C"]));
    const admin = mockAdmin({ verification: [{ data: { nodes: [variant(V1, options(["A", "B / C"]))] } }] });
    await expect(verifyVariantTitleChanges(admin, plans)).rejects.toThrow(/did not confirm the expected saved Variant Title/);
  });

  it("rejects a response that omits one of multiple requested ids", async () => {
    const plans = savedPlan();
    plans.set(V2, { title: "Green / Large", selectedOptions: options(["Green", "Large"]) });
    const admin = mockAdmin({ verification: [{ data: { nodes: savedNodes(plans).slice(0, 1) } }] });
    await expect(verifyVariantTitleChanges(admin, plans)).rejects.toThrow(/did not confirm the expected saved Variant Title/);
  });

  it("rejects GraphQL errors even when returned nodes match the expected values", async () => {
    const plans = savedPlan();
    const admin = mockAdmin({ verification: [{ data: { nodes: savedNodes(plans) }, errors: [{ message: "Access denied" }, { message: "Retry later" }] }] });
    await expect(verifyVariantTitleChanges(admin, plans)).rejects.toThrow("Access denied; Retry later");
  });

  it("propagates a verification transport error", async () => {
    const admin = mockAdmin({ verification: [new Error("Verification network failure")] });
    await expect(verifyVariantTitleChanges(admin, savedPlan())).rejects.toThrow("Verification network failure");
  });

  it("verifies more than 250 requested ids in separate batches without omitting the last one", async () => {
    const plans = new Map(Array.from({ length: 251 }, (_, index) => [
      `gid://shopify/ProductVariant/${index + 1000}`,
      { title: `Value ${index}`, selectedOptions: options([`Value ${index}`], ["Style"]) },
    ]));
    const nodes = savedNodes(plans);
    const admin = mockAdmin({ verification: [{ data: { nodes: nodes.slice(0, 250) } }, { data: { nodes: nodes.slice(250) } }] });
    await expect(verifyVariantTitleChanges(admin, plans)).resolves.toBeUndefined();
    expect(admin.graphql).toHaveBeenCalledTimes(2);
    expect(admin.graphql.mock.calls.map(([, args]) => args.variables.ids)).toEqual([
      [...plans.keys()].slice(0, 250), [...plans.keys()].slice(250),
    ]);
  });

  it("fails when a later verification batch cannot confirm its saved variant", async () => {
    const plans = new Map(Array.from({ length: 251 }, (_, index) => [
      `gid://shopify/ProductVariant/${index + 1000}`,
      { title: `Value ${index}`, selectedOptions: options([`Value ${index}`], ["Style"]) },
    ]));
    const admin = mockAdmin({ verification: [{ data: { nodes: savedNodes(plans).slice(0, 250) } }, { data: { nodes: [] } }] });
    await expect(verifyVariantTitleChanges(admin, plans)).rejects.toThrow(/did not confirm the expected saved Variant Title/);
    expect(admin.graphql).toHaveBeenCalledTimes(2);
  });
});
