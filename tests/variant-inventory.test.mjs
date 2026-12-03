import { describe, expect, it, vi } from "vitest";
import {
  INVENTORY_EDIT_FIELDS,
  VARIANT_INVENTORY_FIELDS,
  WEIGHT_UNITS,
  WEIGHT_UNIT_LABELS,
  decodeInventoryValue,
  displayInventoryValue,
  encodeInventoryValue,
  nonNegativeNumber,
} from "../app/lib/variant-inventory.js";
import {
  mergeVariantInventoryInput,
  prepareVariantInventoryChanges,
  verifyVariantInventoryChanges,
} from "../app/lib/variant-inventory.server.js";

const PRODUCT_ID = "gid://shopify/Product/100";
const OTHER_PRODUCT_ID = "gid://shopify/Product/200";
const V1 = "gid://shopify/ProductVariant/101";
const V2 = "gid://shopify/ProductVariant/102";
const V3 = "gid://shopify/ProductVariant/103";
const PREFIX = "variant-inventory:v1:";

function variant(id = V1, { cost = "4.50", value = 2.5, unit = "GRAMS", productId = PRODUCT_ID } = {}) {
  return {
    id,
    product: { id: productId },
    inventoryItem: {
      id: `gid://shopify/InventoryItem/${id.split("/").at(-1)}`,
      unitCost: cost === null ? null : { amount: cost, currencyCode: "USD" },
      measurement: { weight: { value, unit } },
    },
  };
}

function edit(field, oldValue, newValue, variantId = V1, extra = {}) {
  return { variantId, field, oldValue, newValue, ...extra };
}

// This mock permits only the two actual named read queries. It resolves nodes by
// requested IDs (never by response order) and honors their conditional fields.
// No authentication, database, API client, mutation, or external request is used.
function mockAdmin({ before = [variant()], saved = before, beforeResult, verifyResult } = {}) {
  const projectNodes = (nodes, variables) => variables.ids.map((id) => {
    const source = nodes.find((node) => node?.id === id);
    if (!source) return null;
    const node = structuredClone(source);
    if (node.inventoryItem) {
      if (!variables.includeCost) delete node.inventoryItem.unitCost;
      if (!variables.includeWeight) delete node.inventoryItem.measurement;
    }
    return node;
  });
  return {
    graphql: vi.fn(async (query, { variables } = {}) => {
      const operation = query.match(/\bquery (VariantInventoryBefore|VerifyVariantInventory)\(/)?.[1];
      if (!operation || /\bmutation\b/.test(query)) throw new Error("Unexpected GraphQL operation in inventory unit test");
      expect(variables).toEqual({
        ids: expect.any(Array), includeCost: expect.any(Boolean), includeWeight: expect.any(Boolean),
      });
      expect(query).toMatch(/nodes\(ids: \$ids\)/);
      expect(query).toMatch(/unitCost\s+@include\(if: \$includeCost\)\s*\{ amount currencyCode \}/);
      expect(query).toMatch(/measurement\s+@include\(if: \$includeWeight\)\s*\{ weight \{ value unit \} \}/);
      const override = operation === "VariantInventoryBefore" ? beforeResult : verifyResult;
      if (override instanceof Error) throw override;
      const result = override === undefined
        ? { data: { nodes: projectNodes(operation === "VariantInventoryBefore" ? before : saved, variables) } }
        : override;
      return { json: vi.fn(async () => result) };
    }),
  };
}

function expectRead(admin, operation, ids, includeCost, includeWeight, callIndex = 0) {
  const [query, options] = admin.graphql.mock.calls[callIndex];
  expect(query).toMatch(new RegExp(`query ${operation}\\(`));
  expect(options).toEqual({ variables: { ids, includeCost, includeWeight } });
}

function savedPlan({ id = V1, fields = ["cost"], cost = "8", value = 6, unit = "KILOGRAMS" } = {}) {
  const inventoryItem = {};
  if (fields.includes("cost")) inventoryItem.cost = cost;
  if (fields.some((field) => field !== "cost")) inventoryItem.measurement = { weight: { value, unit } };
  return {
    input: { id, inventoryItem }, before: {}, after: {}, productId: PRODUCT_ID, fields,
  };
}

function onePlan(options) {
  const plan = savedPlan(options);
  return new Map([[plan.input.id, plan]]);
}

describe("actual variant inventory field metadata and accessors", () => {
  it("exports only cost, weight, and weightUnit as variant-level fields with the correct categories", () => {
    expect(INVENTORY_EDIT_FIELDS).toEqual(["cost", "weight", "weightUnit"]);
    expect(VARIANT_INVENTORY_FIELDS.map(field => Object.fromEntries(Object.entries(field).filter(([key]) => key !== "accessor")))).toEqual([
      { value: "cost", label: "Cost per item", category: "numeric", level: "variant" },
      { value: "weight", label: "Weight", category: "numeric", level: "variant" },
      { value: "weightUnit", label: "Weight Unit", category: "select", level: "variant", options: WEIGHT_UNITS },
    ]);
  });

  it("uses inventoryItem.unitCost.amount and measurement.weight rather than legacy variant fields", () => {
    const node = { ...variant(), cost: "999", weight: 999, weightUnit: "POUNDS", unitCost: "999" };
    expect(VARIANT_INVENTORY_FIELDS.map((field) => field.accessor(node))).toEqual(["4.50", "2.5", "GRAMS"]);
  });

  it.each(["0.00", "17.35", 0])("preserves the actual unitCost.amount %j", (amount) => {
    expect(VARIANT_INVENTORY_FIELDS[0].accessor(variant(V1, { cost: amount }))).toBe(amount);
  });

  it("does not turn zero cost or zero weight into an empty value", () => {
    expect(VARIANT_INVENTORY_FIELDS.map((field) => field.accessor(variant(V1, { cost: "0", value: 0, unit: "OUNCES" }))))
      .toEqual(["0", "0", "OUNCES"]);
  });

  it.each([{}, { inventoryItem: null }, { inventoryItem: {} }, {
    inventoryItem: { unitCost: null, measurement: { weight: null } },
  }])("returns blank accessors for unavailable inventory data: %j", (node) => {
    expect(VARIANT_INVENTORY_FIELDS.map((field) => field.accessor(node))).toEqual(["", "", ""]);
  });

  it("exports GraphQL enum options and human-readable unit labels, not labels as enum values", () => {
    expect(WEIGHT_UNITS).toEqual(["GRAMS", "KILOGRAMS", "OUNCES", "POUNDS"]);
    expect(WEIGHT_UNIT_LABELS).toEqual({ GRAMS: "g", KILOGRAMS: "kg", OUNCES: "oz", POUNDS: "lb" });
  });
});

describe("nonNegativeNumber and encoded inventory history", () => {
  it.each([[0, 0], ["0", 0], ["0.00", 0], ["12.50", 12.5], [" 2.5 ", 2.5], [3.75, 3.75]])(
    "normalizes valid numeric input %j to %j", (input, expected) => {
      expect(nonNegativeNumber(input, "Weight")).toBe(expected);
    },
  );

  it.each(["", "  ", null, undefined, false, true, {}, [], -1, "-0.1", Infinity, -Infinity, NaN, "Infinity", "NaN", "2kg"])(
    "rejects invalid numeric input %j", (input) => {
      expect(() => nonNegativeNumber(input, "Weight")).toThrow(/Weight (needs a number|must be a finite number of zero or more)/);
    },
  );

  it.each([null, 0, "0.00", "12.50"])("round-trips cost %j without losing zero or null", (value) => {
    const encoded = encodeInventoryValue("cost", value);
    expect(encoded.startsWith(PREFIX)).toBe(true);
    expect(JSON.parse(encoded.slice(PREFIX.length))).toEqual({ field: "cost", value });
    expect(decodeInventoryValue(encoded)).toEqual({ field: "cost", value });
    expect(displayInventoryValue(encoded)).toBe(value === null ? "(not set)" : String(value));
  });

  it.each(WEIGHT_UNITS)("records the full numeric weight and %s enum for both weight history fields", (unit) => {
    for (const field of ["weight", "weightUnit"]) {
      const encoded = encodeInventoryValue(field, 0, unit);
      expect(decodeInventoryValue(encoded)).toEqual({ field, value: 0, unit });
      expect(displayInventoryValue(encoded)).toBe(field === "weightUnit" ? WEIGHT_UNIT_LABELS[unit] : `0 ${WEIGHT_UNIT_LABELS[unit]}`);
    }
  });

  it("displays a nonzero weight with its own unit", () => {
    expect(displayInventoryValue(encodeInventoryValue("weight", 12.5, "OUNCES"))).toBe("12.5 oz");
  });

  it.each([
    null, undefined, 0, "", "ordinary value", "variant-inventory:v2:{}", `${PREFIX}{broken`,
    `${PREFIX}null`, `${PREFIX}[]`, `${PREFIX}{}`, `${PREFIX}{"field":"tracked","value":1}`,
    `${PREFIX}{"field":"cost","value":""}`, `${PREFIX}{"field":"cost","value":-1}`,
    `${PREFIX}{"field":"cost","value":"NaN"}`, `${PREFIX}{"field":"cost"}`,
    `${PREFIX}{"field":"weight","value":-1,"unit":"GRAMS"}`,
    `${PREFIX}{"field":"weight","value":"2","unit":"GRAMS"}`,
    `${PREFIX}{"field":"weight","value":null,"unit":"GRAMS"}`,
    `${PREFIX}{"field":"weight","value":2,"unit":"kg"}`,
    `${PREFIX}{"field":"weightUnit","value":2}`,
  ])("does not decode malformed, unsupported, or invalid inventory history %j", (value) => {
    expect(decodeInventoryValue(value)).toBeNull();
    expect(displayInventoryValue(value)).toBe(value);
  });
});

describe("prepareVariantInventoryChanges: read-before-write plans", () => {
  it("returns an empty map without reading Shopify when there are no edits", async () => {
    const admin = mockAdmin();
    expect(await prepareVariantInventoryChanges(admin, PRODUCT_ID, [])).toEqual(new Map());
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it("preflights cost-only changes through VariantInventoryBefore and never writes or requests weight", async () => {
    const node = variant();
    delete node.inventoryItem.measurement;
    const admin = mockAdmin({ before: [node] });
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, [edit("cost", "4.5", "7.250")]);
    expectRead(admin, "VariantInventoryBefore", [V1], true, false);
    expect(admin.graphql).toHaveBeenCalledTimes(1);
    expect(plans.get(V1)).toEqual({
      input: { id: V1, inventoryItem: { cost: "7.25" } },
      before: { cost: encodeInventoryValue("cost", "4.50") },
      after: { cost: encodeInventoryValue("cost", "7.25") },
      productId: PRODUCT_ID, fields: ["cost"],
    });
  });

  it.each(WEIGHT_UNITS)("weight-only edits preserve the actual %s unit, never a hardcoded POUNDS default", async (unit) => {
    const node = variant(V1, { unit });
    delete node.inventoryItem.unitCost;
    const admin = mockAdmin({ before: [node] });
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, [edit("weight", "2.500", "12.75")]);
    expectRead(admin, "VariantInventoryBefore", [V1], false, true);
    expect(plans.get(V1).input).toEqual({ id: V1, inventoryItem: { measurement: { weight: { value: 12.75, unit } } } });
    expect(decodeInventoryValue(plans.get(V1).before.weight)).toEqual({ field: "weight", value: 2.5, unit });
    expect(decodeInventoryValue(plans.get(V1).after.weight)).toEqual({ field: "weight", value: 12.75, unit });
  });

  it.each(WEIGHT_UNITS)("unit-only changes to %s preserve the numeric weight without conversion", async (unit) => {
    const admin = mockAdmin({ before: [variant(V1, { value: 13.125, unit: "OUNCES" })] });
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, [edit("weightUnit", "OUNCES", unit)]);
    expectRead(admin, "VariantInventoryBefore", [V1], false, true);
    expect(plans.get(V1).input).toEqual({ id: V1, inventoryItem: { measurement: { weight: { value: 13.125, unit } } } });
    expect(decodeInventoryValue(plans.get(V1).before.weightUnit)).toEqual({ field: "weightUnit", value: 13.125, unit: "OUNCES" });
    expect(decodeInventoryValue(plans.get(V1).after.weightUnit)).toEqual({ field: "weightUnit", value: 13.125, unit });
  });

  it.each([
    [["cost", "weight", "weightUnit"]], [["weightUnit", "cost", "weight"]], [["weight", "weightUnit", "cost"]],
  ])("combines edits in order %j and merges them without losing tracked or other variant input", async (order) => {
    const edits = {
      cost: edit("cost", "4.50", "9.75"),
      weight: edit("weight", "2.5", "0", V1, { oldUnit: "GRAMS", oldWeight: 2.5 }),
      weightUnit: edit("weightUnit", "GRAMS", "KILOGRAMS", V1, { oldWeight: 2.5 }),
    };
    const admin = mockAdmin();
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, order.map((field) => edits[field]));
    expectRead(admin, "VariantInventoryBefore", [V1], true, true);
    const plan = plans.get(V1);
    expect(plan.input).toEqual({ id: V1, inventoryItem: { cost: "9.75", measurement: { weight: { value: 0, unit: "KILOGRAMS" } } } });
    expect(new Set(plan.fields)).toEqual(new Set(INVENTORY_EDIT_FIELDS));
    for (const field of ["weight", "weightUnit"]) {
      expect(decodeInventoryValue(plan.before[field])).toEqual({ field, value: 2.5, unit: "GRAMS" });
      expect(decodeInventoryValue(plan.after[field])).toEqual({ field, value: 0, unit: "KILOGRAMS" });
    }
    const variantInput = { id: V1, barcode: "123", inventoryItem: { tracked: true, sku: "KEEP-SKU" } };
    const originalPlan = structuredClone(plan);
    mergeVariantInventoryInput(variantInput, plan);
    expect(variantInput).toEqual({
      id: V1, barcode: "123", inventoryItem: {
        tracked: true, sku: "KEEP-SKU", cost: "9.75", measurement: { weight: { value: 0, unit: "KILOGRAMS" } },
      },
    });
    expect(plan).toEqual(originalPlan);
  });

  it("merges inventory edits into a variant input that has no existing inventoryItem", () => {
    const input = { id: V1, price: "19.99" };
    mergeVariantInventoryInput(input, savedPlan());
    expect(input).toEqual({ id: V1, price: "19.99", inventoryItem: { cost: "8" } });
  });

  it("requests only distinct selected IDs, never changes an unselected sibling, and leaves source records untouched", async () => {
    const nodes = [variant(V1), variant(V2, { cost: "100", value: 50 }), variant(V3, { unit: "KILOGRAMS" })];
    const originals = structuredClone(nodes);
    const admin = mockAdmin({ before: nodes });
    const changes = [edit("weight", "2.5", "8", V3), edit("cost", "4.50", "6", V1), edit("weightUnit", "KILOGRAMS", "OUNCES", V3)];
    const originalChanges = structuredClone(changes);
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, changes);
    expectRead(admin, "VariantInventoryBefore", [V3, V1], true, true);
    expect([...plans.keys()]).toEqual([V3, V1]);
    expect(plans.has(V2)).toBe(false);
    expect(plans.get(V3).input.inventoryItem).toEqual({ measurement: { weight: { value: 8, unit: "OUNCES" } } });
    expect(plans.get(V1).input.inventoryItem).toEqual({ cost: "6" });
    expect(nodes).toEqual(originals);
    expect(changes).toEqual(originalChanges);
  });

  it("does not create a sibling plan even if Shopify returns an extra unrequested node", async () => {
    const admin = mockAdmin({ beforeResult: { data: { nodes: [variant(V2), variant(V1)] } } });
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, [edit("cost", "4.50", "6")]);
    expect([...plans.keys()]).toEqual([V1]);
  });

  it("sets zero cost from an unset cost using an empty old UI value and records old null", async () => {
    const admin = mockAdmin({ before: [variant(V1, { cost: null })] });
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, [edit("cost", "", "0")]);
    expect(plans.get(V1).input.inventoryItem).toEqual({ cost: "0" });
    expect(decodeInventoryValue(plans.get(V1).before.cost)).toEqual({ field: "cost", value: null });
    expect(decodeInventoryValue(plans.get(V1).after.cost)).toEqual({ field: "cost", value: "0" });
  });

  it("accepts zero current weight and preserves zero during a unit-only edit", async () => {
    const admin = mockAdmin({ before: [variant(V1, { value: 0, unit: "GRAMS" })] });
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, [edit("weightUnit", "GRAMS", "POUNDS", V1, { oldWeight: 0 })]);
    expect(plans.get(V1).input.inventoryItem).toEqual({ measurement: { weight: { value: 0, unit: "POUNDS" } } });
    expect(decodeInventoryValue(plans.get(V1).before.weightUnit)).toEqual({ field: "weightUnit", value: 0, unit: "GRAMS" });
  });
});

describe("inventory preflight validation and optimistic concurrency", () => {
  it.each(["cost", "weight", "weightUnit"])("rejects a repeated %s field for the same variant", async (field) => {
    const values = { cost: ["4.50", "8"], weight: ["2.5", "8"], weightUnit: ["GRAMS", "OUNCES"] };
    const change = edit(field, ...values[field]);
    await expect(prepareVariantInventoryChanges(mockAdmin(), PRODUCT_ID, [change, { ...change }]))
      .rejects.toThrow(new RegExp(`Use one ${field} modification per edit`));
  });

  it("allows the same field once per different selected variant", async () => {
    const admin = mockAdmin({ before: [variant(V1), variant(V2)] });
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, [edit("cost", "4.50", "8", V1), edit("cost", "4.50", "9", V2)]);
    expect([...plans.values()].map((plan) => plan.input.inventoryItem.cost)).toEqual(["8", "9"]);
  });

  it("rejects fields outside the actual inventory-edit exports", async () => {
    await expect(prepareVariantInventoryChanges(mockAdmin(), PRODUCT_ID, [edit("price", "4.50", "8")]))
      .rejects.toThrow(/Unsupported variant inventory field/);
  });

  it.each(["cost", "weight"])("rejects invalid new values for %s without producing a plan", async (field) => {
    for (const value of ["", " ", null, undefined, false, true, [], {}, -1, "-0.1", NaN, Infinity, "Infinity", "NaN", "1kg"]) {
      await expect(prepareVariantInventoryChanges(mockAdmin(), PRODUCT_ID, [edit(field, field === "cost" ? "4.50" : "2.5", value)]))
        .rejects.toThrow(/needs a number|finite number of zero or more/);
    }
  });

  it.each(["g", "kg", "oz", "lb", "grams", "STONE", "", null, undefined, 0])("rejects a non-enum weight unit %j", async (unit) => {
    await expect(prepareVariantInventoryChanges(mockAdmin(), PRODUCT_ID, [edit("weightUnit", "GRAMS", unit)]))
      .rejects.toThrow(/Weight Unit must be g, kg, oz or lb/);
  });

  it.each([
    ["missing variant", []],
    ["missing inventory item", [{ ...variant(), inventoryItem: null }]],
    ["wrong product", [variant(V1, { productId: OTHER_PRODUCT_ID })]],
    ["missing product", [{ ...variant(), product: null }]],
  ])("rejects %s rather than editing another variant or guessing inventory data", async (_label, nodes) => {
    await expect(prepareVariantInventoryChanges(mockAdmin({ before: nodes }), PRODUCT_ID, [edit("cost", "4.50", "8")]))
      .rejects.toThrow(/selected variant is missing or belongs to another product/);
  });

  it("reports denied cost access when unitCost is absent instead of treating it as a null cost", async () => {
    const node = variant();
    delete node.inventoryItem.unitCost;
    await expect(prepareVariantInventoryChanges(mockAdmin({ before: [node] }), PRODUCT_ID, [edit("cost", "", "8")]))
      .rejects.toThrow(/Cost is unavailable.*View product costs permission/);
  });

  it.each([
    null, {}, { weight: null }, { weight: { value: 2.5 } },
    { weight: { value: 2.5, unit: "kg" } }, { weight: { value: "2.5", unit: "GRAMS" } },
    { weight: { value: null, unit: "GRAMS" } }, { weight: { value: NaN, unit: "GRAMS" } },
    { weight: { value: Infinity, unit: "GRAMS" } },
  ])("rejects unavailable or invalid current measurement %j without guessing pounds", async (measurement) => {
    const node = variant();
    node.inventoryItem.measurement = measurement;
    await expect(prepareVariantInventoryChanges(mockAdmin({ before: [node] }), PRODUCT_ID, [edit("weight", "2.5", "8")]))
      .rejects.toThrow(/Current weight and unit are unavailable.*no weight was guessed/);
  });

  it.each(["3.50", "", encodeInventoryValue("cost", "3.50"), encodeInventoryValue("cost", null)])(
    "rejects a stale old cost %j", async (oldValue) => {
      await expect(prepareVariantInventoryChanges(mockAdmin(), PRODUCT_ID, [edit("cost", oldValue, "8")]))
        .rejects.toThrow(/Variant cost changed since this edit was prepared/);
    },
  );

  it("does not mistake zero cost for an unset old cost", async () => {
    await expect(prepareVariantInventoryChanges(mockAdmin({ before: [variant(V1, { cost: "0" })] }), PRODUCT_ID, [edit("cost", "", "8")]))
      .rejects.toThrow(/Variant cost changed/);
    await expect(prepareVariantInventoryChanges(mockAdmin({ before: [variant(V1, { cost: null })] }), PRODUCT_ID, [edit("cost", "0", "8")]))
      .rejects.toThrow(/Variant cost changed/);
  });

  it.each([
    edit("weight", "3", "8"), edit("weightUnit", "OUNCES", "KILOGRAMS"),
    edit("weight", "2.5", "8", V1, { oldUnit: "OUNCES" }),
    edit("weightUnit", "GRAMS", "OUNCES", V1, { oldWeight: 0 }),
    edit("weight", encodeInventoryValue("weight", 2.5, "POUNDS"), "8"),
    edit("weightUnit", encodeInventoryValue("weightUnit", 3, "GRAMS"), "OUNCES"),
  ])("rejects stale weight, unit, or companion snapshot data: %j", async (change) => {
    await expect(prepareVariantInventoryChanges(mockAdmin(), PRODUCT_ID, [change]))
      .rejects.toThrow(/Variant weight or unit changed since this edit was prepared/);
  });

  it.each([
    edit("cost", encodeInventoryValue("weight", 2.5, "GRAMS"), "8"),
    edit("cost", "4.50", encodeInventoryValue("weightUnit", 2.5, "GRAMS")),
    edit("weight", encodeInventoryValue("weightUnit", 2.5, "GRAMS"), "8"),
    edit("weightUnit", "GRAMS", encodeInventoryValue("weight", 2.5, "GRAMS")),
  ])("rejects an encoded old or new snapshot for a different field: %j", async (change) => {
    await expect(prepareVariantInventoryChanges(mockAdmin(), PRODUCT_ID, [change]))
      .rejects.toThrow(/history field does not match this undo request/);
  });

  it.each([
    { errors: [{ message: "Access denied for unitCost" }, { message: "Missing read_inventory scope" }] },
    { data: null }, { data: {} }, { data: { nodes: null } }, { data: { nodes: {} } },
  ])("fails closed on denied or malformed preflight responses: %j", async (beforeResult) => {
    const error = beforeResult.errors ? /Access denied for unitCost; Missing read_inventory scope/ : /Could not read variant cost\/weight.*permissions/;
    await expect(prepareVariantInventoryChanges(mockAdmin({ beforeResult }), PRODUCT_ID, [edit("cost", "4.50", "8")]))
      .rejects.toThrow(error);
  });

  it("propagates a preflight transport error", async () => {
    await expect(prepareVariantInventoryChanges(mockAdmin({ beforeResult: new Error("Offline") }), PRODUCT_ID, [edit("cost", "4.50", "8")]))
      .rejects.toThrow("Offline");
  });
});

describe("encoded before/after undo plans", () => {
  it.each([null, "0"])("round-trips combined cost/weight/unit undo with initial cost %j and zero weight", async (initialCost) => {
    const original = variant(V1, { cost: initialCost, value: 0, unit: "GRAMS" });
    const changes = [
      edit("cost", initialCost ?? "", "6.25"), edit("weight", "0", "7.5"), edit("weightUnit", "GRAMS", "KILOGRAMS"),
    ];
    const forward = (await prepareVariantInventoryChanges(mockAdmin({ before: [original] }), PRODUCT_ID, changes)).get(V1);
    expect(decodeInventoryValue(forward.before.cost)).toEqual({ field: "cost", value: initialCost });
    for (const field of ["weight", "weightUnit"]) {
      expect(decodeInventoryValue(forward.before[field])).toEqual({ field, value: 0, unit: "GRAMS" });
      expect(decodeInventoryValue(forward.after[field])).toEqual({ field, value: 7.5, unit: "KILOGRAMS" });
    }
    const updated = variant(V1, { cost: "6.250", value: 7.5, unit: "KILOGRAMS" });
    const undoChanges = [...forward.fields].reverse().map((field) => edit(field, forward.after[field], forward.before[field]));
    const undo = (await prepareVariantInventoryChanges(mockAdmin({ before: [updated] }), PRODUCT_ID, undoChanges)).get(V1);
    expect(undo.input).toEqual({
      id: V1, inventoryItem: { cost: initialCost, measurement: { weight: { value: 0, unit: "GRAMS" } } },
    });
    for (const field of ["weight", "weightUnit"]) {
      expect(decodeInventoryValue(undo.after[field])).toEqual({ field, value: 0, unit: "GRAMS" });
    }
    expect(decodeInventoryValue(undo.after.cost)).toEqual({ field: "cost", value: initialCost });
    const admin = mockAdmin({ saved: [original] });
    await expect(verifyVariantInventoryChanges(admin, new Map([[V1, undo]]))).resolves.toBeUndefined();
    expectRead(admin, "VerifyVariantInventory", [V1], true, true);
  });

  it.each(["weight", "weightUnit"])("restores the full zero weight and original unit for a single encoded %s undo", async (field) => {
    const admin = mockAdmin({ before: [variant(V1, { value: 5, unit: "POUNDS" })] });
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, [edit(
      field, encodeInventoryValue(field, 5, "POUNDS"), encodeInventoryValue(field, 0, "OUNCES"),
    )]);
    expect(plans.get(V1).input.inventoryItem).toEqual({ measurement: { weight: { value: 0, unit: "OUNCES" } } });
  });

  it.each([[1, "GRAMS"], [0, "OUNCES"]])("rejects inconsistent simultaneous undo snapshots (%j, %s)", async (value, unit) => {
    const changes = [
      edit("weight", encodeInventoryValue("weight", 2.5, "GRAMS"), encodeInventoryValue("weight", 0, "GRAMS")),
      edit("weightUnit", encodeInventoryValue("weightUnit", 2.5, "GRAMS"), encodeInventoryValue("weightUnit", value, unit)),
    ];
    await expect(prepareVariantInventoryChanges(mockAdmin(), PRODUCT_ID, changes)).rejects.toThrow(/Conflicting weight undo snapshots/);
  });

  it("rejects undo when a companion unit changed after the history snapshot", async () => {
    const admin = mockAdmin({ before: [variant(V1, { value: 5, unit: "OUNCES" })] });
    await expect(prepareVariantInventoryChanges(admin, PRODUCT_ID, [edit(
      "weight", encodeInventoryValue("weight", 5, "GRAMS"), encodeInventoryValue("weight", 0, "GRAMS"),
    )])).rejects.toThrow(/Variant weight or unit changed/);
  });
});

describe("verifyVariantInventoryChanges: authoritative named read-back", () => {
  it("does not request verification for an empty plan map", async () => {
    const admin = mockAdmin();
    await expect(verifyVariantInventoryChanges(admin, new Map())).resolves.toBeUndefined();
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it.each([
    [["cost"], true, false], [["weight"], false, true], [["weightUnit"], false, true],
    [["cost", "weight", "weightUnit"], true, true],
  ])("requests only the fields needed for %j with conditional booleans", async (fields, includeCost, includeWeight) => {
    const node = variant(V1, { cost: "8.000", value: 6, unit: "KILOGRAMS" });
    if (!includeCost) delete node.inventoryItem.unitCost;
    if (!includeWeight) delete node.inventoryItem.measurement;
    const admin = mockAdmin({ saved: [node] });
    await expect(verifyVariantInventoryChanges(admin, onePlan({ fields }))).resolves.toBeUndefined();
    expectRead(admin, "VerifyVariantInventory", [V1], includeCost, includeWeight);
    expect(admin.graphql).toHaveBeenCalledTimes(1);
  });

  it("verifies only selected IDs across mixed cost and weight plans even with reordered responses", async () => {
    const plans = new Map([
      [V3, savedPlan({ id: V3, fields: ["weight"], value: 0, unit: "OUNCES" })],
      [V1, savedPlan({ id: V1, cost: "8" })],
    ]);
    const admin = mockAdmin({ verifyResult: { data: { nodes: [variant(V1, { cost: "8.00" }), variant(V2), variant(V3, { value: 0, unit: "OUNCES" })] } } });
    await expect(verifyVariantInventoryChanges(admin, plans)).resolves.toBeUndefined();
    expectRead(admin, "VerifyVariantInventory", [V3, V1], true, true);
  });

  it.each([["0", "0.00"], ["8.5", "8.5000"], [null, null]])("confirms numerically equivalent or null saved cost %j / %j", async (cost, savedCost) => {
    const admin = mockAdmin({ saved: [variant(V1, { cost: savedCost })] });
    await expect(verifyVariantInventoryChanges(admin, onePlan({ cost }))).resolves.toBeUndefined();
  });

  it.each([["8", "9"], ["0", null], [null, "0"], ["8", "not-a-number"]])("rejects mismatched saved cost %j / %j", async (cost, savedCost) => {
    const admin = mockAdmin({ saved: [variant(V1, { cost: savedCost })] });
    await expect(verifyVariantInventoryChanges(admin, onePlan({ cost }))).rejects.toThrow(/did not confirm the expected saved cost/);
  });

  it("rejects missing/denied unitCost instead of accepting it as a confirmed null cost", async () => {
    const node = variant();
    delete node.inventoryItem.unitCost;
    await expect(verifyVariantInventoryChanges(mockAdmin({ saved: [node] }), onePlan({ cost: null })))
      .rejects.toThrow(/did not confirm the expected saved cost/);
  });

  it.each(["weight", "weightUnit"])("checks both the saved numeric weight AND enum for a %s plan", async (field) => {
    for (const node of [variant(V1, { value: 7, unit: "KILOGRAMS" }), variant(V1, { value: 6, unit: "POUNDS" })]) {
      await expect(verifyVariantInventoryChanges(mockAdmin({ saved: [node] }), onePlan({ fields: [field] })))
        .rejects.toThrow(/did not confirm the expected saved weight and unit/);
    }
  });

  it("accepts a saved zero numeric weight without conversion", async () => {
    await expect(verifyVariantInventoryChanges(mockAdmin({ saved: [variant(V1, { value: 0, unit: "GRAMS" })] }), onePlan({ fields: ["weight"], value: 0, unit: "GRAMS" })))
      .resolves.toBeUndefined();
  });

  it.each([
    null, {}, { weight: null }, { weight: { value: "6", unit: "KILOGRAMS" } },
    { weight: { value: NaN, unit: "KILOGRAMS" } }, { weight: { value: Infinity, unit: "KILOGRAMS" } },
    { weight: { value: null, unit: "KILOGRAMS" } }, { weight: { value: 6, unit: "kg" } },
  ])("rejects invalid or denied saved measurement %j", async (measurement) => {
    const node = variant();
    node.inventoryItem.measurement = measurement;
    await expect(verifyVariantInventoryChanges(mockAdmin({ saved: [node] }), onePlan({ fields: ["weight"] })))
      .rejects.toThrow(/Current weight and unit are unavailable/);
  });

  it.each([
    ["missing saved variant", []], ["missing inventory item", [{ ...variant(), inventoryItem: null }]],
    ["wrong saved product", [variant(V1, { productId: OTHER_PRODUCT_ID })]],
    ["missing saved product", [{ ...variant(), product: null }]],
  ])("rejects %s", async (_label, saved) => {
    await expect(verifyVariantInventoryChanges(mockAdmin({ saved }), onePlan())).rejects.toThrow(/did not confirm the saved variant inventory data/);
  });

  it.each([
    { errors: [{ message: "Access denied for unitCost" }, { message: "Inventory permission denied" }] },
    { data: null }, { data: {} }, { data: { nodes: null } }, { data: { nodes: "invalid" } },
  ])("rejects denied or malformed verification response %j", async (verifyResult) => {
    const error = verifyResult.errors ? /Access denied for unitCost; Inventory permission denied/ : /Could not read variant cost\/weight.*permissions/;
    await expect(verifyVariantInventoryChanges(mockAdmin({ verifyResult }), onePlan())).rejects.toThrow(error);
  });

  it("propagates a verification transport error rather than reporting success", async () => {
    await expect(verifyVariantInventoryChanges(mockAdmin({ verifyResult: new Error("Read-back unavailable") }), onePlan()))
      .rejects.toThrow("Read-back unavailable");
  });
});

describe("inventory query chunking at Shopify's 250-ID boundary", () => {
  it.each([250, 251])("chunks both named preflight and verification queries for %i selected variants", async (count) => {
    const nodes = Array.from({ length: count }, (_, index) => variant(`gid://shopify/ProductVariant/${index}`, { cost: "4.50" }));
    const changes = nodes.map((node) => edit("cost", "4.50", "8", node.id));
    const admin = mockAdmin({ before: nodes, saved: nodes.map((node) => variant(node.id, { cost: "8.00" })) });
    const plans = await prepareVariantInventoryChanges(admin, PRODUCT_ID, changes);
    expect(plans.size).toBe(count);
    const chunks = [];
    for (let offset = 0; offset < nodes.length; offset += 250) chunks.push(nodes.slice(offset, offset + 250).map((node) => node.id));
    expect(admin.graphql).toHaveBeenCalledTimes(chunks.length);
    chunks.forEach((ids, index) => expectRead(admin, "VariantInventoryBefore", ids, true, false, index));
    await expect(verifyVariantInventoryChanges(admin, plans)).resolves.toBeUndefined();
    expect(admin.graphql).toHaveBeenCalledTimes(chunks.length * 2);
    chunks.forEach((ids, index) => expectRead(admin, "VerifyVariantInventory", ids, true, false, chunks.length + index));
    for (const [, { variables }] of admin.graphql.mock.calls) expect(variables.ids.length).toBeLessThanOrEqual(250);
  });
});
