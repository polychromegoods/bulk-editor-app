import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { buildShopifyCandidateQuery, hasActiveProductFilters, isCurrentProductResponse, mergeProductPages, withoutCloneParameter, productsBulkEditTarget } from "../app/lib/bulk-edit-acquisition.js";

const mocks = vi.hoisted(() => ({
  loader: null, location: null, fetchers: [], fetcherIndex: 0, navigate: vi.fn(), toast: vi.fn(),
  revalidator: { state: "idle", revalidate: vi.fn() },
}));
vi.mock("../app/shopify.server", () => ({ authenticate: { admin: vi.fn() } }));
vi.mock("../app/db.server", () => ({ default: {} }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({ boundary: { headers: () => ({}) } }));
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => ({ toast: { show: mocks.toast } }) }));
vi.mock("react-router", async importOriginal => ({
  ...await importOriginal(),
  useLoaderData: () => mocks.loader,
  useLocation: () => mocks.location,
  useNavigate: () => mocks.navigate,
  useRevalidator: () => mocks.revalidator,
  useFetcher: () => mocks.fetchers[mocks.fetcherIndex++ % 3],
}));
import BulkEdit, { shouldRevalidate, headers } from "../app/routes/app.bulk-edit.jsx";
import Products from "../app/routes/app.products.jsx";

const product = (id, title = id) => ({
  id, title, status: "ACTIVE", tags: [], vendor: "Acme", variants: {
    pageInfo: { hasNextPage: false }, edges: [{ node: { id: `v-${id}`, title: "Default Title", price: "20.00", sku: "", inventoryItem: {} } }],
  },
});
const loader = (overrides = {}) => ({
  products: [product("p1", "Can't Stop Hoodie")], shop: "test.myshopify.com", sourceId: "source-1", pageSize: 25,
  vendors: [], productTypes: [], allTags: [], collections: [], recentEdits: [], metafieldDefinitions: [],
  currentPlan: "unlimited", monthlyEdits: 0, productsPerEdit: 9999, totalProductCount: 1,
  hasNextPage: false, endCursor: null, sourceError: null, ...overrides,
});
let tree;
const text = node => typeof node === "string" ? node : Array.isArray(node) ? node.map(text).join("") : node ? text(node.children) : "";
const all = type => tree.root.findAllByType(type);
const button = label => all("button").find(node => text(node).includes(label));
const selectProduct = id => all("input").find(node => node.props["aria-label"]?.startsWith(`Select ${id}`));
const filterInput = () => all("input").find(node => node.props.placeholder === "Value...");
function render() { mocks.fetcherIndex = 0; act(() => { tree = TestRenderer.create(React.createElement(BulkEdit)); }); }
function refresh() { mocks.fetcherIndex = 0; act(() => tree.update(React.createElement(BulkEdit))); }
function respond(index, data) { mocks.fetchers[index].data = data; mocks.fetchers[index].state = "idle"; refresh(); }
function click(node) { expect(node).toBeTruthy(); act(() => node.props.onClick()); }
function filter(value) { act(() => filterInput().props.onChange({ target: { value } })); }
function completeSearch(overrides = {}) {
  const payload = mocks.fetchers[2].submit.mock.lastCall[0];
  respond(2, { intent: "search_products", success: true, sourceId: payload.sourceId, requestId: payload.requestId,
    products: [product("p2", "Blue Hoodie")], hasNextPage: false, endCursor: null, pageSize: 10, ...overrides });
}
function configureReview() {
  act(() => selectProduct("Can't Stop Hoodie").props.onChange());
  click(button("Continue to Configure"));
  // The first preset creates a real non-zero price plan without relying on hook order.
  click(button("10%"));
  click(button("Review Changes"));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  global.React = React;
  mocks.loader = loader();
  mocks.location = { key: "nav-1", pathname: "/app/bulk-edit", search: "", state: null };
  mocks.fetchers = Array.from({ length: 3 }, () => ({ state: "idle", data: null, submit: vi.fn(), load: vi.fn() }));
  mocks.revalidator.state = "idle";
});
afterEach(() => { if (tree) act(() => tree.unmount()); tree = null; vi.useRealTimers(); });

describe("Bulk Edit acquisition helpers", () => {
  it("never token-prunes substring, contraction, negative or variant candidates", () => {
    for (const field of ["title", "vendor", "tags", "variantTitle", "sku", "price", "inventoryQuantity", "templateSuffix"]) {
      expect(buildShopifyCandidateQuery([{ field, operator: "contains", value: "cant stop" }])).toBe("");
    }
    expect(hasActiveProductFilters([{ operator: "is_empty", value: "" }])).toBe(true);
    expect(hasActiveProductFilters([{ operator: "contains", value: "" }])).toBe(false);
  });
  it("rejects responses from a previous request, previous source, or no pending work", () => {
    const pending = { requestId: "r2", sourceId: "s2" };
    expect(isCurrentProductResponse({ ...pending }, pending, "s2")).toBe(true);
    expect(isCurrentProductResponse({ requestId: "r1", sourceId: "s2" }, pending, "s2")).toBe(false);
    expect(isCurrentProductResponse({ ...pending }, pending, "s3")).toBe(false);
    expect(isCurrentProductResponse({ ...pending }, null, "s2")).toBe(false);
  });
  it("deduplicates pages and replaces stale product data rather than retaining it", () => {
    expect(mergeProductPages([product("p1", "Old")], [product("p1", "Fresh"), product("p2")]).map(p => p.title)).toEqual(["Fresh", "p2"]);
    expect(withoutCloneParameter("?clone=old&shop=test&host=embedded")).toBe("?shop=test&host=embedded");
  });
  it("uses no-store headers and suppresses action reloads but permits fresh GETs", () => {
    expect(headers({}).get("Cache-Control")).toContain("no-store");
    for (const formMethod of ["POST", "post", "DELETE"]) expect(shouldRevalidate({ formMethod, defaultShouldRevalidate: true })).toBe(false);
    expect(shouldRevalidate({ formMethod: "GET", defaultShouldRevalidate: true })).toBe(true);
    expect(shouldRevalidate({ currentUrl: new URL("https://app/app/bulk-edit?clone=run1&host=h"), nextUrl: new URL("https://app/app/bulk-edit?host=h"), defaultShouldRevalidate: true })).toBe(false);
    expect(shouldRevalidate({ currentUrl: new URL("https://app/app/bulk-edit?fromTitle=hoodie&host=h"), nextUrl: new URL("https://app/app/bulk-edit?host=h"), defaultShouldRevalidate: true })).toBe(false);
  });
});

describe("actual wizard acquisition lifecycle", () => {
  it("blocks immediately during debounce, scans every page, and reuses the complete source for later filters", () => {
    mocks.loader = loader({ hasNextPage: true, endCursor: "c1", totalProductCount: 3 });
    render();
    filter("hoodie");
    expect(selectProduct("Can't Stop Hoodie").props.disabled).toBe(true);
    expect(mocks.fetchers[2].submit).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(500));
    expect(mocks.fetchers[2].submit.mock.lastCall[0]).toMatchObject({ query: "", cursor: "c1", sourceId: "source-1", pageSize: "25" });
    completeSearch({ hasNextPage: true, endCursor: "c2" });
    expect(selectProduct("Can't Stop Hoodie").props.disabled).toBe(true);
    act(() => vi.advanceTimersByTime(500));
    expect(mocks.fetchers[2].submit.mock.lastCall[0]).toMatchObject({ cursor: "c2", pageSize: "10" });
    completeSearch({ products: [product("p3", "Green Hoodie")] });
    expect(selectProduct("Can't Stop Hoodie").props.disabled).toBe(false);
    filter("blue");
    act(() => vi.advanceTimersByTime(1000));
    expect(mocks.fetchers[2].submit).toHaveBeenCalledTimes(2);
    expect(selectProduct("Blue Hoodie").props.disabled).toBe(false);
  });
  it("keeps an unfinished filter blocked until explicit Clear All restores the loaded subset", () => {
    mocks.loader = loader({ hasNextPage: true, endCursor: "c1", totalProductCount: 100 });
    render(); filter("hoodie"); filter("");
    act(() => vi.advanceTimersByTime(1000));
    expect(mocks.fetchers[2].submit).not.toHaveBeenCalled();
    expect(button("Continue to Configure").props.disabled).toBe(true);
    click(button("Clear All"));
    expect(selectProduct("Can't Stop Hoodie").props.disabled).toBe(false);
    expect(text(tree.toJSON())).toContain("Showing 1 of 100 products");
  });
  it("applies the latest rule to a late unfiltered catalog page instead of restoring the old search", () => {
    mocks.loader = loader({ hasNextPage: true, endCursor: "c1" });
    render(); filter("hoodie"); act(() => vi.advanceTimersByTime(500));
    filter("mug");
    completeSearch({ products: [product("old", "Blue Hoodie"), product("new", "Coffee Mug")] });
    expect(selectProduct("Coffee Mug").props.disabled).toBe(false);
    expect(selectProduct("Blue Hoodie")).toBeUndefined();
    expect(filterInput().props.value).toBe("mug");
    expect(mocks.fetchers[2].submit).toHaveBeenCalledOnce();
  });
  it("does not replay old fetcher results after a new navigation or accept a timed-out response", () => {
    mocks.loader = loader({ hasNextPage: true, endCursor: "c1" });
    render(); filter("hoodie"); act(() => vi.advanceTimersByTime(500));
    const oldPayload = mocks.fetchers[2].submit.mock.lastCall[0];
    act(() => vi.advanceTimersByTime(30000));
    expect(text(tree.toJSON())).toContain("timed out");
    completeSearch();
    expect(text(tree.toJSON())).toContain("timed out");
    expect(selectProduct("Can't Stop Hoodie").props.disabled).toBe(true);
    mocks.location = { ...mocks.location, key: "nav-2" };
    mocks.loader = loader({ sourceId: "source-2", products: [product("fresh", "Fresh Product")] });
    respond(2, { success: true, requestId: oldPayload.requestId, sourceId: oldPayload.sourceId, products: [product("stale", "Stale Product")] });
    expect(selectProduct("Fresh Product")).toBeTruthy();
    expect(selectProduct("Stale Product")).toBeUndefined();
    expect(button("Continue to Configure").props.disabled).toBe(true);
  });
  it("keeps errors closed and exposes retry without treating an empty failure as a valid search", () => {
    mocks.loader = loader({ hasNextPage: true, endCursor: "c1" });
    render(); filter("hoodie"); act(() => vi.advanceTimersByTime(500));
    completeSearch({ success: false, products: [], error: "Catalog network failed" });
    expect(selectProduct("Can't Stop Hoodie").props.disabled).toBe(true);
    expect(text(tree.toJSON())).toContain("Catalog network failed");
    click(button("Retry product loading"));
    expect(mocks.revalidator.revalidate).toHaveBeenCalledOnce();
  });
  it("continues explicit Load All pages and carries the server's adaptive page size", () => {
    mocks.loader = loader({ hasNextPage: true, endCursor: "c1", totalProductCount: 3 });
    render(); click(button("Load All"));
    const url = new URL(mocks.fetchers[1].load.mock.lastCall[0], "https://app");
    expect(url.searchParams.get("pageSize")).toBe("25");
    respond(1, { sourceId: "source-1", requestId: url.searchParams.get("requestId"), products: [product("p2")], hasNextPage: true, endCursor: "c2", pageSize: 5 });
    const next = new URL(mocks.fetchers[1].load.mock.lastCall[0], "https://app");
    expect(next.searchParams.get("cursor")).toBe("c2");
    expect(next.searchParams.get("pageSize")).toBe("5");
    expect(selectProduct("Can't Stop Hoodie").props.disabled).toBe(true);
    respond(1, { sourceId: "source-1", requestId: next.searchParams.get("requestId"), products: [product("p3")], hasNextPage: false, endCursor: null, pageSize: 5 });
    expect(selectProduct("p3")).toBeTruthy();
    expect(selectProduct("Can't Stop Hoodie").props.disabled).toBe(false);
  });
  it("replaces stale loader data and clears selection on Step 1 revalidation", () => {
    render(); act(() => selectProduct("Can't Stop Hoodie").props.onChange());
    expect(button("Continue to Configure").props.disabled).toBe(false);
    mocks.loader = loader({ sourceId: "source-2", products: [product("fresh", "Fresh Product")] });
    refresh();
    expect(selectProduct("Can't Stop Hoodie")).toBeUndefined();
    expect(selectProduct("Fresh Product").props.checked).toBe(false);
    expect(button("Continue to Configure").props.disabled).toBe(true);
  });
  it("preserves Review and applied results through unrelated loader refreshes, but Start New remounts", () => {
    render(); configureReview();
    expect(button("Apply 1 Change")).toBeTruthy();
    mocks.loader = loader({ sourceId: "refreshed", products: [product("other", "Other Product")] });
    refresh();
    expect(button("Apply 1 Change")).toBeTruthy();
    expect(text(tree.toJSON())).toContain("Can't Stop Hoodie");
    expect(text(tree.toJSON())).not.toContain("Other Product");
    respond(0, { successCount: 1, errorCount: 0, totalProducts: 1, errors: [], undoChanges: [] });
    expect(text(tree.toJSON())).toContain("Changes Applied");
    mocks.loader = loader({ sourceId: "refreshed-again" }); refresh();
    expect(text(tree.toJSON())).toContain("Changes Applied");
    click(button("Start New Bulk Edit"));
    // React Router's anonymous fetcher receives a fresh useId on remount.
    mocks.fetchers[0].data = null;
    mocks.location = { ...mocks.location, key: "new-edit" }; refresh();
    expect(button("Continue to Configure").props.disabled).toBe(true);
    expect(text(tree.toJSON())).not.toContain("Changes Applied");
  });
  it("consumes clone URL once, keeps the intentional draft through cleanup, and never replays it after remount", () => {
    mocks.location.search = "?clone=run-old&host=h";
    mocks.loader = loader({ cloneEdit: { id: "run-old", name: "Old Run", changes: JSON.stringify([{ field: "price", modificationType: "decrease_percent" }]) } });
    render();
    expect(mocks.navigate).toHaveBeenCalledWith({ pathname: "/app/bulk-edit", search: "?host=h" }, { replace: true, state: { bulkEditWizardKey: "nav-1" } });
    expect(mocks.toast).toHaveBeenCalledOnce();
    mocks.location = { ...mocks.location, key: "cleanup-key", search: "?host=h", state: { bulkEditWizardKey: "nav-1" } };
    refresh();
    act(() => selectProduct("Can't Stop Hoodie").props.onChange()); click(button("Continue to Configure"));
    expect(all("input").some(node => node.props.value === "Old Run (copy)")).toBe(true);
    act(() => tree.unmount()); tree = null;
    mocks.loader = loader(); render();
    act(() => selectProduct("Can't Stop Hoodie").props.onChange()); click(button("Continue to Configure"));
    expect(all("input").some(node => node.props.value === "Old Run (copy)")).toBe(false);
    expect(mocks.toast).toHaveBeenCalledOnce();
  });

  it("carries only the applied Products title search, not an unsubmitted draft", () => {
    mocks.loader = { products: [product("p1")], pageInfo: {}, search: "Applied Hoodie" };
    act(() => { tree = TestRenderer.create(React.createElement(Products)); });
    act(() => all("s-search-field")[0].props.onInput({ target: { value: "Unsubmitted title" } }));
    const bulk = all("s-button").find(node => text(node) === "Bulk Edit");
    click(bulk);
    expect(mocks.navigate).toHaveBeenCalledWith("/app/bulk-edit?fromTitle=Applied+Hoodie");
    expect(productsBulkEditTarget("")).toBe("/app/bulk-edit");
  });

  it("seeds and consumes the applied title handoff without selecting products or restoring it after refresh", () => {
    mocks.location.search = "?fromTitle=hoodie&host=h";
    render();
    expect(filterInput().props.value).toBe("hoodie");
    expect(selectProduct("Can't Stop Hoodie").props.checked).toBe(false);
    expect(mocks.navigate).toHaveBeenCalledWith({ pathname: "/app/bulk-edit", search: "?host=h" }, { replace: true, state: { bulkEditWizardKey: "nav-1" } });
    mocks.location = { ...mocks.location, key: "cleanup-key", search: "?host=h", state: { bulkEditWizardKey: "nav-1" } };
    refresh();
    expect(filterInput().props.value).toBe("hoodie");
    act(() => tree.unmount()); tree = null; render();
    expect(filterInput().props.value).toBe("");
    expect(selectProduct("Can't Stop Hoodie").props.checked).toBe(false);
    expect(mocks.navigate).toHaveBeenCalledOnce();
  });
});
