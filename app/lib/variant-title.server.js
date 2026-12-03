import {
  decodeVariantTitle,
  encodeVariantTitle,
  parseVariantTitle,
  titleFromOptions,
} from "./variant-title";

async function readProductVariants(admin, productId) {
  const variants = [];
  let after = null;
  do {
    const response = await admin.graphql(`#graphql
      query VariantTitleOptions($productId: ID!, $after: String) {
        product(id: $productId) {
          variants(first: 250, after: $after) {
            nodes { id title selectedOptions { name value } }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`, { variables: { productId, after } });
    const result = await response.json();
    if (result.errors?.length) throw new Error(result.errors.map(error => error.message).join("; "));
    const connection = result.data?.product?.variants;
    if (!connection) throw new Error("Could not load this product's variant options. No title changes were applied.");
    variants.push(...connection.nodes);
    if (!connection.pageInfo.hasNextPage) break;
    const next = connection.pageInfo.endCursor;
    if (!next || next === after) throw new Error("Could not load every variant to check for duplicate titles. Please retry.");
    after = next;
  } while (after !== null);
  return variants;
}

function sameOptions(left, right) {
  return left.length === right.length && left.every((option, index) =>
    option.name === right[index].name && option.value === right[index].value);
}

/**
 * Title edits only: caller supplies {variantId, oldValue, newValue}.
 * Both values may be exact history snapshots when undoing.
 * Read every sibling, but return mutation inputs ONLY for requested variant IDs.
 */
export async function prepareVariantTitleChanges(admin, productId, changes) {
  const plans = new Map();
  if (!changes.length) return plans;
  const variants = await readProductVariants(admin, productId);
  const byId = new Map(variants.map(variant => [variant.id, variant]));
  for (const change of changes) {
    if (plans.has(change.variantId)) {
      throw new Error("Use one Variant Title modification at a time. Combine text edits into one Search/Replace or run them separately.");
    }
    const variant = byId.get(change.variantId);
    if (!variant) throw new Error("A selected variant no longer belongs to this product. Reload before editing.");
    const currentOptions = variant.selectedOptions;
    if (!currentOptions?.length) throw new Error("Variant options are unavailable. Reload before editing.");
    const expected = decodeVariantTitle(change.oldValue);
    const expectedTitle = expected?.title ?? change.oldValue;
    if (variant.title !== expectedTitle || (expected && !sameOptions(currentOptions, expected.selectedOptions))) {
      throw new Error(`Variant "${variant.title}" changed since this edit was prepared. Reload before applying or undoing it.`);
    }
    const target = decodeVariantTitle(change.newValue);
    let selectedOptions;
    if (target) {
      selectedOptions = target.selectedOptions;
      if (selectedOptions.length !== currentOptions.length
        || selectedOptions.some((option, index) => option.name !== currentOptions[index].name || !option.value.trim())) {
        throw new Error("The product's option structure changed. Its previous title cannot be safely restored.");
      }
      if (titleFromOptions(selectedOptions) !== target.title) throw new Error("Invalid title history snapshot.");
    } else {
      selectedOptions = parseVariantTitle(change.newValue, currentOptions);
    }
    const title = titleFromOptions(selectedOptions);
    plans.set(variant.id, {
      input: { id: variant.id, optionValues: selectedOptions.map(option => ({ optionName: option.name, name: option.value })) },
      title,
      selectedOptions,
      before: encodeVariantTitle(variant.title, currentOptions),
      after: encodeVariantTitle(title, selectedOptions),
    });
  }

  // Include unselected siblings and every page: setting all selected variants
  // to the same combination must fail before any product/variant writes.
  const combinations = new Map();
  for (const variant of variants) {
    const options = plans.get(variant.id)?.selectedOptions ?? variant.selectedOptions;
    const key = JSON.stringify(options.map(option => option.value));
    const previous = combinations.get(key);
    if (previous && (plans.has(previous) || plans.has(variant.id))) {
      throw new Error(`Variant Title "${titleFromOptions(options)}" duplicates another variant of this product. Choose a unique option combination.`);
    }
    combinations.set(key, variant.id);
  }
  return plans;
}

export async function verifyVariantTitleChanges(admin, plans) {
  const ids = [...plans.keys()];
  for (let index = 0; index < ids.length; index += 250) {
    const batch = ids.slice(index, index + 250);
    const response = await admin.graphql(`#graphql
      query VerifyVariantTitles($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on ProductVariant { id title selectedOptions { name value } }
        }
      }`, { variables: { ids: batch } });
    const result = await response.json();
    if (result.errors?.length) throw new Error(result.errors.map(error => error.message).join("; "));
    const saved = new Map((result.data?.nodes || []).filter(Boolean).map(variant => [variant.id, variant]));
    for (const id of batch) {
      const variant = saved.get(id);
      const plan = plans.get(id);
      if (!variant || variant.title !== plan.title || !variant.selectedOptions || !sameOptions(variant.selectedOptions, plan.selectedOptions)) {
        throw new Error("Shopify did not confirm the expected saved Variant Title. Check the product before retrying.");
      }
    }
  }
}
