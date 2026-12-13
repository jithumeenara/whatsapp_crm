import { describe, expect, it } from 'vitest'
import { cleanBatchPatch, sharedEditableFields, withoutSensitive } from './batch-edit'

const f = (field_key: string, label: string, field_type = 'text') => ({ field_key, label, field_type })

const FIELDS = [
  f('programme', 'Programme', 'select'),
  f('status', 'Status', 'select'),
  f('name', 'Name'),
  f('phone', 'Phone', 'phone'),
  f('aadhaar_no', 'ID number'),
  f('bank_account', 'Account'),
  f('heading', 'Details', 'section_header'),
  f('note_html', 'Note', 'html_block'),
  f('secret', 'Secret', 'password'),
  f('proof', 'Proof', 'file'),
]

describe('which fields one group can be edited on together', () => {
  it('are the ones asked once: not the per-person questions', () => {
    const keys = sharedEditableFields(FIELDS, ['name', 'phone']).map((x) => x.field_key)
    expect(keys).toContain('programme')
    expect(keys).toContain('status')
    expect(keys).not.toContain('name')
    expect(keys).not.toContain('phone')
  })

  it('never include ID numbers, bank details, passwords, uploads or layout-only fields', () => {
    const keys = sharedEditableFields(FIELDS, []).map((x) => x.field_key)
    for (const bad of ['aadhaar_no', 'bank_account', 'heading', 'note_html', 'secret', 'proof']) expect(keys).not.toContain(bad)
  })

  it('read the column name too, not only the key', () => {
    const keys = sharedEditableFields([f('x1', 'Aadhaar number'), f('x2', 'Bank')], []).map((x) => x.field_key)
    expect(keys).toEqual([])
  })

  it('an empty table gives an empty list', () => {
    expect(sharedEditableFields([], [])).toEqual([])
  })
})

describe('the change sent for a whole group', () => {
  const editable = sharedEditableFields(FIELDS, ['name', 'phone'])

  it('keeps allowed fields, one by one', () => {
    expect(cleanBatchPatch({ status: 'confirmed', programme: 'A' }, editable)).toEqual({ ok: true, patch: { status: 'confirmed', programme: 'A' } })
  })

  it('refuses a field that is not editable, by name, instead of dropping it silently', () => {
    const r = cleanBatchPatch({ status: 'x', name: 'Anu' }, editable)
    expect(r.ok).toBe(false)
  })

  it('refuses a sensitive field', () => {
    expect(cleanBatchPatch({ aadhaar_no: '1234' }, editable).ok).toBe(false)
  })

  it('refuses an empty change, a non-object, an array and prototype keys', () => {
    expect(cleanBatchPatch({}, editable).ok).toBe(false)
    expect(cleanBatchPatch(null, editable).ok).toBe(false)
    expect(cleanBatchPatch([1], editable).ok).toBe(false)
    expect(cleanBatchPatch(JSON.parse('{"__proto__":{"a":1}}'), editable).ok).toBe(false)
  })

  it('refuses values that are not plain: objects, and very long text', () => {
    expect(cleanBatchPatch({ status: { a: 1 } }, editable).ok).toBe(false)
    expect(cleanBatchPatch({ status: 'x'.repeat(5000) }, editable).ok).toBe(false)
  })

  it('accepts numbers, booleans and lists of text; a cleared value is an empty string', () => {
    expect(cleanBatchPatch({ status: 5 }, editable)).toEqual({ ok: true, patch: { status: 5 } })
    expect(cleanBatchPatch({ status: true }, editable)).toEqual({ ok: true, patch: { status: true } })
    expect(cleanBatchPatch({ status: ['a', 'b'] }, editable)).toEqual({ ok: true, patch: { status: ['a', 'b'] } })
    expect(cleanBatchPatch({ status: null }, editable)).toEqual({ ok: true, patch: { status: '' } })
  })
})

describe('what a group answer may show', () => {
  it('leaves out ID numbers and bank details, keeps the rest', () => {
    const out = withoutSensitive({ name: 'Anu', aadhaar_no: '1111 2222 3333', bank_account: '99', programme: 'A' }, FIELDS)
    expect(out).toEqual({ name: 'Anu', programme: 'A' })
  })
})

describe('values are checked against the field type', () => {
  const opt = (value: string) => ({ label: value, value })
  const typedFields = [
    { field_key: 'seats', label: 'Seats', field_type: 'number', options: null },
    { field_key: 'paid', label: 'Paid', field_type: 'boolean', options: null },
    { field_key: 'mode', label: 'Mode', field_type: 'select', options: { select_items: [opt('online'), opt('offline')] } },
    { field_key: 'legacy', label: 'Legacy', field_type: 'radio', options: [opt('a'), opt('b')] },
    { field_key: 'live', label: 'Live', field_type: 'select', options: { source_table_id: 'x', source_field_key: 'y' } },
    { field_key: 'start', label: 'Start', field_type: 'date', options: null },
    { field_key: 'contact', label: 'Contact email', field_type: 'email', options: null },
    { field_key: 'owner', label: 'Owner', field_type: 'relation', options: null },
    { field_key: 'tags', label: 'Tags', field_type: 'multiselect', options: { select_items: [opt('a')] } },
  ]

  it('offers only types it can check', () => {
    const keys = sharedEditableFields(typedFields, []).map((f) => f.field_key)
    expect(keys).toEqual(['seats', 'paid', 'mode', 'legacy', 'live'])
  })

  const editable = sharedEditableFields(typedFields, [])
  const clean = (v: Record<string, unknown>) => cleanBatchPatch(v, editable)

  it('number: text digits become a number, junk is refused, empty clears', () => {
    expect(clean({ seats: '5' })).toEqual({ ok: true, patch: { seats: 5 } })
    expect(clean({ seats: 7 })).toEqual({ ok: true, patch: { seats: 7 } })
    expect(clean({ seats: 'abc' }).ok).toBe(false)
    expect(clean({ seats: '5 people' }).ok).toBe(false)
    expect(clean({ seats: '' })).toEqual({ ok: true, patch: { seats: '' } })
  })

  it('boolean: a real true/false, never a stray string', () => {
    expect(clean({ paid: true })).toEqual({ ok: true, patch: { paid: true } })
    expect(clean({ paid: 'false' })).toEqual({ ok: true, patch: { paid: false } })
    expect(clean({ paid: 'maybe' }).ok).toBe(false)
    expect(clean({ paid: 1 }).ok).toBe(false)
  })

  it('select and radio: must be one of the field’s options (either storage format)', () => {
    expect(clean({ mode: 'online' })).toEqual({ ok: true, patch: { mode: 'online' } })
    expect(clean({ mode: 'hybrid' }).ok).toBe(false)
    expect(clean({ legacy: 'b' }).ok).toBe(true)
    expect(clean({ legacy: 'c' }).ok).toBe(false)
    expect(clean({ mode: '' })).toEqual({ ok: true, patch: { mode: '' } })
    expect(clean({ mode: ['online'] }).ok).toBe(false)
  })

  it('a choice from another table’s live list cannot be checked here, so only clearing it is allowed', () => {
    expect(clean({ live: 'anything' }).ok).toBe(false)
    expect(clean({ live: '' }).ok).toBe(true)
  })

  it('refuses date, email, relation and multiselect fields by name', () => {
    for (const k of ['start', 'contact', 'owner', 'tags']) expect(cleanBatchPatch({ [k]: 'x' }, editable).ok).toBe(false)
  })
})
