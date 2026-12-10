// Only named selectedOptions identify a dimension. Titles and option positions
// are deliberately never used to infer which variants should receive a price.
const normalize = value => typeof value === "string" ? value.trim().toLowerCase() : "";
const hasId = value => typeof value === "string" && value.trim() !== "";
const isBlank = value => value == null || (typeof value === "string" && value.trim() === "");

// Decimal strings stay decimal strings throughout: no parseFloat, toFixed, or
// binary rounding. Existing prices may carry extra precision; typed prices may
// have only whole units or cents. There is no assumed Shopify maximum amount.
function decimal(value, typed = false) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const pattern = typed ? /^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/ : /^\d+(?:\.\d+)?$/;
  if (!pattern.test(text)) return null;
  let [whole, fraction = ""] = text.split(".");
  whole = (whole || "0").replace(/^0+(?=\d)/, "");
  fraction = fraction.replace(/0+$/, "").padEnd(2, "0");
  return `${whole}.${fraction}`;
}

function compareDecimal(a, b) {
  const [aw, af] = a.split("."), [bw, bf] = b.split(".");
  if (aw.length !== bw.length) return aw.length < bw.length ? -1 : 1;
  if (aw !== bw) return aw < bw ? -1 : 1;
  const length = Math.max(af.length, bf.length);
  const left = af.padEnd(length, "0"), right = bf.padEnd(length, "0");
  return left === right ? 0 : left < right ? -1 : 1;
}

function namedOptions(selectedOptions) {
  if (!Array.isArray(selectedOptions)) return [];
  const names = new Map();
  for (const option of selectedOptions) {
    const key = normalize(option?.name);
    if (!key || key === "title") continue; // Shopify's default Title is not a size.
    const entries = names.get(key) || [];
    entries.push(option);
    names.set(key, entries);
  }
  const result = [];
  for (const [key, entries] of names) {
    // Even duplicate names with identical values are ambiguous metadata.
    if (entries.length !== 1 || !normalize(entries[0]?.value)) continue;
    const { name, value } = entries[0];
    result.push({ key, name: name.trim(), value: value.trim(), valueKey: normalize(value) });
  }
  return result;
}

/**
 * Snapshot the selected products minus excluded variants. `total` counts all
 * scoped variants, including variants lacking usable option metadata. Keys are
 * trimmed, lowercase names/values; labels preserve their first source spelling.
 * An empty defaultKey requires an explicit dimension chooser.
 */
export function buildSizeCatalog(selected, excludedVariantIds = new Set()) {
  const excluded = excludedVariantIds instanceof Set ? excludedVariantIds
    : new Set(Array.isArray(excludedVariantIds) ? excludedVariantIds : []);
  const records = new Map(), conflicting = new Set();
  for (const product of Array.isArray(selected) ? selected : []) {
    if (!hasId(product?.id)) continue;
    for (const edge of Array.isArray(product.variants?.edges) ? product.variants.edges : []) {
      const variant = edge?.node;
      if (!hasId(variant?.id) || excluded.has(variant.id) || conflicting.has(variant.id)) continue;
      const previous = records.get(variant.id);
      if (previous) {
        if (previous.productId !== product.id) {
          // A variant cannot safely belong to two products in one snapshot.
          records.delete(variant.id);
          conflicting.add(variant.id);
        }
        continue;
      }
      records.set(variant.id, {
        productId: product.id,
        productTitle: product.title ?? "",
        variantId: variant.id,
        variantTitle: variant.title ?? "",
        oldValue: typeof variant.price === "string" ? variant.price : null,
        price: decimal(variant.price),
        options: namedOptions(variant.selectedOptions),
      });
    }
  }
  const variants = [...records.values()], dimensions = new Map();
  for (const variant of variants) {
    for (const option of variant.options) {
      if (!dimensions.has(option.key)) dimensions.set(option.key, { key: option.key, label: option.name });
    }
  }
  const options = [...dimensions.values()];
  const sizeLike = options.filter(option => /(?:^|[^a-z0-9])sizes?(?:$|[^a-z0-9])/.test(option.key));
  const defaultKey = dimensions.has("size") ? "size" : sizeLike.length === 1 ? sizeLike[0].key : "";
  return { options, defaultKey, total: variants.length, variants };
}

function chosenOption(catalog, optionKey) {
  const key = normalize(optionKey);
  if (!key) return null;
  return catalog?.options?.find(option => option.key === key) ?? null;
}

/** Price ranges are exact decimal strings, or null if all current prices are missing. */
export function sizeGroups(catalog, optionKey) {
  const dimension = chosenOption(catalog, optionKey);
  if (!dimension) return [];
  const groups = new Map();
  for (const variant of catalog.variants) {
    const option = variant.options.find(candidate => candidate.key === dimension.key);
    if (!option) continue;
    let group = groups.get(option.valueKey);
    if (!group) {
      group = { key: option.valueKey, label: option.value, count: 0, minPrice: null, maxPrice: null };
      groups.set(option.valueKey, group);
    }
    group.count += 1;
    if (variant.price !== null) {
      if (group.minPrice === null || compareDecimal(variant.price, group.minPrice) < 0) group.minPrice = variant.price;
      if (group.maxPrice === null || compareDecimal(variant.price, group.maxPrice) > 0) group.maxPrice = variant.price;
    }
  }
  return [...groups.values()];
}

function configuration(catalog, mod) {
  if (mod?.field !== "price" || mod?.type !== "by_size") {
    return { problem: "Choose a Price by size modification." };
  }
  const dimension = chosenOption(catalog, mod.sizeOptionKey);
  if (!dimension) return { problem: "Choose an available option dimension for size pricing." };
  const groups = new Map(sizeGroups(catalog, dimension.key).map(group => [group.key, group]));
  const entries = mod.sizePrices;
  if (entries != null && (typeof entries !== "object" || Array.isArray(entries))) {
    return { problem: "Enter a price for at least one size using whole units or cents." };
  }
  const prices = new Map();
  for (const [key, value] of Object.entries(entries ?? {})) {
    if (isBlank(value)) continue; // Blank stale keys do not accidentally target anything.
    const group = groups.get(key);
    if (!group) return { problem: `The size “${key}” is no longer in the selected option. Clear its price or choose the correct option.` };
    const price = decimal(value, true);
    if (price === null) {
      return { problem: `Enter a nonnegative decimal price for “${group.label}” using whole units or up to two decimal places (no exponent notation).` };
    }
    prices.set(key, price);
  }
  if (!prices.size) return { problem: "Enter a price for at least one size. Leave other sizes blank to keep their current prices." };
  for (const variant of catalog.variants) {
    const option = variant.options.find(candidate => candidate.key === dimension.key);
    if (option && prices.has(option.valueKey) && variant.price === null) {
      return { problem: `The current price for “${variant.variantTitle || variant.variantId}” in size “${option.value}” is unavailable or invalid. Reload the selected products before pricing this size.` };
    }
  }
  return { problem: null, dimension, prices };
}

// The editor sends one productVariantsBulkUpdate per product so undo and
// per-product history stay atomic. Shopify accepts at most 250 input objects.
export function sizeBatchProblem(changes) {
  const sizeProducts = new Set(changes.filter(c => c.field === "price" && c.modificationType === "by_size").map(c => c.productId));
  if (!sizeProducts.size) return null;
  const byProduct = new Map();
  for (const change of changes) {
    if (!sizeProducts.has(change.productId) || !change.variantId || change.field === "inventoryQuantity") continue;
    if (!byProduct.has(change.productId)) byProduct.set(change.productId, new Set());
    const ids = byProduct.get(change.productId); ids.add(change.variantId);
    if (ids.size > 250) return `More than 250 variants would change on “${change.productTitle || change.productId}”. Select fewer variants for this product and run the remaining sizes in a separate edit.`;
  }
  return null;
}

/** An unchanged, otherwise valid price configuration is not an error. */
export function sizePriceProblem(catalog, mod) {
  return configuration(catalog, mod).problem;
}

/** Invalid configurations fail closed: no partial price rows are returned. */
export function sizePriceRows(catalog, mod) {
  const config = configuration(catalog, mod);
  if (config.problem) return [];
  const result = [];
  for (const variant of catalog.variants) {
    const option = variant.options.find(candidate => candidate.key === config.dimension.key);
    if (!option || variant.price === null) continue;
    const price = config.prices.get(option.valueKey);
    if (price === undefined || compareDecimal(variant.price, price) === 0) continue;
    result.push({
      productId: variant.productId,
      productTitle: variant.productTitle,
      variantId: variant.variantId,
      variantTitle: variant.variantTitle,
      field: "price",
      oldValue: variant.oldValue,
      newValue: price,
      modificationType: "by_size",
      sizeOption: { name: option.name, value: option.value },
    });
  }
  return result;
}
