// Search yields candidate products only. Membership is decided locally with
// Shopify's product/variant boundary intact; siblings cannot satisfy each other's rules.
const VARIANT_FIELDS = new Set(['variantTitle', 'sku', 'price', 'compareAtPrice', 'inventoryQuantity', 'weight', 'tracked']);
const NUMERIC = new Set(['price', 'compareAtPrice', 'inventoryQuantity', 'weight']);
const EMPTY = new Set(['is_empty', 'is_not_empty']);
export const isVariantRule = rule => VARIANT_FIELDS.has(rule.field);
export const activeRules = rules => rules.filter(r => EMPTY.has(r.operator) || String(r.value ?? '').trim() !== '');
// The untouched initial title box means browse. A deliberately added or
// modified rule must be completed or removed; never fall back to all products.
export const incompleteRules = rules => rules.some(r => {
  if (EMPTY.has(r.operator)) return false;
  const value = String(r.value ?? '').trim(), max = String(r.value2 ?? '').trim();
  if (!value) return !!r.required || rules.length > 1 || r.field !== 'title' || r.operator !== 'contains';
  if (NUMERIC.has(r.field) && !Number.isFinite(Number(value))) return true;
  return r.operator === 'between' && (!max || !Number.isFinite(Number(max)) || Number(max) < Number(value));
});
const normalized = (value, field) => {
  const text = String(value ?? '').trim().toLowerCase().replace(/['’]/g, '');
  return field === 'variantTitle' ? text.replace(/\s+/g, '') : text;
};
function matchesValue(raw, rule) {
  const { field, operator } = rule;
  const empty = raw == null || raw === '' || (field === 'variantTitle' && raw === 'Default Title');
  if (EMPTY.has(operator)) return operator === 'is_empty' ? empty : !empty;
  if (NUMERIC.has(field)) {
    if (empty || String(rule.value ?? '').trim() === '') return false;
    const n = Number(raw), v = Number(rule.value);
    if (!Number.isFinite(n) || !Number.isFinite(v)) return false;
    switch (operator) {
      case 'equals': return n === v;
      case 'not_equals': return n !== v;
      case 'greater_than': return n > v;
      case 'less_than': return n < v;
      case 'greater_or_equal': return n >= v;
      case 'less_or_equal': return n <= v;
      case 'between': return String(rule.value2 ?? '').trim() !== '' && Number.isFinite(Number(rule.value2)) && n >= v && n <= Number(rule.value2);
      default: return false;
    }
  }
  const value = normalized(raw, field), target = normalized(rule.value, field);
  switch (operator) {
    case 'contains': return value.includes(target);
    case 'not_contains': return !value.includes(target);
    case 'equals': return value === target;
    case 'not_equals': return value !== target;
    case 'starts_with': return value.startsWith(target);
    case 'ends_with': return value.endsWith(target);
    default: return false;
  }
}
function matchesProduct(product, rule) {
  if (rule.field.startsWith('metafield::')) {
    const [, namespace, key] = rule.field.split('::');
    const match = product.metafields?.edges?.find(({node}) => node.namespace === namespace && node.key === key);
    return matchesValue(match?.node.value, rule);
  }
  if (rule.field === 'tags') {
    const tags = product.tags || [];
    if (EMPTY.has(rule.operator)) return matchesValue(tags.join(', '), rule);
    const negative = rule.operator === 'not_equals' || rule.operator === 'not_contains';
    return negative ? tags.every(tag => matchesValue(tag, rule)) : tags.some(tag => matchesValue(tag, rule));
  }
  return matchesValue(product[rule.field], rule);
}
function matchesVariant(variant, rule) {
  if (rule.field === 'weight' && !variant.inventoryItem?.measurement) return false;
  if (rule.field === 'tracked' && typeof variant.inventoryItem?.tracked !== 'boolean') return false;
  const value = rule.field === 'variantTitle' ? variant.title
    : rule.field === 'weight' ? variant.inventoryItem.measurement.weight?.value
    : rule.field === 'tracked' ? variant.inventoryItem.tracked : variant[rule.field];
  return matchesValue(value, rule);
}

export function filterCatalog(products, rules) {
  if (incompleteRules(rules)) return {rows: [], matchIds: new Set(), hasVariantRules: rules.some(isVariantRule)};
  const active = activeRules(rules), vr = active.filter(isVariantRule), pr = active.filter(r => !isVariantRule(r));
  const rows = [], matchIds = new Set(), seen = new Set();
  for (const product of products || []) {
    if (!product?.id || seen.has(product.id) || !pr.every(rule => matchesProduct(product, rule))) continue;
    const variants = (product.variants?.edges || []).map(edge => edge.node).filter(v => v?.id && vr.every(rule => matchesVariant(v, rule)));
    if (!variants.length) continue;
    seen.add(product.id);
    rows.push(product);
    for (const v of variants) matchIds.add(v.id);
  }
  return { rows, matchIds, hasVariantRules: vr.length > 0 };
}

export function snapshotSelection(catalog, checkedProducts, checkedVariants) {
  const selected = [], members = [], excluded = new Set();
  let count = 0;
  for (const product of catalog.rows) {
    if (!checkedProducts.has(product.id)) continue;
    const variantIds = [];
    for (const {node} of product.variants.edges) {
      if (catalog.matchIds.has(node.id) && checkedVariants.has(node.id)) variantIds.push(node.id);
      else excluded.add(node.id);
    }
    if (!variantIds.length) continue;
    selected.push(product); // Immutable React loader records; retain siblings for collision validation.
    members.push({id: product.id, variantIds});
    count += variantIds.length;
  }
  return { selected, excluded, count, scope: {version: 1, products: members} };
}

export function hasDuplicateChanges(changes) {
  const seen = new Set();
  for (const c of changes) {
    const key = JSON.stringify([c?.productId, c?.variantId ?? null, c?.field]);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

// Old tabs lack a reviewed scope and must reload rather than submit a stale plan.
export function validateReviewedScope(scope, changes) {
  if (scope?.version !== 1 || !Array.isArray(scope.products) || !scope.products.length || !Array.isArray(changes) || !changes.length) return false;
  if (hasDuplicateChanges(changes)) return false;
  const allowed = new Map();
  for (const row of scope.products) {
    if (!row || typeof row.id !== 'string' || allowed.has(row.id) || !Array.isArray(row.variantIds) || !row.variantIds.length || row.variantIds.some(id => typeof id !== 'string' || !id)) return false;
    allowed.set(row.id, new Set(row.variantIds));
  }
  const productFields = new Set(['title','handle','vendor','productType','status','tags','templateSuffix']);
  const variantFields = new Set(['variantTitle','price','compareAtPrice','inventoryQuantity','sku','barcode','cost','weight','weightUnit','tracked','taxable']);
  return changes.every(c => {
    if (!c || typeof c.field !== 'string' || !allowed.has(c.productId)) return false;
    const productLevel = productFields.has(c.field) || c.field.startsWith('metafield::');
    return productLevel ? c.variantId == null : variantFields.has(c.field) && allowed.get(c.productId).has(c.variantId);
  });
}
