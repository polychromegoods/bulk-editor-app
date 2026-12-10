import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { buildSizeCatalog, sizePriceRows, sizePriceProblem } from "../app/lib/size-pricing.js";
import { VARIANT_TITLE_FIELD } from "../app/lib/variant-title.js";
import { VARIANT_INVENTORY_FIELDS } from "../app/lib/variant-inventory.js";

// Execute the route's real expressions in isolation. This avoids copying its
// calculation logic and stays independent of selection-state hook ordering.
const source = readFileSync(new URL("../app/routes/app.bulk-edit.jsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("app.bulk-edit.jsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
const component = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.body?.statements.some(statement =>
  ts.isVariableStatement(statement) && statement.declarationList.declarations.some(item => item.name.getText(ast) === "changes"),
));
function declaration(statements, name) {
  for (const statement of statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const found = statement.declarationList.declarations.find(node => node.name.getText(ast) === name);
    if (found) return found;
  }
  throw new Error(`Missing route declaration ${name}`);
}
const baseFields = new Function("VARIANT_TITLE_FIELD", "VARIANT_INVENTORY_FIELDS",
  `return (${declaration(ast.statements, "BASE_EDITABLE_FIELDS").initializer.getText(ast)});`,
)(VARIANT_TITLE_FIELD, VARIANT_INVENTORY_FIELDS);
const getFieldDefSource = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "getFieldDef").getText(ast);
const planNames = ["calcValue", "getMetafieldValue", "weightContext", "changes", "changedProductCount", "unchangedProductCount", "livePreview", "priceImpact", "confirmExecute"];
const planSource = planNames.map(name => `const ${declaration(component.body.statements, name).getText(ast)};`).join("\n");

const variant = (id, overrides = {}) => ({
  id, title: "15 oz", price: "20.00", compareAtPrice: null, sku: "old-sku", barcode: "123", inventoryQuantity: 4,
  selectedOptions: [{ name: "Size", value: "15 oz" }],
  inventoryItem: { id: `item-${id}`, tracked: true, unitCost: { amount: "2.00" }, measurement: { weight: { value: 1.25, unit: "KILOGRAMS" } } },
  ...overrides,
});
const product = (id, variants = [variant(`v-${id}`)], overrides = {}) => ({
  id, title: `Product ${id}`, handle: `old-${id}`, vendor: "Acme", tags: ["old"], status: "ACTIVE",
  variants: { edges: variants.map(node => ({ node })) }, ...overrides,
});
const mod = (field, value, overrides = {}) => ({ field, value, type: "exact", rounding: "none", ...overrides });
function plan(overrides = {}) {
  const selected = overrides.selected || [product("p1")];
  const sizeCatalog = buildSizeCatalog(selected, overrides.excludedVariantIds || new Set());
  const context = {
    isSizePricing: m => m.type === "by_size" && m.field === "price",
    sizeCatalog, sizePriceRows, sizeErrors: (overrides.modifications || []).filter(m => m.type === "by_size").map(m => sizePriceProblem(sizeCatalog, m)).filter(Boolean),
    useCallback: fn => fn,
    useMemo: fn => fn(),
    EDITABLE_FIELDS: baseFields,
    allFields: baseFields,
    selected,
    excludedVariantIds: new Set(),
    modifications: [mod("price", "15")],
    step: 3,
    lockedSelection: { scope: { version: 1, products: selected.map(item => ({ id: item.id, variantIds: item.variants.edges.map(({ node }) => node.id) })) } },
    editName: "Regression edit",
    conflictingRows: false,
    priceAudit: null,
    sizeBatchError: null,
    titleValidationErrors: [],
    inventoryValidationErrors: [],
    shopify: { toast: { show: vi.fn() } },
    fetcher: { submit: vi.fn() },
    setShowConfirmDialog: vi.fn(),
    setLastChanges: vi.fn(),
    setNetworkError: vi.fn(),
    setExecutionProgress: vi.fn(),
    ...overrides,
  };
  const result = new Function(...Object.keys(context), `${getFieldDefSource}\n${planSource}\nreturn { changes, changedProductCount, unchangedProductCount, livePreview, priceImpact, confirmExecute };`)(...Object.values(context));
  return { ...context, ...result };
}

describe("Bulk Edit canonical change plan", () => {
  it("uses the same full plan in Configure and Review, including compare-at, redirect, cost, title, and weight metadata", () => {
    const selected = [product("p1", [variant("included", { inventoryItem: {
      id: "item-included", tracked: true, unitCost: null, measurement: { weight: { value: 1.25, unit: "KILOGRAMS" } },
    } }), variant("excluded")])];
    const modifications = [
      mod("price", "25", { type: "decrease_percent", rounding: "99", compareAtOption: "current" }),
      mod("handle", "new-handle", { type: "set", createRedirect: false }),
      mod("variantTitle", "20", { type: "find_replace", value: "15", value2: "20" }),
      mod("cost", "0"), mod("weight", "12.5"), mod("weightUnit", "GRAMS", { type: "set" }),
    ];
    const options = { selected, modifications, excludedVariantIds: new Set(["excluded"]) };
    const configure = plan({ ...options, step: 2 });
    const review = plan({ ...options, step: 3 });
    expect(configure.changes).toEqual(review.changes);
    expect(review.changes).toHaveLength(7);
    expect(review.changes.map(change => change.variantId)).not.toContain("excluded");
    expect(review.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "price", oldValue: "20.00", newValue: "15.99", modificationType: "decrease_percent" }),
      expect.objectContaining({ field: "compareAtPrice", oldValue: "", newValue: "20.00", modificationType: "exact" }),
      expect.objectContaining({ field: "handle", createRedirect: false, variantId: null }),
      expect.objectContaining({ field: "variantTitle", oldValue: "15 oz", newValue: "20 oz" }),
      expect.objectContaining({ field: "cost", oldValue: "", newValue: "0.00" }),
      expect.objectContaining({ field: "weight", oldValue: "1.25", newValue: "12.5", oldUnit: "KILOGRAMS", newUnit: "GRAMS", oldWeight: 1.25 }),
    ]));
  });

  it("preserves a blank direct compare-at value and can review a new compare-at when the price itself is unchanged", () => {
    expect(plan({ modifications: [mod("compareAtPrice", "0")] }).changes).toMatchObject([{field:"compareAtPrice",oldValue:"",newValue:"0.00"}]);
    expect(plan({ modifications: [mod("price", "20", {compareAtOption:"current"})] }).changes).toMatchObject([{field:"compareAtPrice",oldValue:"",newValue:"20.00"}]);
  });

  it("previews exactly the first ten canonical rows without limiting to the first eight products", () => {
    const selected = Array.from({ length: 12 }, (_, index) => product(`p${index + 1}`));
    const result = plan({ selected, step: 2 });
    expect(result.changes).toHaveLength(12);
    expect(result.livePreview).toEqual(result.changes.slice(0, 10));
    expect(result.livePreview).toHaveLength(10);
    expect(result.livePreview[9].productId).toBe("p10");
    expect(result.livePreview[0]).toBe(result.changes[0]);
  });

  it("finds preview rows after eight unchanged products", () => {
    const selected = Array.from({ length: 9 }, (_, index) => product(`p${index}`, [variant(`v${index}`, { price: index < 8 ? "15.00" : "20.00" })]));
    const result = plan({ selected, step: 2 });
    expect(result.livePreview).toHaveLength(1);
    expect(result.livePreview[0].productId).toBe("p8");
  });

  it.each([false, true, undefined])("preserves handle createRedirect=%s in the plan and actual submitted JSON", createRedirect => {
    const result = plan({ modifications: [mod("handle", "new-handle", { type: "set", createRedirect })] });
    result.confirmExecute();
    const payload = result.fetcher.submit.mock.calls[0][0];
    expect(JSON.parse(payload.changes)).toEqual(result.changes);
    expect(JSON.parse(payload.changes)[0].createRedirect).toBe(createRedirect !== false);
    expect(JSON.parse(payload.selection)).toEqual(result.lockedSelection.scope);
  });

  it.each(["current", "fixed"])("includes %s compare-at rows, and excludes unselected siblings from impact", compareAtOption => {
    const result = plan({
      selected: [product("p1", [variant("included"), variant("excluded", { price: "1000.00" })])],
      excludedVariantIds: new Set(["excluded"]),
      modifications: [mod("price", "15", { compareAtOption, compareAtValue: "30.00" })],
    });
    expect(result.changes).toHaveLength(2);
    expect(result.changes[1]).toMatchObject({ field: "compareAtPrice", newValue: compareAtOption === "current" ? "20.00" : "30.00" });
    expect(result.priceImpact.netChange).toBe(compareAtOption === "current" ? "15.00" : "25.00");
  });

  it("does not invent relative changes for a blank compare-at value in preview, Review, or execution", () => {
    const result = plan({ modifications: [mod("compareAtPrice", "10", { type: "increase_fixed" })] });
    expect(result.changes).toEqual([]);
    expect(result.livePreview).toEqual([]);
    expect(result.priceImpact).toBeNull();
    result.confirmExecute();
    expect(result.fetcher.submit).not.toHaveBeenCalled();
  });

  it("retains product, tag, select, text, numeric-metafield and variant calculations", () => {
    const metafield = { value: "metafield::custom::score", label: "Score", category: "numeric", level: "product", isMetafield: true, namespace: "custom", key: "score" };
    const result = plan({
      allFields: [...baseFields, metafield],
      selected: [product("p1", [variant("included")], { metafields: { edges: [{ node: { namespace: "custom", key: "score", value: "2" } }] } })],
      modifications: [
        mod("title", "Sale", { type: "prepend" }), mod("tags", "new, old", { type: "add" }),
        mod("status", "DRAFT", { type: "set" }), mod("sku", "old", { type: "find_replace", value2: "new" }),
        mod("inventoryQuantity", "3", { type: "increase_fixed" }), mod(metafield.value, "4", { type: "increase_fixed" }),
      ],
    });
    expect(result.changes.map(({ field, newValue }) => [field, newValue])).toEqual([
      ["title", "Sale Product p1"], ["tags", "old, new"], ["status", "DRAFT"],
      ["sku", "new-sku"], ["inventoryQuantity", "7"], [metafield.value, "6"],
    ]);
  });

  it("submits precisely the reviewed plan without recomputing mutated source values and counts only changed products", () => {
    const selected = [product("changed"), product("unchanged", [variant("v-unchanged", { price: "15.00" })])];
    const result = plan({ selected });
    expect(result.changedProductCount).toBe(1);
    expect(result.unchangedProductCount).toBe(1);
    selected[0].variants.edges[0].node.price = "999.00";
    result.confirmExecute();
    expect(result.fetcher.submit).toHaveBeenCalledExactlyOnceWith({
      intent: "execute", changes: JSON.stringify(result.changes), selection: JSON.stringify(result.lockedSelection.scope), editName: "Regression edit",
    }, { method: "POST" });
    expect(result.setLastChanges).toHaveBeenCalledWith(null); // only confirmed server results can offer Undo
    expect(result.setNetworkError).toHaveBeenCalledWith(null);
    expect(result.setExecutionProgress).toHaveBeenCalledWith(expect.objectContaining({ total: 1 }));
    expect(result.changes[0].oldValue).toBe("20.00");
  });

  it.each([{ step: 1 }, { step: 2 }, { lockedSelection: null }, { lockedSelection: {} }])("blocks execution without Review and a locked scope: %j", overrides => {
    const result = plan(overrides);
    result.confirmExecute();
    expect(result.fetcher.submit).not.toHaveBeenCalled();
    expect(result.shopify.toast.show).toHaveBeenCalledWith(expect.any(String), { isError: true });
  });

  it.each(["titleValidationErrors", "inventoryValidationErrors"])("preserves %s execution guards", validation => {
    const result = plan({ [validation]: ["Unsafe edit"] });
    result.confirmExecute();
    expect(result.fetcher.submit).not.toHaveBeenCalled();
    expect(result.shopify.toast.show).toHaveBeenCalledWith("Unsafe edit", { isError: true });
  });
});
