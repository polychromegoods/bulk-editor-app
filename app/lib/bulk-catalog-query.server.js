import { hydrateProductVariants } from './bulk-edit-acquisition.server.js';

const productQuery = weight => `#graphql
  query BulkEditorCatalogPage($first: Int!, $after: String, $includeCosts: Boolean!) {
    products(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id title handle status productType vendor tags templateSuffix
        featuredMedia { preview { image { url altText } } }
        metafields(first: 50) { pageInfo { hasNextPage endCursor } edges { node { namespace key value type } } }
        variants(first: 100) { pageInfo { hasNextPage endCursor } edges { node {
          id title price compareAtPrice sku barcode inventoryQuantity selectedOptions { name value }
          inventoryItem { id tracked unitCost @include(if: $includeCosts) { amount currencyCode }
            ${weight ? 'measurement { weight { value unit } }' : ''} }
        } } }
      } }
    }
  }`;
const moreMetafields = `#graphql
  query BulkEditorRemainingMetafields($id: ID!, $after: String!) {
    product(id: $id) { metafields(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor } edges { node { namespace key value type } }
    } }
  }`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Shopify SDK versions can either return GraphQL errors or throw a GraphqlQueryError.
async function readGraphQL(admin, query, variables, wait) {
  for (let attempt = 0; ; attempt++) {
    let body;
    try {
      const response = await admin.graphql(query, { variables });
      body = await response.json();
    } catch (error) {
      const errors = error?.body?.errors?.graphQLErrors ?? error?.errors?.graphQLErrors ?? error?.body?.errors;
      if (!Array.isArray(errors) || !errors.length) throw error;
      body = { errors, extensions: error?.body?.extensions ?? error?.extensions };
    }
    if (!body?.errors?.length) return body;
    const errors = body.errors;
    const throttled = errors.every(e => e.extensions?.code === 'THROTTLED' || /^throttled\b/i.test(e.message));
    if (throttled && attempt < 4) {
      const cost = body.extensions?.cost;
      const missing = Number(cost?.requestedQueryCost) - Number(cost?.throttleStatus?.currentlyAvailable);
      const rate = Number(cost?.throttleStatus?.restoreRate);
      const delay = Number.isFinite(missing) && rate > 0 ? Math.ceil(1000 * Math.max(1, missing) / rate) : (attempt + 1) * 1000;
      await wait(Math.max(350, Math.min(12000, delay + 200))); continue;
    }
    const err = new Error(errors.map(e => e.message || 'Shopify catalog query failed').join('; '));
    err.catalogErrors = errors;
    throw err;
  }
}
function checkedConnection(connection, previousCursor, label) {
  if (!Array.isArray(connection?.edges) || typeof connection.pageInfo?.hasNextPage !== 'boolean') throw new Error(`Incomplete ${label} page from Shopify`);
  if (connection.pageInfo.hasNextPage && (!connection.pageInfo.endCursor || connection.pageInfo.endCursor === previousCursor)) throw new Error(`${label} pagination did not advance`);
  return connection;
}

export async function getBulkCatalogPage(admin, { first = 50, after = null, wait = sleep } = {}) {
  let size = Math.max(1, Math.min(250, first)), includeCosts = true, weight = true, connection;
  for (;;) {
    try {
      const body = await readGraphQL(admin, productQuery(weight), { first: size, after, includeCosts }, wait);
      connection = checkedConnection(body.data?.products, after, 'Product'); break;
    } catch (err) {
      const errors = err.catalogErrors || [];
      if (size > 1 && errors.some(e => e.extensions?.code === 'MAX_COST_EXCEEDED' || /query cost.*exceeds?/i.test(e.message))) {
        size = Math.max(1, Math.floor(size / 2)); continue;
      }
      const denied = errors.length > 0 && errors.every(e => e.extensions?.code === 'ACCESS_DENIED' || /access denied|permission|requires.*scope/i.test(e.message));
      const namesField = (e, name) => (e.path || []).includes(name) || new RegExp(`\\b${name}\\b`, 'i').test(e.message);
      if (denied && includeCosts && errors.some(e => namesField(e, 'unitCost'))) { includeCosts = false; continue; }
      if (denied && weight && errors.some(e => namesField(e, 'measurement') || namesField(e, 'weight'))) { weight = false; continue; }
      throw err;
    }
  }
  // Keep this adapter read-only: the SDK may throw before returning the
  // same GraphQL error shape that its raw Response would have contained.
  const products = connection.edges.map(({node}) => node);
  const safeAdmin = { graphql: async (query, {variables}) => ({ json: async () => readGraphQL(admin, query, variables, wait) }) };
  for (const product of products) {
    if (!product?.id) throw new Error('Shopify returned a missing product');
    checkedConnection(product.variants, null, 'Variant');
    let meta = checkedConnection(product.metafields, null, 'Metafield');
    const seen = new Set();
    while (meta.pageInfo.hasNextPage) {
      const cursor = meta.pageInfo.endCursor;
      if (seen.has(cursor)) throw new Error('Metafield pagination did not advance');
      seen.add(cursor);
      const body = await readGraphQL(admin, moreMetafields, {id: product.id, after: cursor}, wait);
      meta = checkedConnection(body.data?.product?.metafields, cursor, 'Metafield');
      product.metafields.edges.push(...meta.edges);
      product.metafields.pageInfo = meta.pageInfo;
    }
  }
  await hydrateProductVariants(safeAdmin, products, {includeCosts, includeWeight: weight});
  return { products, ...connection.pageInfo, pageSize: size };
}
