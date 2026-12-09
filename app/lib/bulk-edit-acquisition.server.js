// Read-only hydration: product queries fetch the first variant page in bulk;
// only products with further pages need these additional Shopify requests.
export async function hydrateProductVariants(admin, products, { includeCosts = true, includeWeight = true } = {}) {
  for (const product of products) {
    let pageInfo = product.variants?.pageInfo;
    let pages = 0;
    while (pageInfo?.hasNextPage) {
      if (!pageInfo.endCursor || ++pages > 100) throw new Error("Variant pagination did not complete");
      const query = `#graphql
        query BulkEditorRemainingVariants($id: ID!, $after: String, $includeCosts: Boolean!) {
          product(id: $id) {
            variants(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              edges { node {
                id title price compareAtPrice sku barcode inventoryQuantity
                selectedOptions { name value }
                inventoryItem { id tracked unitCost @include(if: $includeCosts) { amount currencyCode }
                  ${includeWeight ? "measurement { weight { value unit } }" : ""}
                }
              } }
            }
          }
        }`;
      const response = await admin.graphql(query, { variables: { id: product.id, after: pageInfo.endCursor, includeCosts } });
      const data = await response.json();
      const connection = data.data?.product?.variants;
      if (data.errors?.length || !Array.isArray(connection?.edges) || typeof connection.pageInfo?.hasNextPage !== "boolean") throw new Error(data.errors?.[0]?.message || "Could not load the remaining variants");
      if (connection.pageInfo?.hasNextPage && connection.pageInfo.endCursor === pageInfo.endCursor) {
        throw new Error("Variant pagination did not advance");
      }
      const byId = new Map(product.variants.edges.map(edge => [edge.node.id, edge]));
      for (const edge of connection.edges || []) byId.set(edge.node.id, edge);
      product.variants.edges = [...byId.values()];
      product.variants.pageInfo = connection.pageInfo;
      pageInfo = connection.pageInfo;
    }
  }
  return products;
}
