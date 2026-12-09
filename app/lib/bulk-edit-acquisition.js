// Shopify's token search is not equivalent to the editor's substring/variant
// predicates. An unfiltered authorized catalog is the safe candidate superset.
export function buildShopifyCandidateQuery() {
  return "";
}

export function hasActiveProductFilters(rules = []) {
  return rules.some(rule => ["is_empty", "is_not_empty"].includes(rule.operator)
    || String(rule.value ?? "").trim() !== "");
}

export function productFilterKey(rules = []) {
  return JSON.stringify(rules.map(({ field, operator, value, value2 }) => ({
    field, operator, value: String(value ?? ""), value2: String(value2 ?? ""),
  })));
}

export function isCurrentProductResponse(response, pending, sourceId) {
  return !!pending && response?.requestId === pending.requestId
    && pending.sourceId === sourceId && response?.sourceId === sourceId;
}

export function productCompletenessError(products = [], hasNextPage = false) {
  if (hasNextPage) return "Not all products were loaded. Load the remaining products before configuring an edit.";
  if (products.some(product => product.variants?.pageInfo?.hasNextPage)) {
    return "A product has more than 100 variants. This editor cannot safely configure a partial variant list; narrow the product scope or use Shopify's editor.";
  }
  return null;
}

export function mergeProductPages(current = [], incoming = []) {
  const merged = new Map(current.map(product => [product.id, product]));
  for (const product of incoming) merged.set(product.id, product);
  return [...merged.values()];
}

export function withoutCloneParameter(search = "") {
  const params = new URLSearchParams(search);
  params.delete("clone");
  params.delete("fromTitle");
  return params.size ? `?${params.toString()}` : "";
}

export function productsBulkEditTarget(appliedSearch = "") {
  if (!appliedSearch) return "/app/bulk-edit";
  return `/app/bulk-edit?${new URLSearchParams({ fromTitle: appliedSearch })}`;
}

export function initialProductFilterRules(search = "") {
  return [{ id: 1, field: "title", operator: "contains", value: new URLSearchParams(search).get("fromTitle") || "", value2: "" }];
}
