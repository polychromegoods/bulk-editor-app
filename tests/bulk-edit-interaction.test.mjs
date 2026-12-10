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

import SelectedProductsPanel from "../app/components/SelectedProductsPanel.jsx";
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
  it.each([
    [{ networkError: true, message: "Connection interrupted" }, "Connection Interrupted"],
    [{ success: false, successCount: 0, errorCount: 1, errors: [{ product: "Selection", errors: ["Nothing was applied"] }] }, "No changes confirmed"],
    [{ success: false, successCount: 1, errorCount: 0, historyWarning: "History could not be finalized", runId: "receipt-1" }, "Check the edit history record"],
    [{ success: true, successCount: 12, errorCount: 0, runId: "receipt-2" }, "All Changes Applied Successfully"],
  ])("waits for the server before reporting the outcome: %s", (reply, heading) => {
    mount(); hoodiePrice(); change(allCheckbox()); clickButton("Continue to Configure →");
    addPriceChange(); clickButton("Review Changes →"); clickButton("Apply 12 Changes");
    clickButton("Yes, Apply Changes");
    const channel = io.channels.find(c => c.submit.mock.calls.some(([p]) => p.intent === "execute"));
    act(() => channel.publish({state: "submitting"}));
    act(() => vi.advanceTimersByTime(10000));
    expect(text(mounted.root)).toContain("Waiting for bulk edit results");
    expect(text(mounted.root)).not.toContain("Processing product");
    act(() => channel.publish({state: "idle", data: reply}));
    expect(text(mounted.root)).toContain(heading);
    if (reply.runId) expect(text(mounted.root)).toContain(reply.runId);
    if (!reply.success) expect(text(mounted.root)).not.toContain("All Changes Applied Successfully");
    expect(submitted("execute")).toHaveLength(1);
  });

  it("puts Configure modification controls and active inputs before Selected products and keeps the roster on Review", () => {
    mount();
    hoodiePrice();
    change(allCheckbox());
    clickButton("Continue to Configure →");
    const expectedTitles = ["Synthetic Hoodie Alpha", "Synthetic Hoodie Beta"];
    const checkRoster = () => {
      const roster = mounted.root.findByType(SelectedProductsPanel);
      expect(roster.findAllByType("h3").map(text)).toEqual(expectedTitles);
      return roster;
    };
    const beforeRoster = (...controls) => {
      const heading = checkRoster().findByType("h2");
      const rendered = mounted.root.findAll(node => typeof node.type === "string");
      for (const control of [button("+ Add Modification"), button("Set prices by size"), ...controls]) {
        expect(rendered.indexOf(control), "Configure controls must precede Selected products").toBeLessThan(rendered.indexOf(heading));
      }
    };
    expect(text(mounted.root)).toContain("Add a modification to get started");
    beforeRoster(button("Add Modifications"));
    addPriceChange("45");
    const field = mounted.root.find(node => node.type === "select" && node.props.value === "price");
    const changeType = mounted.root.find(node => node.type === "select" && node.props.value === "exact");
    const value = mounted.root.find(node => node.type === "input" && node.props.placeholder === "e.g., 29.99");
    expect(value.props.value).toBe("45");
    beforeRoster(field, changeType, value);
    clickButton("Review Changes →");
    checkRoster();
    expect(submitted("execute")).toHaveLength(0);
  });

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

// Size-price coverage uses the same mounted component and I/O tripwires above.
// Every Apply below stops at the mocked fetcher.submit; no action is invoked.
function sizePriceCatalog() {
  return ["Alpha", "Beta"].map(name => product(`size-${name.toLowerCase()}`, `Synthetic Size Hoodie ${name}`,
    ["Red", "Blue"].flatMap(color => ["XS", "S", "M", "L", "XL", "2XL"].map(size =>
      variant(`${name}-${color}`, size, name === "Alpha" && color === "Blue" && size === "M" ? "44.00" : "49.00", {
        // One deliberately misleading title proves the option metadata, not
        // title parsing or the first (Color) option, determines the size.
        title: name === "Alpha" && color === "Red" && size === "S" ? "Red / Mystery Large" : `${color} / ${size}`,
        selectedOptions: [{ name: "Color", value: color }, { name: "Size", value: size }],
      })))));
}
function sizePriceInput(size) {
  return mounted.root.find(node => node.type === "input" && node.props["aria-label"] === `New price for ${size}`);
}
function sizeOptionSelect() {
  return mounted.root.find(node => node.type === "select" && node.props["aria-label"] === "Size option");
}
function chosenSizeOptionLabel() {
  const select = sizeOptionSelect();
  return text(select.findAllByType("option").find(node => node.props.value === select.props.value));
}
function chooseSizeOption(label) {
  const option = sizeOptionSelect().findAllByType("option").find(node => text(node) === label);
  expect(option, `size option named ${label}`).toBeDefined();
  change(sizeOptionSelect(), option.props.value);
}
function sizePriceTypeSelects() {
  return mounted.root.findAll(node => node.type === "select" && node.findAllByType("option")
    .some(option => option.props.value === "by_size"));
}
function sizeExpectedChange(p, node, newValue, optionName = "Size") {
  const option = node.selectedOptions.find(entry => entry.name === optionName);
  return { productId: p.id, variantId: node.id, productTitle: p.title, variantTitle: node.title,
    field: "price", oldValue: node.price, newValue, modificationType: "by_size",
    sizeOption: { name: option.name, value: option.value } };
}
function sizeReviewRows(changes) {
  return changes.map(c => ({ identity: `${c.productTitle} — ${c.variantTitle}`, field: "Price",
    old: `$${c.oldValue}`, new: `$${c.newValue}` }));
}
function sizeSubmitReviewedChanges(expected, selectedProducts, excludedIds = []) {
  const live = changeRows("Live Preview");
  expect(live).toEqual(sizeReviewRows(expected.slice(0, 10)));
  expect(button("Review Changes →").props.disabled).not.toBe(true);
  clickButton("Review Changes →");
  expect(changeRows("All Changes (")).toEqual(sizeReviewRows(expected));
  expect(submitted("execute")).toHaveLength(0);
  clickButton(`Apply ${expected.length} Change${expected.length === 1 ? "" : "s"}`);
  expect(submitted("execute")).toHaveLength(0);
  clickButton("Yes, Apply Changes");
  expect(submitted("execute")).toHaveLength(1);
  const [{ payload, options }] = submitted("execute");
  expect(options).toEqual({ method: "POST" });
  expect(JSON.parse(payload.changes)).toEqual(expected);
  expect(JSON.parse(payload.selection)).toEqual({ version: 1, products: selectedProducts.map(p => ({
    id: p.id, variantIds: p.variants.edges.map(({ node }) => node.id).filter(id => !excludedIds.includes(id)),
  })) });
  expect(submitted("search_products")).toHaveLength(0);
}

describe("Bulk Edit mounted size pricing (synthetic products only)", () => {
  it("the exact Set prices by size button adds a price by_size modification without replacing an existing modification", () => {
    mount();
    setFilter(0, "title", "contains", "Hoodie Alpha");
    change(namedCheckbox("Select Synthetic Hoodie Alpha"));
    clickButton("Continue to Configure →");
    addPriceChange("45");
    expect(sizePriceTypeSelects()).toHaveLength(1);
    expect(sizePriceTypeSelects()[0].props.value).toBe("exact");
    clickButton("Set prices by size");
    expect(sizePriceTypeSelects().map(node => node.props.value)).toEqual(["exact", "by_size"]);
    expect(mounted.root.findAllByType("select").filter(node => node.props.value === "price")).toHaveLength(2);
    expect(mounted.root.findAllByType("input").find(node => node.props.placeholder === "e.g., 29.99").props.value).toBe("45");
    expect(chosenSizeOptionLabel()).toBe("Size");
    expect(sizePriceInput("M").props.value).toBe("");
    expect(submitted("execute")).toHaveLength(0);
  });

  it("sets different prices by Size across products and colors; full Review and Apply omit one manually unchecked variant, blanks and numeric no-ops", () => {
    const catalog = sizePriceCatalog();
    mount({ products: catalog, totalProductCount: catalog.length });
    setFilter(0, "title", "contains", "Size Hoodie");
    change(allCheckbox());
    click(mounted.root.findByProps({ "aria-label": "Show variants for Synthetic Size Hoodie Beta" }));
    const excludedId = vid("Beta-Red-L");
    change(namedCheckbox("Select variant Red / L of Synthetic Size Hoodie Beta"));
    expect(namedCheckbox("Select variant Red / L of Synthetic Size Hoodie Beta").props.checked).toBe(false);
    clickButton("Continue to Configure →");
    expect(text(mounted.root)).toContain("Editing 2 products (23 variants)");
    clickButton("Set prices by size");
    expect(sizePriceTypeSelects().map(node => node.props.value)).toEqual(["by_size"]);
    // Color is the first selected option in every fixture; Size must win.
    expect(chosenSizeOptionLabel()).toBe("Size");
    expect(sizeOptionSelect().findAllByType("option").map(text)).toEqual(expect.arrayContaining(["Color", "Size"]));
    expect(button("Review Changes →").props.disabled).toBe(true);
    const entries = { XS: "42", S: "43", M: "44", L: "45", "2XL": "49.0" };
    for (const [size, price] of Object.entries(entries)) change(sizePriceInput(size), price);
    expect(sizePriceInput("XL").props.value).toBe("");
    // Explicit target values are independent of the production plan helper.
    const targets = { XS: "42.00", S: "43.00", M: "44.00", L: "45.00" };
    const expected = catalog.flatMap(p => p.variants.edges.flatMap(({ node }) => {
      const size = node.selectedOptions.find(option => option.name === "Size").value;
      return node.id === excludedId || !targets[size] || node.id === vid("Alpha-Blue-M")
        ? [] : [sizeExpectedChange(p, node, targets[size])];
    }));
    expect(expected).toHaveLength(14); // exceeds the 10-row Live Preview cap
    expect(expected.some(c => c.variantId === vid("Alpha-Red-S") && c.newValue === "43.00")).toBe(true);
    sizeSubmitReviewedChanges(expected, catalog, [excludedId]);
    const outgoingIds = JSON.parse(submitted("execute")[0].payload.changes).map(c => c.variantId);
    expect(outgoingIds).not.toContain(excludedId);
    expect(outgoingIds).not.toContain(vid("Alpha-Blue-M"));
    expect(outgoingIds.some(id => id.endsWith("-XL") || id.endsWith("-2XL"))).toBe(false);
  });

  it("offers by_size in the regular Price change-type selector and supports a custom option and a zero price without changing blank entries", () => {
    const catalog = [product("custom-fit", "Synthetic Custom Fit Shirt", [
      variant("Custom", "Trim", "21.00", { title: "Red / Trim", selectedOptions: [{ name: "Color", value: "Red" }, { name: "Fit", value: "Trim" }] }),
      variant("Custom", "Relaxed", "24.00", { title: "Blue / Relaxed", selectedOptions: [{ name: "Color", value: "Blue" }, { name: "Fit", value: "Relaxed" }] }),
      variant("Custom", "Oversized", "27.00", { title: "Red / Oversized", selectedOptions: [{ name: "Color", value: "Red" }, { name: "Fit", value: "Oversized" }] }),
    ])];
    mount({ products: catalog, totalProductCount: 1 });
    setFilter(0, "title", "contains", "Custom Fit");
    change(namedCheckbox("Select Synthetic Custom Fit Shirt"));
    clickButton("Continue to Configure →");
    clickButton("+ Add Modification");
    expect(sizePriceTypeSelects()).toHaveLength(1);
    const typeSelect = sizePriceTypeSelects()[0];
    expect(typeSelect.props.value).toBe("exact");
    const bySizeOption = typeSelect.findAllByType("option").filter(node => node.props.value === "by_size");
    expect(bySizeOption).toHaveLength(1);
    expect(text(bySizeOption[0])).toBe("Set prices by size");
    change(typeSelect, "by_size");
    expect(sizeOptionSelect().findAllByType("option").map(text)).toContain("Fit");
    chooseSizeOption("Fit");
    change(sizePriceInput("Trim"), "0");
    change(sizePriceInput("Relaxed"), "26.25");
    expect(sizePriceInput("Oversized").props.value).toBe("");
    expect(button("Review Changes →").props.disabled).not.toBe(true);
    const expected = [sizeExpectedChange(catalog[0], catalog[0].variants.edges[0].node, "0.00", "Fit"),
      sizeExpectedChange(catalog[0], catalog[0].variants.edges[1].node, "26.25", "Fit")];
    sizeSubmitReviewedChanges(expected, catalog);
  });

  it("blocks malformed or negative size prices without a partial preview or submission, then recovers when the invalid entry is cleared", () => {
    mount();
    setFilter(0, "title", "contains", "Hoodie Alpha");
    change(namedCheckbox("Select Synthetic Hoodie Alpha"));
    clickButton("Continue to Configure →");
    clickButton("Set prices by size");
    change(sizePriceInput("M"), "35");
    expect(changeRows("Live Preview")).toHaveLength(1);
    for (const invalid of ["-1", "1e2", "NaN", "Infinity", "12.345"]) {
      change(sizePriceInput("L"), invalid);
      expect(button("Review Changes →").props.disabled, invalid).toBe(true);
      expect(text(mounted.root)).toContain("nonnegative decimal price");
      expect(text(mounted.root)).not.toContain("Live Preview");
      expect(submitted("execute")).toHaveLength(0);
    }
    change(sizePriceInput("L"), "");
    const alpha = fixtures()[0];
    const expected = [sizeExpectedChange(alpha, alpha.variants.edges.find(({ node }) => node.id === vid("Alpha-M")).node, "35.00")];
    sizeSubmitReviewedChanges(expected, [alpha]);
  });

  it("resets previously entered size prices when a different incoming selection has the same size labels", () => {
    mount();
    setFilter(0, "title", "contains", "Hoodie Alpha");
    change(namedCheckbox("Select Synthetic Hoodie Alpha"));
    clickButton("Continue to Configure →");
    clickButton("Set prices by size");
    change(sizePriceInput("M"), "11");
    expect(changeRows("Live Preview")).toEqual([{ identity: "Synthetic Hoodie Alpha — Alpha / M", field: "Price", old: "$49.00", new: "$11.00" }]);
    clickButton("← Change Selection");
    typeFilter(0, "Hoodie Beta");
    expect(namedCheckbox("Select Synthetic Hoodie Beta").props.checked).toBe(false);
    change(namedCheckbox("Select Synthetic Hoodie Beta"));
    clickButton("Continue to Configure →");
    // Either clearing all modifications or retaining an empty by-size row is
    // safe; do not prescribe unrelated modification-retention behavior.
    if (sizePriceTypeSelects().every(node => node.props.value !== "by_size")) clickButton("Set prices by size");
    expect(chosenSizeOptionLabel()).toBe("Size");
    expect(sizePriceInput("M").props.value).toBe("");
    expect(button("Review Changes →").props.disabled).toBe(true);
    change(sizePriceInput("M"), "37");
    const beta = fixtures()[1];
    const expected = [sizeExpectedChange(beta, beta.variants.edges.find(({ node }) => node.id === vid("Beta-M")).node, "37.00")];
    sizeSubmitReviewedChanges(expected, [beta]);
    expect(JSON.parse(submitted("execute")[0].payload.changes).some(c => c.newValue === "11.00" || c.productId === pid("alpha"))).toBe(false);
  });
});


describe("sweatshirt selection displayed independently of planned updates", () => {
  it.each([false,true])("lists all filtered products on Configure and Review, including unchanged products (mixed prices: %s)", mixed => {
    const sw = (slug,title,tag,price="54.00") => ({
      ...product(slug,title,[variant(slug,"S","54.00"),variant(slug,"L",price)]), tags:[tag],
    });
    mount({products:[sw("sardines","Sardine Tins of Portugal Sweatshirt","Sweatshirt"),
      sw("flowers","Flower Bunch Sweatshirt","embroidered sweatshirt",mixed?"58.00":"54.00"),
      sw("hoodie","ADULT HOODIE","sweatshirt"),sw("youth","Youth Sweatshirt","sweatshirt"),
      sw("kids","Kids Sweatshirt","sweatshirt"),sw("untagged","Untagged Shirt","shirt")]});
    setFilter(0,"tags","contains","sweatshirt");
    for(const [idx,term] of ["hoodie","youth","kids"].entries()) {
      clickButton("+ Add Filter");setFilter(idx+1,"title","not_contains",term);
    }
    change(allCheckbox());clickButton("Continue to Configure →");
    const checkRoster=()=>{
      const roster=mounted.root.findByType(SelectedProductsPanel);
      expect(text(roster)).toContain("Sardine Tins of Portugal Sweatshirt");
      expect(text(roster)).toContain("Flower Bunch Sweatshirt");
      for(const notSelected of ["ADULT HOODIE","Youth Sweatshirt","Kids Sweatshirt","Untagged Shirt"]) expect(text(roster)).not.toContain(notSelected);
    };
    checkRoster();addPriceChange("54");checkRoster();clickButton("Review Changes →");checkRoster();
    expect(text(mounted.root)).toContain(`All Changes (${mixed?1:0})`);
    if(!mixed) expect(button("Apply 0 Changes").props.disabled).toBe(true);
    else {const rows=changeRows("All Changes (1)");expect(rows[0].identity).toContain("flowers / L");}
    expect(submitted("execute")).toHaveLength(0);
  });
});
