import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { renderToStaticMarkup } from "react-dom/server";
import SelectedProductsPanel from "../app/components/SelectedProductsPanel.jsx";

// Safe, isolated invocation: npx vitest run tests/selected-products-panel.test.mjs
// This file mounts only the reusable component. It imports no route/server code.
const variant = (id, title, price = "20.00", sku = `SYNTHETIC-${id}`) => ({ id, title, price, sku });
const product = (id, title, variants = [variant(`${id}-v`, "Default Title")]) => ({
  id, title, variants: { edges: variants.map(node => ({ node })) },
});
const change = (productId, variantId, field = "price", newValue = "15.00") => ({
  productId, variantId, field, oldValue: "20.00", newValue,
});
function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function readOnlySet(values) {
  const set = new Set(values);
  for (const method of ["add", "delete", "clear"]) {
    Object.defineProperty(set, method, { value: () => { throw new Error("Selection mutation is forbidden"); } });
  }
  return Object.freeze(set);
}
function text(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return (node?.children || []).map(text).join("");
}
let mounted;
let network;
function mount(props = {}) {
  act(() => { mounted = TestRenderer.create(React.createElement(SelectedProductsPanel, props)); });
}
function update(props) {
  act(() => mounted.update(React.createElement(SelectedProductsPanel, props)));
}
function label(name) {
  return mounted.root.findByProps({ "aria-label": name });
}
function click(node) {
  expect(node.props.disabled, "a disabled button cannot be clicked").not.toBe(true);
  act(() => node.props.onClick());
}
function search(value) {
  act(() => label("Search selected products").props.onChange({ target: { value } }));
}
function article(title) {
  return mounted.root.findAllByType("article").find(row => text(row.findByType("h3")) === title);
}
function variants(title) {
  return label(`Selected variants for ${title}`).findAllByType("li");
}
function productTitles() { return mounted.root.findAllByType("h3").map(text); }

beforeEach(() => {
  network = vi.fn(() => { throw new Error("Real network calls are forbidden"); });
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  if (mounted) act(() => mounted.unmount());
  mounted = undefined;
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe("SelectedProductsPanel (real React, synthetic products only)", () => {
  it("shows names from mount before configuring, even at zero planned changes", () => {
    const selected = freeze([
      product("one", "Synthetic Hoodie"), product("two", "Synthetic Mug"),
    ]);
    mount({ selected, changes: freeze([]), excludedVariantIds: readOnlySet([]) });
    expect(text(mounted.root.findByType("h2"))).toBe("Selected products");
    expect(productTitles()).toEqual(["Synthetic Hoodie", "Synthetic Mug"]);
    for (const title of productTitles()) {
      expect(text(article(title))).toContain("1 selected variant");
      expect(text(article(title))).toContain("No planned changes");
      expect(label(`Show selected variants for ${title}`).props["aria-expanded"]).toBe(false);
    }
    expect(mounted.root.findAllByType("details")).toHaveLength(0);
    expect(mounted.root.findAllByType("input")).toHaveLength(1);
    expect(mounted.root.findByType("input").props.type).toBe("search");
  });

  it("keeps changed and unchanged products visible and shows selling prices before/after", () => {
    const selected = freeze([
      product("one", "Changed Hoodie", [variant("a", "Small", "20.00"), variant("b", "Large", "25.00")]),
      product("two", "Unchanged Mug", [variant("c", "15 oz", "10.00")]),
    ]);
    const changes = freeze([change("one", "a"), change("one", "a", "compareAtPrice", "30.00")]);
    mount({ selected, changes });
    expect(productTitles()).toEqual(["Changed Hoodie", "Unchanged Mug"]);
    expect(text(article("Changed Hoodie"))).toContain("1 of 2 selected variants affected");
    expect(text(article("Changed Hoodie"))).toContain("Current price: $20.00 – $25.00");
    expect(text(article("Changed Hoodie"))).toContain("Proposed selling price: $15.00 – $25.00");
    expect(text(article("Unchanged Mug"))).toContain("No planned changes");
    click(label("Show selected variants for Changed Hoodie"));
    const [small, large] = variants("Changed Hoodie");
    expect(text(small)).toContain("Small");
    expect(text(small)).toContain("SKU: SYNTHETIC-a");
    expect(text(small)).toContain("Current price: $20.00");
    expect(text(small)).toContain("Proposed selling price: $15.00");
    expect(text(small.findByType("s"))).toBe("$20.00");
    expect(text(large)).toContain("Selling price unchanged");
    expect(text(large)).not.toContain("Proposed selling price");
    click(label("Show selected variants for Unchanged Mug"));
    expect(text(variants("Unchanged Mug")[0])).toContain("Current price: $10.00");
    expect(text(variants("Unchanged Mug")[0])).toContain("Selling price unchanged");
    expect(changes).toHaveLength(2);
  });

  it("renders only selected siblings, omits excluded names from SSR, and ignores excluded change rows", () => {
    const selected = freeze([product("mug", "Synthetic Mug", [
      variant("included", "15 oz", "22.00", "PICKED-SKU"),
      variant("excluded", "11 oz", "900.00", "HIDDEN-SKU"),
    ])]);
    const props = { selected, excludedVariantIds: readOnlySet(["excluded"]),
      changes: freeze([change("mug", "excluded", "price", "1.00")]) };
    const html = renderToStaticMarkup(React.createElement(SelectedProductsPanel, props));
    expect(html).toContain("Synthetic Mug");
    expect(html).not.toContain("11 oz");
    expect(html).not.toContain("HIDDEN-SKU");
    mount(props);
    expect(text(article("Synthetic Mug"))).toContain("1 selected variant");
    expect(text(article("Synthetic Mug"))).toContain("No planned changes");
    expect(text(article("Synthetic Mug"))).toContain("Current price: $22.00");
    click(label("Show selected variants for Synthetic Mug"));
    expect(variants("Synthetic Mug")).toHaveLength(1);
    expect(text(variants("Synthetic Mug")[0])).toContain("15 oz");
    expect(text(mounted.root)).not.toContain("11 oz");
    for (const query of ["11 oz", "HIDDEN-SKU"]) {
      search(query);
      expect(productTitles()).toEqual([]);
      expect(text(mounted.root)).toContain("No selected products match your search.");
    }
    search("");
    expect(productTitles()).toEqual(["Synthetic Mug"]);
    expect([...props.excludedVariantIds]).toEqual(["excluded"]);
  });

  it("does not imply individual price or variant changes from product-level changes", () => {
    mount({ selected: [product("one", "Synthetic Hat", [variant("a", "Black"), variant("b", "White")])],
      changes: [change("one", null, "title", "New Hat"), change("one", null, "tags", "sale")] });
    expect(text(article("Synthetic Hat"))).toContain("2 product-level changes");
    expect(text(article("Synthetic Hat"))).not.toContain("selected variants affected");
    click(label("Show selected variants for Synthetic Hat"));
    for (const row of variants("Synthetic Hat")) {
      expect(text(row)).toContain("No planned changes");
      expect(text(row)).toContain("Selling price unchanged");
      expect(text(row)).not.toContain("Proposed selling price");
      expect(row.findAllByType("s")).toHaveLength(0);
    }
  });

  it("labels non-selling-price variant changes as affected without inventing a proposed selling price", () => {
    mount({ selected: [product("one", "Synthetic Scarf")], changes: [
      change("one", "one-v", "compareAtPrice", "30.00"),
      change("one", "one-v", "sku", "NEW-SKU"),
    ] });
    expect(text(article("Synthetic Scarf"))).toContain("1 of 1 selected variants affected");
    click(label("Show selected variants for Synthetic Scarf"));
    expect(text(variants("Synthetic Scarf")[0])).toContain("Planned variant changes");
    expect(text(variants("Synthetic Scarf")[0])).toContain("Selling price unchanged");
    expect(text(mounted.root)).not.toContain("Proposed selling price");
  });

  it("handles omitted or cleared plans without requiring modifications and supports a proposed zero price", () => {
    const selected = freeze([product("one", "Synthetic Free Sample")]);
    mount({ selected });
    click(label("Show selected variants for Synthetic Free Sample"));
    expect(text(variants("Synthetic Free Sample")[0])).toContain("Selling price unchanged");
    update({ selected, changes: freeze([change("one", "one-v", "price", 0)]) });
    expect(text(variants("Synthetic Free Sample")[0])).toContain("Proposed selling price: $0.00");
    update({ selected, changes: undefined });
    expect(text(variants("Synthetic Free Sample")[0])).toContain("No planned changes");
    expect(text(mounted.root)).not.toContain("Proposed selling price");
    update({ selected, changes: null });
    expect(productTitles()).toEqual(["Synthetic Free Sample"]);
  });

  it("paginates 171 products safely, including unchanged entries on the final page, without mutating targets", () => {
    const selected = freeze(Array.from({ length: 171 }, (_, index) => product(`p${index}`, `Synthetic Product ${String(index + 1).padStart(3, "0")}`)));
    const excludedVariantIds = readOnlySet([]);
    const changes = freeze([change("p0", "p0-v")]);
    const before = JSON.stringify({ selected, changes, excluded: [...excludedVariantIds] });
    mount({ selected, excludedVariantIds, changes });
    expect(productTitles()).toHaveLength(10);
    expect(productTitles()[0]).toBe("Synthetic Product 001");
    expect(label("Previous selected products").props.disabled).toBe(true);
    expect(text(mounted.root)).toContain("171 products · 171 selected variants");
    for (let page = 1; page < 18; page += 1) {
      click(label("Next selected products"));
      expect(productTitles().length).toBeLessThanOrEqual(10);
      expect(text(mounted.root)).toContain(`Page ${page + 1} of 18`);
    }
    expect(productTitles()).toEqual(["Synthetic Product 171"]);
    expect(label("Next selected products").props.disabled).toBe(true);
    expect(text(article("Synthetic Product 171"))).toContain("No planned changes");
    click(label("Show selected variants for Synthetic Product 171"));
    expect(text(variants("Synthetic Product 171")[0])).toContain("Selling price unchanged");
    click(label("Previous selected products"));
    expect(productTitles()).toHaveLength(10);
    expect(productTitles()[0]).toBe("Synthetic Product 161");
    search("Synthetic Product 171");
    expect(productTitles()).toEqual(["Synthetic Product 171"]);
    expect(text(mounted.root)).toContain("Page 1 of 1");
    search("missing synthetic product");
    expect(productTitles()).toEqual([]);
    search("");
    expect(productTitles()[0]).toBe("Synthetic Product 001");
    expect(JSON.stringify({ selected, changes, excluded: [...excludedVariantIds] })).toBe(before);
  });

  it("searches all pages with case/apostrophe-insensitive product names and selected variant/SKU text", () => {
    const selected = freeze(Array.from({ length: 171 }, (_, index) => index === 170
      ? product("last", "Customer’s Last Mug", [
        variant("needle", "Collector’s Blue", "35.00", "MUG’171"),
        variant("other", "Plain White", "40.00", "PLAIN-171"),
      ]) : product(`p${index}`, `Synthetic Product ${index}`)));
    mount({ selected, changes: [] });
    for (const query of ["CUSTOMER'S LAST", "customers last", "customer’s last"]) {
      search(query);
      expect(productTitles()).toEqual(["Customer’s Last Mug"]);
    }
    click(label("Show selected variants for Customer’s Last Mug"));
    expect(variants("Customer’s Last Mug")).toHaveLength(2);
    for (const query of ["COLLECTOR'S BLUE", "collectors blue", "collector’s blue", "mug171", "MUG'171"]) {
      search(query);
      expect(productTitles()).toEqual(["Customer’s Last Mug"]);
      expect(variants("Customer’s Last Mug")).toHaveLength(1);
      expect(text(variants("Customer’s Last Mug")[0])).toContain("Collector’s Blue");
      expect(text(variants("Customer’s Last Mug")[0])).not.toContain("Plain White");
    }
    search("customers last");
    expect(variants("Customer’s Last Mug")).toHaveLength(2);
    search("");
    expect(productTitles()).toHaveLength(10);
    expect(selected).toHaveLength(171);
  });

  it("bounds expanded variant rows and searches beyond their current page", () => {
    const selected = freeze([product("many", "Synthetic Many Variants", Array.from({ length: 121 }, (_, index) =>
      variant(`v${index}`, `Size ${String(index + 1).padStart(3, "0")}`, "20.00", `SKU-${index + 1}`)))]);
    const excludedVariantIds = readOnlySet(["v0"]);
    mount({ selected, excludedVariantIds });
    click(label("Show selected variants for Synthetic Many Variants"));
    expect(variants("Synthetic Many Variants")).toHaveLength(20);
    expect(text(variants("Synthetic Many Variants")[0])).toContain("Size 002");
    expect(label("Previous selected variants for Synthetic Many Variants").props.disabled).toBe(true);
    for (let page = 1; page < 6; page += 1) click(label("Next selected variants for Synthetic Many Variants"));
    expect(variants("Synthetic Many Variants")).toHaveLength(20);
    expect(label("Next selected variants for Synthetic Many Variants").props.disabled).toBe(true);
    expect(text(variants("Synthetic Many Variants").at(-1))).toContain("Size 121");
    click(label("Previous selected variants for Synthetic Many Variants"));
    expect(text(variants("Synthetic Many Variants")[0])).toContain("Size 082");
    search("SKU-121");
    expect(variants("Synthetic Many Variants")).toHaveLength(1);
    expect(text(variants("Synthetic Many Variants")[0])).toContain("Size 121");
    search("");
    expect(variants("Synthetic Many Variants")).toHaveLength(20);
    expect(text(variants("Synthetic Many Variants")[0])).toContain("Size 002");
    expect([...excludedVariantIds]).toEqual(["v0"]);
  });

  it("clamps pages when supplied selected products or variant membership shrink", () => {
    const selected = Array.from({ length: 31 }, (_, index) => product(`p${index}`, `Synthetic ${index}`));
    mount({ selected });
    for (let i = 0; i < 3; i += 1) click(label("Next selected products"));
    expect(productTitles()).toEqual(["Synthetic 30"]);
    update({ selected: [selected[0]] });
    expect(productTitles()).toEqual(["Synthetic 0"]);
    const many = product("many", "Synthetic Many", Array.from({ length: 41 }, (_, i) => variant(`v${i}`, `Size ${i}`)));
    update({ selected: [many] });
    click(label("Show selected variants for Synthetic Many"));
    click(label("Next selected variants for Synthetic Many"));
    click(label("Next selected variants for Synthetic Many"));
    expect(variants("Synthetic Many")).toHaveLength(1);
    update({ selected: [many], excludedVariantIds: readOnlySet(Array.from({ length: 40 }, (_, i) => `v${i + 1}`)) });
    expect(variants("Synthetic Many")).toHaveLength(1);
    expect(text(variants("Synthetic Many")[0])).toContain("Size 0");
  });

  it("uses keyboard-native controls and stable, distinct accessible expansion targets", () => {
    mount({ selected: [product("one", "Duplicate Name"), product("two", "Duplicate Name")] });
    const buttons = mounted.root.findAllByType("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0].props.type).toBe("button");
    expect(buttons[0].props["aria-expanded"]).toBe(false);
    expect(buttons[0].props["aria-controls"]).not.toBe(buttons[1].props["aria-controls"]);
    const target = buttons[0].props["aria-controls"];
    expect(mounted.root.findByProps({ id: target }).props.hidden).toBe(true);
    click(buttons[0]);
    expect(buttons[0].props["aria-expanded"]).toBe(true);
    expect(mounted.root.findByProps({ id: target }).props.hidden).toBe(false);
    click(buttons[0]);
    expect(buttons[0].props["aria-expanded"]).toBe(false);
    expect(mounted.root.findByProps({ id: target }).props.hidden).toBe(true);
    expect(buttons[0].props["aria-controls"]).toBe(target);
    const input = label("Search selected products");
    expect(mounted.root.findByProps({ htmlFor: input.props.id }).type).toBe("label");
  });

  it("handles empty products, absent prices, zero current prices, and unrelated change rows safely", () => {
    mount();
    expect(text(mounted.root)).toContain("No products selected.");
    update({ selected: [product("one", "Synthetic Sparse", [variant("blank", "Unknown", null), variant("zero", "Free", 0)])],
      changes: [change("not-selected", "external"), change("one", "external")] });
    expect(text(article("Synthetic Sparse"))).toContain("No planned changes");
    expect(text(article("Synthetic Sparse"))).toContain("Current price: $0.00 (some prices unavailable)");
    click(label("Show selected variants for Synthetic Sparse"));
    expect(text(variants("Synthetic Sparse")[0])).toContain("Current price: Unavailable");
    expect(text(variants("Synthetic Sparse")[1])).toContain("Current price: $0.00");
    expect(text(mounted.root)).not.toContain("NaN");
  });
});
