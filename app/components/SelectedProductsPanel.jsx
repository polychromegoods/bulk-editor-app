/* eslint-disable react/prop-types -- Read-only Shopify records; the public shape is documented below without adding a runtime dependency. */
import React, { useEffect, useId, useMemo, useState } from "react";

const EMPTY_PRODUCTS = [];
const EMPTY_CHANGES = [];
const EMPTY_EXCLUDED = new Set();
const PRODUCTS_PER_PAGE = 10;
const VARIANTS_PER_PAGE = 20;
const EMPTY_PLAN = { productChanges: 0, variantIds: new Set(), prices: new Map() };

const styles = {
  panel: { minWidth: 0, color: "#202223", padding: "16px", border: "1px solid #d2d5d8", borderRadius: "12px", background: "#fff" },
  heading: { margin: "0 0 8px", fontSize: "18px", lineHeight: 1.4 },
  help: { margin: "4px 0", color: "#616161", fontSize: "13px", lineHeight: 1.5 },
  input: { width: "100%", minWidth: 0, minHeight: "44px", boxSizing: "border-box", padding: "10px 12px", border: "1px solid #8c9196", borderRadius: "8px", font: "inherit", fontSize: "16px", background: "#fff", color: "#202223" },
  list: { listStyle: "none", padding: 0, margin: "12px 0 0" },
  product: { padding: "14px 0", borderTop: "1px solid #e1e3e5", overflowWrap: "anywhere" },
  row: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "12px" },
  title: { margin: "0 0 4px", fontSize: "15px", lineHeight: 1.5 },
  button: { minHeight: "44px", padding: "8px 12px", border: "1px solid #b5b5b5", borderRadius: "8px", background: "#f7f7f7", color: "#202223", font: "inherit", fontSize: "13px", whiteSpace: "normal" },
  pager: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", marginTop: "12px" },
  variant: { marginTop: "8px", padding: "12px", background: "#f6f6f7", borderRadius: "8px", fontSize: "13px", lineHeight: 1.6, overflowWrap: "anywhere" },
};

// Treat straight/curly apostrophes alike, including when the shopper omits them.
function searchable(value) {
  return String(value ?? "").toLowerCase().replace(/['\u2018\u2019\u02bc\uff07]/g, "").replace(/\s+/g, " ").trim();
}

function numericPrice(value) {
  if (value == null || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function priceLabel(value) {
  const number = numericPrice(value);
  // Match the existing editor's price notation; no currency conversion occurs.
  return number === null ? "Unavailable" : `$${number.toFixed(2)}`;
}

function priceRange(variants, prices) {
  let min = Infinity;
  let max = -Infinity;
  let missing = false;
  for (const { variant } of variants) {
    const value = prices?.has(variant.id) ? prices.get(variant.id) : variant.price;
    const number = numericPrice(value);
    if (number === null) missing = true;
    else { min = Math.min(min, number); max = Math.max(max, number); }
  }
  if (min === Infinity) return "Unavailable";
  const range = min === max ? priceLabel(min) : `${priceLabel(min)} – ${priceLabel(max)}`;
  return missing ? `${range} (some prices unavailable)` : range;
}

const ProductRow = React.memo(function ProductRow({ row, plan, query }) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [variantPaging, setVariantPaging] = useState({ query: "", page: 0 });
  useEffect(() => { setVariantPaging({ query, page: 0 }); }, [query]);
  const shownVariants = useMemo(() => !query || row.searchTitle.includes(query)
    ? row.variants : row.variants.filter(item => item.searchText.includes(query)), [row, query]);
  const pages = Math.max(1, Math.ceil(shownVariants.length / VARIANTS_PER_PAGE));
  const page = Math.min(variantPaging.query === query ? variantPaging.page : 0, pages - 1);
  const start = page * VARIANTS_PER_PAGE;
  const proposedRange = useMemo(() => plan.prices.size ? priceRange(row.variants, plan.prices) : null, [row, plan]);
  const affected = plan.variantIds.size;
  const hasChanges = affected > 0 || plan.productChanges > 0;

  return (
    <li style={styles.product}>
      <article aria-labelledby={`${id}-title`}>
        <div style={styles.row}>
          <div style={{ flex: "1 1 220px", minWidth: 0 }}>
            <h3 id={`${id}-title`} style={styles.title}>{row.product.title || "Untitled product"}</h3>
            <p style={styles.help}>{row.variants.length} selected variant{row.variants.length === 1 ? "" : "s"}</p>
            <p style={styles.help}>
              {!hasChanges ? "No planned changes" : <>
                {affected > 0 && `${affected} of ${row.variants.length} selected variants affected`}
                {affected > 0 && plan.productChanges > 0 && " · "}
                {plan.productChanges > 0 && `${plan.productChanges} product-level change${plan.productChanges === 1 ? "" : "s"}`}
              </>}
            </p>
            <p style={styles.help}>Current price: {row.currentRange}</p>
            {proposedRange !== null && <p style={styles.help}>Proposed selling price: {proposedRange}</p>}
          </div>
          <button
            type="button"
            style={styles.button}
            aria-label={`${expanded ? "Hide" : "Show"} selected variants for ${row.product.title || "Untitled product"}`}
            aria-expanded={expanded}
            aria-controls={`${id}-variants`}
            onClick={() => setExpanded(value => !value)}
          >
            {expanded ? "Hide variants" : "Show variants"}
          </button>
        </div>
        <div id={`${id}-variants`} hidden={!expanded}>
          {expanded && <>
            {shownVariants.length !== row.variants.length && <p style={styles.help}>
              {shownVariants.length} matching selected variant{shownVariants.length === 1 ? "" : "s"} of {row.variants.length}
            </p>}
            <ul aria-label={`Selected variants for ${row.product.title || "Untitled product"}`} style={styles.list}>
              {shownVariants.slice(start, start + VARIANTS_PER_PAGE).map(({ variant }) => {
                const proposed = plan.prices.get(variant.id);
                const priceChanged = plan.prices.has(variant.id);
                return (
                  <li key={variant.id} style={styles.variant}>
                    <strong>{variant.title || "Default Title"}</strong>
                    {variant.sku && <div>SKU: {variant.sku}</div>}
                    <div>Current price: {priceChanged ? <s>{priceLabel(variant.price)}</s> : priceLabel(variant.price)}</div>
                    {priceChanged
                      ? <div>Proposed selling price: <strong>{priceLabel(proposed)}</strong></div>
                      : <div>Selling price unchanged</div>}
                    <div>{plan.variantIds.has(variant.id) ? "Planned variant changes" : "No planned changes"}</div>
                  </li>
                );
              })}
            </ul>
            {shownVariants.length === 0 && <p style={styles.help}>No selected variants.</p>}
            {pages > 1 && <nav aria-label={`Selected variant pages for ${row.product.title || "Untitled product"}`} style={styles.pager}>
              <button type="button" style={styles.button}
                aria-label={`Previous selected variants for ${row.product.title || "Untitled product"}`}
                disabled={page === 0}
                onClick={() => setVariantPaging({ query, page: Math.max(0, page - 1) })}>Previous variants</button>
              <span role="status" style={styles.help}>Variants {start + 1}–{Math.min(start + VARIANTS_PER_PAGE, shownVariants.length)} of {shownVariants.length}</span>
              <button type="button" style={styles.button}
                aria-label={`Next selected variants for ${row.product.title || "Untitled product"}`}
                disabled={page === pages - 1}
                onClick={() => setVariantPaging({ query, page: Math.min(pages - 1, page + 1) })}>Next variants</button>
            </nav>}
          </>}
        </div>
      </article>
    </li>
  );
});

/**
 * Read-only view of the frozen selection, not the catalog or change-only preview.
 * selected: Product[] with variants.edges[].node (snapshotSelection().selected).
 * excludedVariantIds: Set<string> (snapshotSelection().excluded); never mutated.
 * changes: canonical { productId, variantId|null, field, oldValue, newValue }[].
 * Missing changes mean no planned changes, not that every selected item is affected.
 * Search covers product titles and selected variant titles/SKUs across every page.
 * A product-title match shows all its selected variants; a variant/SKU match shows
 * only matching selected variants. Browsing never changes the parent's targets.
 */
export default function SelectedProductsPanel({ selected = EMPTY_PRODUCTS, excludedVariantIds = EMPTY_EXCLUDED, changes = EMPTY_CHANGES }) {
  const id = useId();
  const [search, setSearch] = useState("");
  const [requestedPage, setPage] = useState(0);
  const query = searchable(search);
  const rows = useMemo(() => {
    const excluded = excludedVariantIds instanceof Set ? excludedVariantIds : new Set(excludedVariantIds || []);
    return (selected || []).map(product => {
      const variants = (product.variants?.edges || []).flatMap(({ node }) => node?.id && !excluded.has(node.id)
        ? [{ variant: node, searchText: searchable(`${node.title || ""} ${node.sku || ""}`) }] : []);
      return { product, variants, ids: new Set(variants.map(item => item.variant.id)), searchTitle: searchable(product.title), currentRange: priceRange(variants) };
    });
  }, [selected, excludedVariantIds]);
  const plans = useMemo(() => {
    const byProduct = new Map(rows.map(row => [row.product.id, row]));
    const result = new Map();
    for (const change of changes || []) {
      const row = byProduct.get(change?.productId);
      if (!row || (change.variantId != null && !row.ids.has(change.variantId))) continue;
      let plan = result.get(change.productId);
      if (!plan) {
        plan = { productChanges: 0, variantIds: new Set(), prices: new Map() };
        result.set(change.productId, plan);
      }
      if (change.variantId == null) plan.productChanges += 1;
      else {
        plan.variantIds.add(change.variantId);
        if (change.field === "price" && numericPrice(change.newValue) !== null) {
          plan.prices.set(change.variantId, change.newValue);
        }
      }
    }
    return result;
  }, [rows, changes]);
  const matches = useMemo(() => !query ? rows : rows.filter(row => row.searchTitle.includes(query)
    || row.variants.some(item => item.searchText.includes(query))), [rows, query]);
  const pages = Math.max(1, Math.ceil(matches.length / PRODUCTS_PER_PAGE));
  const page = Math.min(requestedPage, pages - 1);
  const start = page * PRODUCTS_PER_PAGE;
  const selectedVariantCount = useMemo(() => rows.reduce((total, row) => total + row.variants.length, 0), [rows]);

  return (
    <section aria-labelledby={`${id}-heading`} style={styles.panel}>
      <h2 id={`${id}-heading`} style={styles.heading}>Selected products</h2>
      <p style={styles.help}>{rows.length} product{rows.length === 1 ? "" : "s"} · {selectedVariantCount} selected variant{selectedVariantCount === 1 ? "" : "s"}</p>
      <p style={styles.help}>{plans.size ? `${plans.size} of ${rows.length} products with planned changes` : "No planned changes"}</p>
      <label htmlFor={`${id}-search`} style={{ ...styles.help, display: "block", marginTop: "12px", marginBottom: "4px" }}>Search selected products</label>
      <input id={`${id}-search`} type="search" aria-label="Search selected products"
        aria-describedby={`${id}-search-help`} value={search} placeholder="Product name, selected variant or SKU"
        style={styles.input} onChange={event => { setSearch(event.target.value); setPage(0); }} />
      <p id={`${id}-search-help`} style={styles.help}>Search all selected products, including unchanged products. Browsing this list does not change your selection.</p>
      <p role="status" aria-live="polite" style={styles.help}>
        {matches.length > 0
          ? `Showing ${start + 1}–${Math.min(start + PRODUCTS_PER_PAGE, matches.length)} of ${matches.length} selected products${query ? ` (${rows.length} total)` : ""} · Page ${page + 1} of ${pages}`
          : rows.length > 0 ? "No selected products match your search." : "No products selected."}
      </p>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- A scrollable region must be focusable for keyboard scrolling. */}
      <div role="region" aria-label="Selected products viewport" tabIndex={0}
        style={{ maxHeight: "clamp(200px, 36vh, 380px)", overflowY: "auto", overscrollBehavior: "contain" }}>
        <ul aria-label="Selected product list" style={styles.list}>
          {matches.slice(start, start + PRODUCTS_PER_PAGE).map(row => <ProductRow key={row.product.id} row={row} plan={plans.get(row.product.id) || EMPTY_PLAN} query={query} />)}
        </ul>
      </div>
      {matches.length > PRODUCTS_PER_PAGE && <nav aria-label="Selected product pages" style={styles.pager}>
        <button type="button" style={styles.button} aria-label="Previous selected products" disabled={page === 0}
          onClick={() => setPage(Math.max(0, page - 1))}>Previous</button>
        <span style={styles.help}>Page {page + 1} of {pages}</span>
        <button type="button" style={styles.button} aria-label="Next selected products" disabled={page === pages - 1}
          onClick={() => setPage(Math.min(pages - 1, page + 1))}>Next</button>
      </nav>}
    </section>
  );
}
