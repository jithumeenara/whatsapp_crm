import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Bug: the chatbot "AI reply" step decrypted the account's Gemini key
// without a guard (only for the voice reply). A key that no longer
// decrypts — a restored backup, a rotated ENCRYPTION_KEY — threw into the
// step's catch, which hands the chat to a person: customers on a chatbot
// never got an AI reply. geminiCredentials() returns null instead.

const engine = readFileSync(join(__dirname, 'engine.ts'), 'utf8').replace(/\r\n/g, '\n')

describe('chatbot AI reply step: Gemini key', () => {
  it('is read through geminiCredentials, never a bare decrypt', () => {
    expect(engine).not.toMatch(/decrypt\(\s*geminiKeyEntry\.api_key\s*\)/)
    expect(engine).toMatch(/geminiCredentials\(aiConfig\)\.apiKey/)
  })
})
