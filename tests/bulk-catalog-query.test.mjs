import { describe, it, expect, vi } from 'vitest';
import { getBulkCatalogPage } from '../app/lib/bulk-catalog-query.server.js';
import { filterCatalog } from '../app/lib/bulk-edit-selection.js';
const page = (nodes, cursor = null) => ({edges: nodes.map(node => ({node})), pageInfo: {hasNextPage: !!cursor,endCursor: cursor}});
const product = () => ({id:'p', title:'Hoodie', variants:page([{id:'v',price:'58'}]),metafields:page([])});
const data = (products = [product()]) => ({data:{products:page(products)}});
const mock = fn => ({graphql:vi.fn(async (query, {variables}) => ({json:async () => fn(query,variables)}))});
const error = (message,code) => ({errors:[{message,extensions:{code}}]});
describe('complete catalog reads', () => {
  it('reduces requested cost at the same cursor without sacrificing filter fields',async()=>{
    const admin = mock((_,v) => v.first > 8 ? error('Query cost exceeds the limit','MAX_COST_EXCEEDED') : data());
    const result=await getBulkCatalogPage(admin,{first:32,after:'start'});
    expect(result.pageSize).toBe(8);
    expect(admin.graphql.mock.calls.map(c=>c[1].variables)).toEqual([32,16,8].map(first=>({first,after:'start',includeCosts:true})));
  });
  it('retries throttling without stripping inventory fields',async()=>{
    let count=0; const wait=vi.fn(async()=>{});
    const admin=mock(()=> count++ === 0 ? error('Throttled','THROTTLED') : data());
    expect((await getBulkCatalogPage(admin,{wait})).products).toHaveLength(1);
    expect(wait).toHaveBeenCalledTimes(1); expect(admin.graphql.mock.calls[0]).toEqual(admin.graphql.mock.calls[1]);
  });
  it('falls back only on a named denied optional field; other failures do not become empty or broad matches',async()=>{
    const admin=mock((_,v)=>v.includeCosts?error('Access denied for unitCost field','ACCESS_DENIED'):data());
    await getBulkCatalogPage(admin);
    expect(admin.graphql.mock.calls.map(c=>c[1].variables.includeCosts)).toEqual([true,false]);
    const other=mock(()=>error('Access denied for products field','ACCESS_DENIED'));
    await expect(getBulkCatalogPage(other)).rejects.toThrow('products'); expect(other.graphql).toHaveBeenCalledTimes(1);
  });
  it('completes later metafields before matching missing/negative rules and hydrates later sibling variants',async()=>{
    const p=product(); p.metafields=page([], 'cursor-m'); p.variants=page([{id:'v',price:'58'}], 'cursor-v');
    const admin=mock((query, v)=>{
      if(query.includes('CatalogPage')) return data([p]);
      expect(v.id).toBe('p');
      if(query.includes('RemainingMetafields')) return {data:{product:{metafields:page([{namespace:'custom',key:'note',value:'yes'}])}}};
      if(query.includes('RemainingVariants')) return {data:{product:{variants:page([{id:'v2',price:'54'}])}}};
      throw Error('Unexpected request');
    });
    const {products}=await getBulkCatalogPage(admin);
    expect(filterCatalog(products,[{field:'metafield::custom::note',operator:'is_empty'}]).rows).toEqual([]);
    expect([...filterCatalog(products,[{field:'price',operator:'equals',value:'54'}]).matchIds]).toEqual(['v2']);
  });
  it('rejects truncated or repeating catalog connections instead of misclassifying absent data',async()=>{
    const p=product(); delete p.variants.pageInfo;
    await expect(getBulkCatalogPage(mock(()=>data([p])))).rejects.toThrow('Incomplete Variant');
    const repeating=mock(()=>({data:{products:page([], 'again')}}));
    await expect(getBulkCatalogPage(repeating,{after:'again'})).rejects.toThrow('did not advance');
  });
});
