import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyFields, hasNestedQuantifier, stripHtmlToText, validateFields } from '../dist/extract.js'

test('applyFields returns first capture group, trims, omits misses', () => {
  const compiled = validateFields({ code: 'code is (\\d{6})', missing: 'zzz(\\d+)' })
  const out = applyFields(compiled, 'Your code is 853347 now')
  assert.deepEqual(out, { code: '853347' })
})

test('applyFields falls back to full match without a capture group', () => {
  const compiled = validateFields({ code: '\\b\\d{6}\\b' })
  assert.deepEqual(applyFields(compiled, 'pin 123456 ok'), { code: '123456' })
})

test('validateFields rejects bad names, too many fields, bad regex', () => {
  assert.throws(() => validateFields({ '1bad': 'x' }), /Invalid field name/)
  assert.throws(
    () => validateFields(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, 'x']))),
    /At most 8 fields/,
  )
  assert.throws(() => validateFields({ code: '([' }), /Invalid regex/)
  assert.throws(() => validateFields({}), /At least one field/)
})

test('nested quantifier guard rejects (a+)+ style patterns, allows normal ones', () => {
  assert.equal(hasNestedQuantifier('(a+)+$'), true)
  assert.equal(hasNestedQuantifier('(?:a|b*)*'), true)
  assert.equal(hasNestedQuantifier('code is (\\d{6})'), false)
  assert.equal(hasNestedQuantifier('\\b\\d{6}\\b'), false)
  assert.equal(hasNestedQuantifier('(https?://\\S+)'), false)
  assert.throws(() => validateFields({ x: '(a+)+' }), /nested quantifier/)
})

test('stripHtmlToText removes tags and decodes entities', () => {
  const text = stripHtmlToText('<p>Your code is <b>853347</b></p><p>Fish &amp; Chips</p>')
  assert.match(text, /Your code is 853347/)
  assert.match(text, /Fish & Chips/)
})
