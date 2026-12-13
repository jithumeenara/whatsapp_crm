import { describe, expect, it } from 'vitest'
import { faithfulForTurn, rankOf, supportedReply } from './retrieval-metrics'
import { retrievedItems } from '../retrieved-items'

describe('a turn that did not generate a reply is not "fully backed"', () => {
  it('a handoff / safety / failed turn (no reply, no validation) is not measured', () => {
    expect(faithfulForTurn({ reply: null, validation: null }, true)).toBeNull()
    expect(faithfulForTurn({ reply: '', validation: null }, true)).toBeNull()
    expect(faithfulForTurn({ reply: 'text', validation: null }, true)).toBeNull()
  })

  it('no validation object means nothing was checked, even with the check on', () => {
    expect(supportedReply(null, true)).toBeNull()
  })

  it('a checked reply is measured', () => {
    expect(faithfulForTurn({ reply: 'ok', validation: { ok: true, issues: [] } }, true)).toBe(true)
    expect(faithfulForTurn({ reply: 'ok', validation: { ok: false, issues: [{ kind: 'money' }] } }, true)).toBe(false)
    expect(faithfulForTurn({ reply: 'ok', validation: { ok: true, issues: [] } }, false)).toBeNull()
  })
})

describe('rank is the order the model sees: Q&As first, then documents', () => {
  it('a document found first among documents is overall rank 2 behind one Q&A', () => {
    const items = retrievedItems({
      qaPairs: [{ question: 'Unrelated question', answer: 'a', id: 'q1' }],
      documentChunks: [{ title: 'Price list', text: 't', sourceId: 'd1' }],
    })
    expect(rankOf('Price list', items)).toBe(2)
  })
})

describe('title matching tolerates endings, not different words', () => {
  it('plural: "Fee" matches "Fees list"; "Price" never matches "Surprise"', () => {
    expect(rankOf('Fee', ['Fees list'])).toBe(1)
    expect(rankOf('Fees', ['Fee list'])).toBe(1)
    expect(rankOf('Address', ['Addresses'])).toBe(1)
    expect(rankOf('Price', ['Surprise'])).toBeNull()
    expect(rankOf('Price', ['Prize list'])).toBeNull()
  })

  it('Malayalam: a suffixed form matches its stem', () => {
    expect(rankOf('ഫീസ് വിവരങ്ങൾ', ['ഫീസ് വിവരങ്ങളും'])).toBe(1)
    expect(rankOf('പ്രവർത്തന സമയം', ['പ്രവർത്തന സമയത്തിൽ'])).toBe(1)
  })

  it('Malayalam: old and new chillu spellings, and joiners, are the same word', () => {
    expect(rankOf('പ്രവർത്തന സമയം', ['പ്രവര്‍‍ത്തന സമയം'])).toBe(1)
    expect(rankOf('ഫീസ്', ['ഫീസ്‌'])).toBe(1)
  })

  it('different Malayalam words do not match', () => {
    expect(rankOf('ഫീസ്', ['പ്രവർത്തന സമയം'])).toBeNull()
  })
})
