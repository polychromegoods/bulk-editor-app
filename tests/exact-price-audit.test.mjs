import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import TestRenderer, { act } from "react-test-renderer";
import { auditExactPrice } from "../app/lib/exact-price-audit.js";
import ExactPriceAudit from "../app/components/ExactPriceAudit.jsx";
import { filterCatalog, snapshotSelection } from "../app/lib/bulk-edit-selection.js";
import { getFieldDef } from "../app/lib/business-logic.js";

// Synthetic fixtures only. No screenshots, store requests, credentials, or I/O.
const rule = (field, operator, value) => ({ field, operator, value });
const screenshotRules = [
  rule("tags", "contains", "sweatshirt"),
  rule("title", "not_contains", "hoodie"),
  rule("title", "not_contains", "youth"),
  rule("title", "not_contains", "kids"),
];
const mod = (overrides = {}) => ({ field: "price", type: "exact", value: "54", rounding: "none", compareAtOption: "none", ...overrides });
const variant = (id, price) => ({ id: `synthetic-v-${id}`, title: `Synthetic variant ${id}`, price });
const product = (id, prices = ["54.00"], overrides = {}) => ({
  id: `synthetic-p-${id}`, title: `Synthetic adult crewneck ${id}`, tags: ["sweatshirt"],
  variants: { edges: prices.map((price, index) => ({ node: variant(`${id}-${index}`, price) })) }, ...overrides,
});
function selection(products, rules = screenshotRules, uncheckedVariants = []) {
  const catalog = filterCatalog(products, rules);
  // Include stale checks from excluded products: snapshot must still omit them.
  return snapshotSelection(catalog, new Set(products.map(p => p.id)),
    new Set(products.flatMap(p => p.variants.edges.map(({ node }) => node.id)).filter(id => !uncheckedVariants.includes(id))));
}

// Run the route's actual calcValue and changes expressions, not a duplicate
// calculator. Tests stay limited to standard exact pricing (no size pricing).
const source = readFileSync(new URL("../app/routes/app.bulk-edit.jsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("app.bulk-edit.jsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
const component = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.body?.statements.some(statement =>
  ts.isVariableStatement(statement) && statement.declarationList.declarations.some(item => item.name.getText(ast) === "changes")));
function declaration(name) {
  for (const statement of component.body.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const found = statement.declarationList.declarations.find(node => node.name.getText(ast) === name);
    if (found) return `const ${found.getText(ast)};`;
  }
  throw new Error(`Missing canonical route expression ${name}`);
}
const routePlan = new Function("selected", "excludedVariantIds", "modifications", "getFieldDef", `
  const allFields = [], useCallback = fn => fn, useMemo = fn => fn();
  const sizeErrors = [], sizeCatalog = {}, isSizePricing = () => false;
  const sizePriceRows = () => { throw new Error("Size pricing is outside this test's scope"); };
  const weightContext = () => ({});
  const getMetafieldValue = () => "";
  ${declaration("calcValue")}
  ${declaration("changes")}
  return changes;
`);
function plan(snapshot, modifications = [mod()]) {
  return routePlan(snapshot.selected, snapshot.excluded, modifications, getFieldDef);
}
function audit(snapshot, changes = plan(snapshot), modifications = [mod()]) {
  return auditExactPrice(snapshot.selected, snapshot.excluded, modifications, changes);
}
function markup(value) { return renderToStaticMarkup(React.createElement(ExactPriceAudit, { audit: value })); }
const codes = result => result.discrepancies.map(item => item.code);

// Deep freeze plain snapshot records to prove the audit does not rewrite inputs.
function freeze(value) {
  if (value && typeof value === "object") { Object.freeze(value); for (const child of Object.values(value)) freeze(child); }
  return value;
}

describe("independent exact-price selection audit", () => {
  it("certifies all-$54 as a real no-op, not zero matches or a blocked preview", () => {
    const snapshot = selection([product("a", ["54", "54.0", "54.00", 54]), product("b")]);
    const changes = plan(snapshot);
    expect(changes).toEqual([]);
    const result = audit(snapshot, changes);
    expect(result).toMatchObject({ target: 54, total: 5, productCount: 2, already: 5, different: 0, unreadable: 0,
      allAlready: true, zeroMatches: false, blocked: false, expectedChangeCount: 0, plannedChangeCount: 0 });
    expect(result.distribution).toEqual([{ price: 54, count: 5, productCount: 2, isTarget: true }]);
  });

  it("audits every sibling under the exact four product filters, including the last mixed-price sibling", () => {
    const snapshot = selection([
      product("first", ["54.00", "54.00"]), product("last", ["54.00", "54.00", "58.00"]),
      product("hoodie", ["999.00"], { title: "Synthetic adult HOODIE" }),
      product("youth", ["888.00"], { title: "Synthetic YOUTH crewneck" }),
      product("kids", ["777.00"], { title: "Synthetic Kids crewneck" }),
      product("other-tag", ["666.00"], { tags: ["mug"] }),
    ]);
    expect(snapshot.selected.map(p => p.id)).toEqual(["synthetic-p-first", "synthetic-p-last"]);
    expect(snapshot.count).toBe(5);
    const changes = plan(snapshot);
    expect(changes).toEqual([expect.objectContaining({ productId: "synthetic-p-last", variantId: "synthetic-v-last-2", oldValue: "58.00", newValue: "54.00" })]);
    expect(audit(snapshot, changes)).toMatchObject({ total: 5, productCount: 2, already: 4, different: 1, blocked: false, differentProductCount: 1 });
    expect(audit(snapshot, changes).distribution).toEqual([
      { price: 54, count: 4, productCount: 2, isTarget: true },
      { price: 58, count: 1, productCount: 1, isTarget: false },
    ]);
    const missing = audit(snapshot, []);
    expect(missing.blocked).toBe(true);
    expect(missing.discrepancies).toContainEqual({ code: "missing_change", productId: "synthetic-p-last", variantId: "synthetic-v-last-2" });
  });

  it("respects explicit sibling exclusions without treating an excluded different price as already target", () => {
    const snapshot = selection([product("a", ["54.00", "58.00", "99.00"])], screenshotRules, ["synthetic-v-a-1", "synthetic-v-a-2"]);
    expect(snapshot.count).toBe(1);
    expect(audit(snapshot)).toMatchObject({ total: 1, already: 1, different: 0, excludedCount: 2, blocked: false });
    const injected = [{ productId: "synthetic-p-a", variantId: "synthetic-v-a-1", field: "price", oldValue: "58.00", newValue: "54.00" }];
    expect(codes(audit(snapshot, injected))).toContain("out_of_selection_change");
  });

  it("keeps zero selected matches distinct from a nonempty all-already selection", () => {
    const snapshot = selection([product("kids", ["54.00"], { title: "Kids sweatshirt" })]);
    expect(audit(snapshot)).toMatchObject({ total: 0, productCount: 0, allAlready: false, zeroMatches: true, blocked: false });
    expect(markup(audit(snapshot))).toContain("Zero selected variants");
    expect(markup(audit(snapshot))).not.toContain("are already");
  });

  it.each([null, undefined, "", " ", "oops", "54oops", false, true, NaN, Infinity, -1, {}, []].map(value => [value]))("never infers an unreadable price %j is zero", missing => {
    const snapshot = selection([product("missing", [missing, "0.00"])]);
    const result = audit(snapshot, [], [mod({ value: "0" })]);
    expect(result).toMatchObject({ total: 2, already: 1, different: 0, unreadable: 1, target: 0, blocked: true });
    expect(codes(result)).toContain("unreadable_price");
    expect(result.distribution).toEqual([
      { price: 0, count: 1, productCount: 1, isTarget: true },
      { price: null, count: 1, productCount: 1, isTarget: false },
    ]);
  });

  it("uses numeric exact equality, not rounded equality or a tolerance", () => {
    const snapshot = selection([product("a", ["54", "54.0001", "53.9999"])]);
    const result = audit(snapshot);
    expect(result).toMatchObject({ already: 1, different: 2, unreadable: 0, blocked: false });
    expect(result.distribution.map(group => group.price)).toEqual([53.9999, 54, 54.0001]);
  });

  it("does not silently certify a target that canonical calculation rounds away", () => {
    const snapshot = selection([product("a", ["58"])]);
    const modifications = [mod({ value: "54.001" })];
    expect(codes(audit(snapshot, plan(snapshot, modifications), modifications))).toContain("after_mismatch");
  });

  it.each([
    { variantId: "synthetic-v-a-0" }, { variantId: "wrong-variant" }, { productId: "wrong-product" },
    { oldValue: "57.99" }, { newValue: "54.01" }, { field: "compareAtPrice" },
    { oldValue: "58garbage" }, { newValue: null },
  ])("rejects same-count but wrong identities or before/after values: %j", patch => {
    const snapshot = selection([product("a", ["54", "58"])]);
    const changes = plan(snapshot).map(change => ({ ...change, ...patch }));
    const result = audit(snapshot, changes);
    expect(result.expectedChangeCount).toBe(result.plannedChangeCount);
    expect(result.blocked).toBe(true);
  });

  it("rejects duplicate canonical rows and unnecessary no-op edits", () => {
    const snapshot = selection([product("a", ["54", "58"])]);
    const changes = plan(snapshot);
    expect(codes(audit(snapshot, [...changes, ...changes]))).toContain("duplicate_change");
    expect(codes(audit(snapshot, [...changes, { ...changes[0], variantId: "synthetic-v-a-0", oldValue: "54" }]))).toContain("unnecessary_change");
  });

  it("allows different numeric formatting in verified before/after values", () => {
    const snapshot = selection([product("a", ["58.00"])]);
    expect(audit(snapshot, plan(snapshot).map(c => ({ ...c, oldValue: 58, newValue: "54.000" }))).blocked).toBe(false);
  });

  it("blocks duplicate selection identities and absent variant records", () => {
    const item = product("a", ["58"]);
    expect(codes(auditExactPrice([item, item], new Set(), [mod()], []))).toContain("duplicate_selected_variant");
    expect(codes(auditExactPrice([{ id: "p" }], new Set(), [mod()], []))).toContain("unreadable_variants");
    expect(auditExactPrice([{ id: "p", variants: { edges: [{ node: { price: "54" } }] } }], new Set(), [mod()], []).blocked).toBe(true);
  });

  it.each(["", " ", "oops", null, -1, Infinity])("blocks an invalid exact target %j", value => {
    const snapshot = selection([product("a")]);
    expect(audit(snapshot, [], [mod({ value })])).toMatchObject({ target: null, blocked: true, allAlready: false });
  });

  it.each([
    [], [mod(), mod()], [mod({ field: "compareAtPrice" })], [mod({ type: "decrease_percent" })],
    [mod({ type: "by_size" })], [mod({ rounding: "99" })], [mod({ rounding: "95" })],
    [mod({ rounding: "whole" })], [mod({ compareAtOption: "current" })], [mod({ compareAtOption: "fixed" })],
    [mod(), { field: "title", type: "append", value: "Sale" }],
  ].map(modifications => [modifications]))("returns null outside a single exact-price, no-rounding, no-companion operation: %j", modifications => {
    expect(auditExactPrice([], new Set(), modifications, [])).toBeNull();
  });

  it("does not mutate records, modification, change rows, or excluded IDs", () => {
    const snapshot = selection([product("a", ["54", "58"])]);
    const modifications = freeze([mod()]), changes = freeze(plan(snapshot));
    freeze(snapshot.selected);
    const excludedBefore = [...snapshot.excluded];
    expect(auditExactPrice(snapshot.selected, snapshot.excluded, modifications, changes).blocked).toBe(false);
    expect([...snapshot.excluded]).toEqual(excludedBefore);
  });

  it("handles synthetic 171-product / 3,769-variant snapshots and detects only the last sibling", () => {
    // Counts intentionally mirror the reported screenshot, not actual store data.
    const products = Array.from({ length: 171 }, (_, index) => product(`scale-${index}`, Array(index === 170 ? 29 : 22).fill("54.00")));
    let snapshot = selection(products);
    expect(snapshot.count).toBe(3769);
    expect(audit(snapshot)).toMatchObject({ productCount: 171, total: 3769, already: 3769, different: 0, blocked: false, allAlready: true });
    products[170].variants.edges[28].node.price = "58.00";
    snapshot = selection(products);
    expect(audit(snapshot)).toMatchObject({ productCount: 171, total: 3769, already: 3768, different: 1, blocked: false, allAlready: false });
    expect(audit(snapshot, []).blocked).toBe(true);
  });
});

describe("ExactPriceAudit read-only UI", () => {
  it("renders nothing for non-applicable audits", () => { expect(markup(null)).toBe(""); });
  it("explains all-already without claiming products were excluded or missing", () => {
    const result = audit(selection([product("a", ["54", "54.00"])]));
    const html = markup(result);
    expect(html).toContain("Current prices in your selection");
    expect(html).toContain("All 2 selected variants are already $54.00");
    expect(html).toContain("not zero matches");
    expect(html).not.toContain('role="alert"');
  });
  it("reports a mixed selection and groups all current prices", () => {
    const html = markup(audit(selection([product("a", ["54", "58"])])));
    expect(html).toContain("1 selected variant will change to $54.00");
    expect(html).toContain("$58.00");
    expect(html).toContain("Already at target");
    expect(html).toContain("Different price");
  });
  it("shows an ERROR and promises no edits when a different-price sibling is missing", () => {
    const html = markup(audit(selection([product("a", ["54", "58"])]), []));
    expect(html).toContain('role="alert"');
    expect(html).toContain("Price audit error. No edits will be sent.");
    expect(html).toContain("missing from the plan");
    expect(html).not.toContain("will change to");
  });
  it("separates unreadable prices from readable different-price groups", () => {
    const result = audit(selection([product("a", ["54", "58", null])]));
    let mounted;
    act(() => { mounted = TestRenderer.create(React.createElement(ExactPriceAudit, { audit: result })); });
    const tableRows = () => mounted.root.findByType("tbody").findAllByType("tr");
    expect(tableRows()).toHaveLength(3);
    const button = mounted.root.findAllByType("button").find(node => node.children.join("") === "Different prices only");
    act(() => button.props.onClick());
    expect(tableRows()).toHaveLength(1);
    expect(tableRows()[0].findAllByType("td")[0].children).toEqual(["$58.00"]);
    expect(mounted.root.findAllByType("button").every(node => node.props.type === "button")).toBe(true);
    act(() => mounted.unmount());
  });
});
