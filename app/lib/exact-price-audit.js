/**
 * Independent, read-only audit of a frozen snapshotSelection() selection.
 * Applies only to one exact selling-price modification, with no rounding or
 * compare-at companion. It deliberately does not import the price calculator.
 *
 * target is a number (null when invalid); total/already/different/unreadable
 * count eligible variants, not change rows. productCount counts products with
 * eligible variants. distribution groups numerically equal current prices.
 * blocked is true for unreadable data or ANY mismatch with canonical changes.
 * An empty plan is valid when every selected variant is already at target.
 */
const NONE = new Set([undefined, null, "", "none"]);

// Never coerce null, blanks, booleans, or malformed strings to a zero price.
function readPrice(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

const identity = (productId, variantId) => JSON.stringify([productId, variantId]);
const validId = value => typeof value === "string" && value.length > 0;

export function auditExactPrice(selected = [], excludedVariantIds = new Set(), modifications = [], changes = []) {
  if (!Array.isArray(modifications) || modifications.length !== 1) return null;
  const mod = modifications[0];
  if (!mod || mod.field !== "price" || mod.type !== "exact" || !NONE.has(mod.rounding) || !NONE.has(mod.compareAtOption)) return null;

  const target = readPrice(mod.value);
  const excluded = excludedVariantIds instanceof Set ? excludedVariantIds : new Set(excludedVariantIds || []);
  const discrepancies = [];
  const expected = new Map();
  const selectedIds = new Set();
  const seenVariantIds = new Set();
  const products = new Set();
  const alreadyProducts = new Set();
  const differentProducts = new Set();
  const unreadableProducts = new Set();
  const groups = new Map();
  let total = 0, already = 0, different = 0, unreadable = 0, excludedCount = 0;

  if (target === null) discrepancies.push({ code: "invalid_target" });
  if (!Array.isArray(selected)) discrepancies.push({ code: "invalid_selection" });

  for (const product of Array.isArray(selected) ? selected : []) {
    if (!Array.isArray(product?.variants?.edges)) {
      discrepancies.push({ code: "unreadable_variants", productId: product?.id ?? null });
      continue;
    }
    for (const edge of product.variants.edges) {
      const variant = edge?.node;
      if (variant?.id && excluded.has(variant.id)) { excludedCount += 1; continue; }
      total += 1;
      const productId = product?.id ?? null, variantId = variant?.id ?? null;
      products.add(productId);
      const key = identity(productId, variantId);
      if (!validId(productId) || !validId(variantId)) discrepancies.push({ code: "invalid_identity", productId, variantId });
      if (seenVariantIds.has(variantId)) discrepancies.push({ code: "duplicate_selected_variant", productId, variantId });
      seenVariantIds.add(variantId);
      selectedIds.add(key);

      const price = readPrice(variant?.price);
      let group = groups.get(price);
      if (!group) { group = { price, count: 0, products: new Set() }; groups.set(price, group); }
      group.count += 1;
      group.products.add(productId);
      if (price === null) {
        unreadable += 1;
        unreadableProducts.add(productId);
        discrepancies.push({ code: "unreadable_price", productId, variantId });
      } else if (target !== null && price === target) {
        already += 1;
        alreadyProducts.add(productId);
      } else if (target !== null) {
        different += 1;
        differentProducts.add(productId);
        expected.set(key, { productId, variantId, field: "price", oldValue: variant.price, newValue: target });
      }
    }
  }

  const canonical = new Map();
  if (!Array.isArray(changes)) discrepancies.push({ code: "invalid_changes" });
  for (const change of Array.isArray(changes) ? changes : []) {
    const productId = change?.productId ?? null, variantId = change?.variantId ?? null;
    const key = identity(productId, variantId);
    if (!change || change.field !== "price" || !validId(productId) || !validId(variantId)) {
      discrepancies.push({ code: "unexpected_change", productId, variantId, field: change?.field ?? null });
      continue;
    }
    if (canonical.has(key)) discrepancies.push({ code: "duplicate_change", productId, variantId });
    canonical.set(key, change);
    const wanted = expected.get(key);
    if (!wanted) {
      discrepancies.push({ code: selectedIds.has(key) ? "unnecessary_change" : "out_of_selection_change", productId, variantId });
      continue;
    }
    if (readPrice(change.oldValue) !== readPrice(wanted.oldValue)) {
      discrepancies.push({ code: "before_mismatch", productId, variantId, expected: wanted.oldValue, actual: change.oldValue });
    }
    if (readPrice(change.newValue) !== target) {
      discrepancies.push({ code: "after_mismatch", productId, variantId, expected: target, actual: change.newValue });
    }
  }
  for (const [key, change] of expected) {
    if (!canonical.has(key)) discrepancies.push({ code: "missing_change", productId: change.productId, variantId: change.variantId });
  }

  const distribution = [...groups.values()]
    .sort((a, b) => a.price === null ? 1 : b.price === null ? -1 : a.price - b.price)
    .map(group => ({ price: group.price, count: group.count, productCount: group.products.size, isTarget: target !== null && group.price === target }));

  return {
    target, targetInput: mod.value, total, productCount: products.size,
    already, different, unreadable, excludedCount,
    alreadyProductCount: alreadyProducts.size,
    differentProductCount: differentProducts.size,
    unreadableProductCount: unreadableProducts.size,
    expectedChangeCount: expected.size,
    plannedChangeCount: Array.isArray(changes) ? changes.length : 0,
    zeroMatches: total === 0,
    allAlready: total > 0 && target !== null && already === total,
    distribution,
    expectedChanges: [...expected.values()],
    discrepancies,
    blocked: discrepancies.length > 0,
  };
}
