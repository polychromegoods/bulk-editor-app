import { describe, it, expect } from 'vitest';
import { filterCatalog, snapshotSelection, validateReviewedScope } from '../app/lib/bulk-edit-selection.js';
const r = (field, operator, value, value2) => ({ field, operator, value, value2 });
const variant = (id, title, price, sku, inventoryQuantity, tracked, weight) => ({ id, title, price, sku, inventoryQuantity, compareAtPrice: null, inventoryItem: { tracked, measurement: { weight: { value: weight } } } });
const product = (id, title, status, variants) => ({id, title, status, tags: ['Holiday', 'Blue'], variants: { edges: variants.map(node => ({node})) }});
const catalog = [product('a', 'Can’t Stop Hoodie', 'ACTIVE', [variant('a11','11 OZ','54.00','11',0,false,0), variant('a15','15 oz','58.00','15-L',3,true,2), variant('a15s','15 oz / Small','54','15-S',1,false,1)]), product('b', 'Lilium Hoodie', 'DRAFT', [variant('b1','Default Title','58','15',4,false,1)])];
const matches = (...rules) => [...filterCatalog(catalog, rules).matchIds];
describe('filter membership', () => {
  it('applies product and variant rules independently and includes non-first variants', () => {
    expect(matches(r('title','contains','cant stop'),r('variantTitle','contains','15OZ'),r('price','greater_than','54'))).toEqual(['a15']);
    expect(matches(r('status','equals','ACTIVE'),r('sku','starts_with','15'),r('inventoryQuantity','between','2','3'),r('weight','equals','2.0'),r('tracked','equals','true'))).toEqual(['a15']);
  });
  it('never borrows a matching SKU or numeric value from another variant', () => {
    expect(matches(r('variantTitle','equals','11 oz'), r('price','equals','58.00'))).toEqual([]);
    expect(matches(r('variantTitle','contains','15'), r('variantTitle','ends_with','Small'))).toEqual(['a15s']);
  });
  it('evaluates negative rules, emptiness and Default Title per sibling', () => {
    expect(matches(r('variantTitle','not_contains','15'))).toEqual(['a11','b1']);
    expect(matches(r('variantTitle','not_equals','15 OZ'))).toEqual(['a11','a15s','b1']);
    expect(matches(r('variantTitle','is_empty',''))).toEqual(['b1']);
    expect(matches(r('variantTitle','is_not_empty',''))).toEqual(['a11','a15','a15s']);
  });
  it('matches individual tags, and distinguishes missing numbers from zero', () => {
    expect(matches(r('tags','equals','blue'),r('inventoryQuantity','equals','0'),r('tracked','equals','false'))).toEqual(['a11']);
    expect(matches(r('tags','not_equals','BLUE'))).toEqual([]);
    expect(matches(r('compareAtPrice','not_equals','0'))).toEqual([]);
  });
  it('distinguishes untouched browse from an unfinished filter rather than silently showing all', () => {
    expect(matches(r('title','contains',''))).toHaveLength(4);
    expect(matches({...r('title','contains',''),required:true})).toEqual([]);
    expect(matches(r('title','contains','Hoodie'),r('sku','contains',''))).toEqual([]);
    expect(matches(r('price','between','40',''))).toEqual([]);
  });
  it('uses positive membership and freezes the chosen product/variant pairs', () => {
    const found = filterCatalog(catalog,[r('variantTitle','contains','15')]);
    const snap = snapshotSelection(found,new Set(['a','b','previous']),new Set(['b1','a11','a15s','previous-v']));
    expect(snap.selected.map(p=>p.id)).toEqual(['a']);
    expect(snap.scope.products).toEqual([{id:'a',variantIds:['a15s']}]);
    expect(snap.count).toBe(1);
    expect(snap.selected[0].variants.edges).toHaveLength(3); // unselected siblings retained for title collision checks
    expect([...snap.excluded]).toEqual(['a11','a15']);
    found.matchIds.clear();
    expect(snap.scope.products[0].variantIds).toEqual(['a15s']);
  });
  it('rejects a plan that targets the right variant under the wrong product or adds an unreviewed row', () => {
    const scope={version:1,products:[{id:'a',variantIds:['a15']},{id:'b',variantIds:['b1']}]};
    const price={productId:'a',variantId:'a15',field:'price'};
    expect(validateReviewedScope(scope,[price,{productId:'a',variantId:null,field:'title'}])).toBe(true);
    for (const changed of [{...price,variantId:'b1'},{...price,productId:'x'}, {...price,variantId:null},{...price,field:'title'}]) expect(validateReviewedScope(scope,[price,changed])).toBe(false);
    expect(validateReviewedScope(scope,[])).toBe(false);
    expect(validateReviewedScope(scope,[price, {...price, newValue:"99"}])).toBe(false);
  });
});
