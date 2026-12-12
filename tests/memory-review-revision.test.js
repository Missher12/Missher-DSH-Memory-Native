import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyUpdate } from '../host/remote-contract.js'

test('a stale review action cannot approve a newly edited candidate', () => {
  const before = { id: 'mem_review', status:'candidate', revision:4, scope:'global', content:'仅演练' }
  const backend = { store: { update(id,fn) { return {...before,...fn(before)} } }, index:{upsert(){}} }
  const args = { id:before.id, scope:'global', patch:{status:'active'} }
  assert.throws(()=>applyUpdate(backend,{...args,expectedRevision:3}),/已修改/)
  assert.equal(applyUpdate(backend,{...args,expectedRevision:4}).record.status,'active')
})
