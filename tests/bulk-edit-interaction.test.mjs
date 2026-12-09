import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import TestRenderer, { act } from "react-test-renderer";

// Run: npx vitest run tests/bulk-edit-interaction.test.mjs
// This suite mounts the actual component with real React state/effects. Only
// external I/O is replaced; no hook positions or pre-seeded wizard steps.
const io = vi.hoisted(() => ({
  loader: null,
  location: null,
  channels: [],
  authenticate: vi.fn(),
  database: vi.fn(),
  graphql: vi.fn(),
  fetch: vi.fn(),
  navigate: vi.fn(),
  revalidate: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("../app/shopify.server", () => ({ authenticate: { admin: io.authenticate } }));
vi.mock("../app/db.server", () => ({ default: new Proxy({}, { get: () => io.database }) }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({ boundary: {} }));
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => ({ toast: { show: io.toast } }) }));
vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal();
  const react = await import("react");
  return {
    ...actual,
    useLoaderData: () => io.loader,
    useLocation: () => io.location,
    useNavigate: () => io.navigate,
    useRevalidator: () => ({ state: "idle", revalidate: io.revalidate }),
    useFetcher: function useTestFetcher() {
      const [channel] = react.useState(() => {
        const value = { submit: vi.fn(), load: vi.fn(), publish: null };
        io.channels.push(value);
        return value;
      });
      const [snapshot, setSnapshot] = react.useState({ state: "idle", data: null });
      channel.publish = (patch) => setSnapshot((old) => ({ ...old, ...patch }));
      return { ...snapshot, submit: channel.submit, load: channel.load };
    },
  };
});

import BulkEdit from "../app/routes/app.bulk-edit.jsx";

const pid = (slug) => `gid://synthetic/Product/${slug}`;
const vid = (slug) => `gid://synthetic/ProductVariant/${slug}`;
function variant(product, size, price, overrides = {}) {
  return {
    id: vid(`${product}-${size}`), title: `${product} / ${size}`,
    price, compareAtPrice: "70.00", sku: `${product}-${size}`, barcode: "",
    inventoryQuantity: 10,
    selectedOptions: [{ name: "Color", value: product }, { name: "Size", value: size }],
    inventoryItem: { id: `synthetic-item-${product}-${size}`, tracked: true,
      unitCost: { amount: "12.00", currencyCode: "USD" },
      measurement: { weight: { value: 1, unit: "POUNDS" } } },
    ...overrides,
  };
}
function product(slug, title, variants) {
  return { id: pid(slug), title, handle: slug, status: "ACTIVE", vendor: "Synthetic fixtures only",
    productType: "Test", tags: [], metafields: { edges: [] },
    variants: { edges: variants.map(node => ({ node })), pageInfo: { hasNextPage: false } } };
}
function fixtures() {
  return [
    product("alpha", "Synthetic Hoodie Alpha", [
      variant("Alpha", "XS", "58.00"),
      ...["S", "M", "L", "XL", "2XL", "3XL"].map(size => variant("Alpha", size, "49.00")),
    ]),
    product("beta", "Synthetic Hoodie Beta", [
      variant("Beta", "XS", "58.00"),
      ...["S", "M", "L", "XL", "2XL", "3XL"].map(size => variant("Beta", size, "49.00")),
    ]),
    product("mug", "Synthetic Mug outside clothing scope", [variant("Mug", "One Size", "49.00")]),
  ];
}

let mounted;
function text(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return (node?.children || []).map(text).join("");
}
function button(label) {
  const result = mounted.root.findAll(node => node.type === "button" && text(node) === label);
  expect(result, `exactly one button named ${label}`).toHaveLength(1);
  return result[0];
}
function namedCheckbox(label) {
  return mounted.root.find(node => node.type === "input" && node.props["aria-label"] === label);
}
function change(node, value) {
  expect(node.props.disabled, "cannot interact with a disabled control").not.toBe(true);
  act(() => node.props.onChange({ target: { value, checked: !node.props.checked } }));
}
function click(node) {
  expect(node.props.disabled, "cannot click a disabled control").not.toBe(true);
  act(() => {
    vi.advanceTimersByTime(1); // separate user clicks must not share Date.now IDs
    node.props.onClick({ stopPropagation() {}, preventDefault() {} });
  });
}
function clickButton(label) { click(button(label)); }
function filterRows() { return mounted.root.findAllByProps({ className: "filter-rule-row" }); }
function setFilter(index, field, operator, value, value2) {
  change(filterRows()[index].findAllByType("select")[0], field);
  change(filterRows()[index].findAllByType("select")[1], operator);
  const inputs = filterRows()[index].findAllByType("input");
  if (inputs.length) change(inputs[0], value);
  if (value2 !== undefined) change(filterRows()[index].findAllByType("input")[1], value2);
}
function typeFilter(index, value) { change(filterRows()[index].findAllByType("input")[0], value); }
function allCheckbox() {
  return mounted.root.findAllByType("input").find(node => node.props.type === "checkbox" && !node.props["aria-label"]);
}
function mount(extra = {}) {
  io.loader = {
    products: fixtures(), vendors: [], productTypes: [], allTags: [], collections: [],
    recentEdits: [], metafieldDefinitions: [], currentPlan: "unlimited", productsPerEdit: Infinity,
    monthlyEdits: 0, shop: "synthetic-interaction.invalid", hasNextPage: false,
    totalProductCount: 3, endCursor: null, sourceId: "synthetic-source-1", ...extra,
  };
  act(() => { mounted = TestRenderer.create(React.createElement(BulkEdit)); });
}
function rerender() { act(() => mounted.update(React.createElement(BulkEdit))); }
function hoodiePrice(price = "49") {
  setFilter(0, "title", "contains", "Hoodie");
  clickButton("+ Add Filter");
  setFilter(1, "price", "equals", price);
}
function addPriceChange(value = "45") {
  clickButton("+ Add Modification");
  change(mounted.root.findAllByType("input").find(node => node.props.placeholder === "e.g., 29.99"), value);
}
function changeRows(heading) {
  const label = mounted.root.find(node => node.type === "div" && node.children.every(c => typeof c === "string" || typeof c === "number") && text(node).includes(heading));
  // Both visible tables have a heading followed by their row container.
  const container = label.parent.children.find(node => typeof node !== "string" && node !== label && node.type === "div");
  return container.children.slice(1).map(row => {
    const cells = row.children;
    const values = cells[2].findAllByType("span");
    return { identity: text(cells[0]), field: text(cells[1]), old: text(values[0]), new: text(values.at(-1)) };
  });
}
function submitted(intent) {
  return io.channels.flatMap(channel => channel.submit.mock.calls.map(([payload, options]) => ({ payload, options })))
    .filter(call => call.payload.intent === intent);
}
function searchChannel() {
  return io.channels.find(channel => channel.submit.mock.calls.some(([payload]) => payload.intent === "search_products"));
}
function resolveSearch(channel, request, products, extra = {}) {
  act(() => channel.publish({ state: "idle", data: {
    success: true, intent: "search_products", requestId: request.requestId,
    sourceId: request.sourceId, filterKey: request.filterKey,
    products, hasNextPage: false, endCursor: null, ...extra,
  } }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  io.channels = [];
  io.location = { key: "synthetic-navigation-1", pathname: "/app/bulk-edit", search: "", state: null };
  for (const spy of [io.authenticate, io.database, io.graphql, io.fetch]) {
    spy.mockImplementation(() => { throw new Error("Real I/O is forbidden in synthetic interaction tests"); });
  }
  vi.stubGlobal("fetch", io.fetch);
  vi.stubGlobal("React", React);
});
afterEach(() => {
  if (mounted) act(() => mounted.unmount());
  mounted = null;
  expect(io.authenticate).not.toHaveBeenCalled();
  expect(io.database).not.toHaveBeenCalled();
  expect(io.graphql).not.toHaveBeenCalled();
  expect(io.fetch).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Bulk Edit actual component interactions (synthetic products only)", () => {
  it("matches $49 siblings even when each first sibling is $58; preview, full Review and outgoing IDs are the same plan", () => {
    mount();
    hoodiePrice();
    expect(text(allCheckbox().parent)).toContain("Select All (2)");
    expect(button("Continue to Configure →").props.disabled).toBe(true);
    change(allCheckbox());
    expect(namedCheckbox("Select Synthetic Hoodie Alpha").props.checked).toBe(true);
    expect(namedCheckbox("Select Synthetic Hoodie Beta").props.checked).toBe(true);
    click(mounted.root.findByProps({ "aria-label": "Show variants for Synthetic Hoodie Alpha" }));
    expect(namedCheckbox("Select variant Alpha / XS of Synthetic Hoodie Alpha").props).toMatchObject({ checked: false, disabled: true });
    change(namedCheckbox("Select variant Alpha / S of Synthetic Hoodie Alpha"));
    clickButton("Continue to Configure →");
    expect(text(mounted.root)).toContain("Editing 2 products (11 variants)");
    addPriceChange();
    const live = changeRows("Live Preview");
    expect(live).toHaveLength(10);
    expect(live.every(row => row.old === "$49.00" && row.new === "$45.00" && row.field === "Price")).toBe(true);
    expect(live.some(row => row.identity.includes(" / XS") || row.identity === "Synthetic Hoodie Alpha — Alpha / S")).toBe(false);
    clickButton("Review Changes →");
    const review = changeRows("All Changes (");
    expect(review).toHaveLength(11);
    expect(live).toEqual(review.slice(0, 10));
    clickButton("Apply 11 Changes");
    expect(submitted("execute")).toHaveLength(0);
    clickButton("Yes, Apply Changes");
    const [{ payload, options }] = submitted("execute");
    expect(options).toEqual({ method: "POST" });
    const outgoing = JSON.parse(payload.changes);
    const expected = fixtures().slice(0, 2).flatMap(p => p.variants.edges
      .filter(({ node }) => node.price === "49.00" && node.id !== vid("Alpha-S"))
      .map(({ node }) => ({ productId: p.id, variantId: node.id, productTitle: p.title,
        variantTitle: node.title, field: "price", oldValue: "49.00", newValue: "45.00", modificationType: "exact" })));
    expect(outgoing).toEqual(expected);
    expect(review).toEqual(outgoing.map(c => ({ identity: `${c.productTitle} — ${c.variantTitle}`,
      field: "Price", old: `$${c.oldValue}`, new: `$${c.newValue}` })));
    expect(JSON.parse(payload.selection)).toEqual({ version: 1, products: fixtures().slice(0, 2).map(p => ({
      id: p.id, variantIds: expected.filter(c => c.productId === p.id).map(c => c.variantId),
    })) });
    expect(submitted("execute")).toHaveLength(1);
    expect(submitted("search_products")).toHaveLength(0);
  });

  it("resets checked products and variant membership when price scope changes, even with the same two matching products", () => {
    mount();
    hoodiePrice();
    change(namedCheckbox("Select Synthetic Hoodie Alpha"));
    expect(namedCheckbox("Select variant Alpha / XS of Synthetic Hoodie Alpha").props).toMatchObject({ checked: false, disabled: true });
    expect(namedCheckbox("Select variant Alpha / S of Synthetic Hoodie Alpha").props.checked).toBe(true);
    change(namedCheckbox("Select variant Alpha / S of Synthetic Hoodie Alpha"));
    expect(namedCheckbox("Select variant Alpha / S of Synthetic Hoodie Alpha").props.checked).toBe(false);
    typeFilter(1, "58");
    expect(text(allCheckbox().parent)).toContain("Select All (2)");
    expect(namedCheckbox("Select Synthetic Hoodie Alpha").props.checked).toBe(false);
    expect(namedCheckbox("Select Synthetic Hoodie Beta").props.checked).toBe(false);
    expect(button("Continue to Configure →").props.disabled).toBe(true);
    change(namedCheckbox("Select Synthetic Hoodie Beta"));
    expect(namedCheckbox("Select variant Beta / XS of Synthetic Hoodie Beta").props).toMatchObject({ checked: true, disabled: false });
    expect(namedCheckbox("Select variant Beta / S of Synthetic Hoodie Beta").props).toMatchObject({ checked: false, disabled: true });
    clickButton("Continue to Configure →");
    expect(text(mounted.root)).toContain("Editing 1 product (1 variant)");
    addPriceChange("55");
    clickButton("Review Changes →");
    expect(changeRows("All Changes (")).toEqual([{ identity: "Synthetic Hoodie Beta — Beta / XS", field: "Price", old: "$58.00", new: "$55.00" }]);
    clickButton("Apply 1 Change");
    clickButton("Yes, Apply Changes");
    expect(JSON.parse(submitted("execute")[0].payload.changes).map(c => c.variantId)).toEqual([vid("Beta-XS")]);
  });

  it("requires all variant filters on the same sibling, not price on one and title on another", () => {
    mount();
    hoodiePrice();
    clickButton("+ Add Filter");
    setFilter(2, "variantTitle", "contains", "XS");
    expect(text(mounted.root)).toContain("No products match your filters");
    expect(button("Continue to Configure →").props.disabled).toBe(true);
    typeFilter(2, " / M");
    expect(text(allCheckbox().parent)).toContain("Select All (2)");
    change(allCheckbox());
    clickButton("Continue to Configure →");
    expect(text(mounted.root)).toContain("Editing 2 products (2 variants)");
    addPriceChange();
    const live = changeRows("Live Preview");
    expect(live.map(row => row.identity)).toEqual(["Synthetic Hoodie Alpha — Alpha / M", "Synthetic Hoodie Beta — Beta / M"]);
    clickButton("Review Changes →");
    expect(changeRows("All Changes (")).toEqual(live);
  });

  it("freezes Configure targets and before-values across loader revalidation and ignores retained stale search results", () => {
    mount();
    hoodiePrice();
    change(namedCheckbox("Select Synthetic Hoodie Alpha"));
    clickButton("Continue to Configure →");
    addPriceChange();
    const before = changeRows("Live Preview");
    io.loader = { ...io.loader, sourceId: "synthetic-source-new", products: [
      product("replacement", "Synthetic replacement", [variant("Replacement", "M", "999.00")]),
    ] };
    rerender();
    // A retained fetcher from an older query/source cannot replace locked data.
    act(() => io.channels.at(-1).publish({ state: "idle", data: {
      success: true, intent: "search_products", requestId: "stale-request", sourceId: "old-source",
      products: io.loader.products, hasNextPage: false,
    } }));
    expect(changeRows("Live Preview")).toEqual(before);
    expect(text(mounted.root)).toContain("Editing 1 product (6 variants)");
    clickButton("Review Changes →");
    expect(changeRows("All Changes (")).toEqual(before);
    clickButton("Apply 6 Changes");
    clickButton("Yes, Apply Changes");
    const changes = JSON.parse(submitted("execute")[0].payload.changes);
    expect(changes.map(c => c.variantId)).toEqual(["S", "M", "L", "XL", "2XL", "3XL"].map(size => vid(`Alpha-${size}`)));
    expect(changes.every(c => c.oldValue === "49.00")).toBe(true);
  });

  it("clears a previous selection before a new filter search and admits only the newest rule scope after the catalog page arrives", () => {
    const all = fixtures();
    mount({ products: [all[0]], hasNextPage: true, endCursor: "synthetic-cursor-1" });
    // Unfiltered selection of an already loaded product is possible; activating
    // a filter must clear it and block edits until the source scan completes.
    change(namedCheckbox("Select Synthetic Hoodie Alpha"));
    expect(button("Continue to Configure →").props.disabled).toBe(false);
    setFilter(0, "title", "contains", "Hoodie");
    expect(namedCheckbox("Select Synthetic Hoodie Alpha").props.checked).toBe(false);
    expect(button("Continue to Configure →").props.disabled).toBe(true);
    act(() => vi.advanceTimersByTime(500));
    const channel = searchChannel();
    const request = submitted("search_products")[0].payload;
    expect(request.query).toBe(""); // safe candidate superset, not Shopify fuzzy pruning
    expect(request.cursor).toBe("synthetic-cursor-1");
    typeFilter(0, "Beta");
    // A stale response has no authority to unblock Continue.
    resolveSearch(channel, { ...request, requestId: "stale-request" }, [all[1]]);
    expect(button("Continue to Configure →").props.disabled).toBe(true);
    resolveSearch(channel, request, [all[1], all[2]]);
    expect(mounted.root.findAll(node => node.type === "input" && node.props["aria-label"] === "Select Synthetic Hoodie Alpha")).toHaveLength(0);
    expect(namedCheckbox("Select Synthetic Hoodie Beta").props.checked).toBe(false);
    expect(text(allCheckbox().parent)).toContain("Select All (1)");
    change(namedCheckbox("Select Synthetic Hoodie Beta"));
    clickButton("Continue to Configure →");
    expect(text(mounted.root)).toContain("Editing 1 product (7 variants)");
    addPriceChange();
    clickButton("Review Changes →");
    clickButton("Apply 7 Changes");
    clickButton("Yes, Apply Changes");
    expect(new Set(JSON.parse(submitted("execute")[0].payload.changes).map(c => c.productId))).toEqual(new Set([pid("beta")]));
  });

  it("does not reuse a select-all selection when a new text search has the same result count but different product IDs", () => {
    const catalog = [
      product("red-one", "Synthetic Red Hoodie One", [variant("Red One", "M", "49.00")]),
      product("red-two", "Synthetic Red Hoodie Two", [variant("Red Two", "M", "49.00")]),
      product("blue-one", "Synthetic Blue Hoodie One", [variant("Blue One", "M", "49.00")]),
      product("blue-two", "Synthetic Blue Hoodie Two", [variant("Blue Two", "M", "49.00")]),
    ];
    mount({ products: catalog, totalProductCount: 4 });
    setFilter(0, "title", "contains", "Red");
    expect(text(allCheckbox().parent)).toContain("Select All (2)");
    change(allCheckbox());
    expect(allCheckbox().props.checked).toBe(true);
    typeFilter(0, "Blue");
    expect(text(allCheckbox().parent)).toContain("Select All (2)");
    expect(allCheckbox().props.checked).toBe(false);
    expect(namedCheckbox("Select Synthetic Blue Hoodie One").props.checked).toBe(false);
    expect(namedCheckbox("Select Synthetic Blue Hoodie Two").props.checked).toBe(false);
    expect(button("Continue to Configure →").props.disabled).toBe(true);
    change(allCheckbox());
    clickButton("Continue to Configure →");
    addPriceChange();
    const live = changeRows("Live Preview");
    expect(live.map(row => row.identity)).toEqual([
      "Synthetic Blue Hoodie One — Blue One / M", "Synthetic Blue Hoodie Two — Blue Two / M",
    ]);
    clickButton("Review Changes →");
    expect(changeRows("All Changes (")).toEqual(live);
    clickButton("Apply 2 Changes");
    clickButton("Yes, Apply Changes");
    const { payload } = submitted("execute")[0];
    expect(JSON.parse(payload.changes).map(c => c.productId)).toEqual([pid("blue-one"), pid("blue-two")]);
    expect(JSON.parse(payload.selection).products.map(p => p.id)).toEqual([pid("blue-one"), pid("blue-two")]);
  });

  it("starting a new route entry clears prior filters, products and modifications without storage carryover", () => {
    mount();
    hoodiePrice();
    change(allCheckbox());
    clickButton("Continue to Configure →");
    addPriceChange();
    io.location = { ...io.location, key: "synthetic-navigation-2" };
    rerender();
    expect(filterRows()).toHaveLength(1);
    expect(filterRows()[0].findAllByType("input")[0].props.value).toBe("");
    expect(namedCheckbox("Select Synthetic Hoodie Alpha").props.checked).toBe(false);
    expect(button("Continue to Configure →").props.disabled).toBe(true);
    change(namedCheckbox("Select Synthetic Hoodie Alpha"));
    clickButton("Continue to Configure →");
    expect(text(mounted.root)).toContain("Add a modification to get started");
    expect(mounted.root.findAllByType("input").some(node => node.props.value === "45")).toBe(false);
  });
});
