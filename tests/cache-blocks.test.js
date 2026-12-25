import assert from 'node:assert/strict'
import test from 'node:test'
import {packRecords, unpackRecords, rememberAuthority} from '../host/cache-records.js'

test('interleaving tiny, large and oversized UTF-8 records preserves order and detects unauthorized mutation', () => {
  const records=new Map()
  const lengths = [3,16000,120000,1,56000,9,23000,6]
  for(const [i,length] of lengths.entries()){
    const row={id:'mem_'+i,revision:1,kind:'fact',tags:['标签'],status:'active',content:'中🔥'.repeat(length)+i}
    rememberAuthority(row,JSON.stringify(row))
    records.set(row.id,row)
  }
  const pack=rows=>packRecords(new Map([['global',{records:rows}]]),{slots:[]},{records:[]})
  let table=records
  for(let i=0;i<3;i++){
    const data=pack(table)
    table=unpackRecords(data).scopes.get('global').records
    assert.equal(table.size,records.size)
    if(i===1)continue
    for(const [id,row] of records)assert.deepEqual(table.get(id),row)
  }
  table.get('mem_3').tags.push('not committed')
  assert.throws(()=>pack(table),/authority revision/)
})
