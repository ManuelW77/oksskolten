import { describe, it, expect } from 'vitest'
import {
  normalizeText, matchesNormalized, compileMuteRules, findMatchingRule, countSignificantChars,
  muteRuleKey, isMuteExempt, titleWords, titleMatchesRule,
} from '../../shared/muteRules'

const m = (title: string, pattern: string, whole = true) =>
  matchesNormalized(normalizeText(title), normalizeText(pattern), whole)

describe('normalizeText', () => {
  it('normalises NFC, case and whitespace', () => {
    expect(normalizeText('  Über   Größe ')).toBe('über größe')
    // decomposed u + combining diaeresis equals precomposed after NFC
    expect(normalizeText('Über')).toBe(normalizeText('Über'))
  })
})

describe('matching', () => {
  it('whole word: KI does not match Kino but matches KI-Modell', () => {
    expect(m('Wir gehen ins Kino', 'KI')).toBe(false)
    expect(m('Neues KI-Modell vorgestellt', 'KI')).toBe(true)
    expect(m('KI', 'ki')).toBe(true)
    expect(m('Die KI, sagt er', 'KI')).toBe(true)
  })
  it('substring mode matches inside words', () => {
    expect(m('Wir gehen ins Kino', 'ki', false)).toBe(true)
  })
  it('finds a later occurrence when the first is inside a word', () => {
    expect(m('Kino und KI', 'KI')).toBe(true)
  })
  it('handles umlauts as letters', () => {
    expect(m('Ärger im Büro', 'Büro')).toBe(true)
    expect(m('Bürokratie', 'Büro')).toBe(false)
    expect(m('Ärger', 'rger')).toBe(false)
  })
  it('multi-word patterns are phrases', () => {
    expect(m('Elon Musk kauft Twitter', 'elon  musk')).toBe(true)
    expect(m('Musk Elon', 'elon musk')).toBe(false)
  })
  it('treats the pattern literally (no regex)', () => {
    expect(m('wie geht .* das', '.*')).toBe(true)
    expect(m('abc', '.*')).toBe(false)
    expect(m('a+b', 'a+b')).toBe(true)
    expect(m('(test)', '(test)')).toBe(true)
  })
  it('does not demand a boundary on a punctuation edge', () => {
    expect(m('Learning C++ today', 'C++')).toBe(true)
    expect(m('Learning C++17 today', 'C++')).toBe(true)
  })
  it('empty pattern never matches', () => {
    expect(matchesNormalized('abc', '', true)).toBe(false)
  })
})

describe('rules', () => {
  it('respects feed scope', () => {
    const rules = compileMuteRules([{ pattern: 'Fußball', whole_word: 1, feed_id: 5 }])
    expect(findMatchingRule('Fußball heute', 5, rules)).toBeTruthy()
    expect(findMatchingRule('Fußball heute', 6, rules)).toBeUndefined()
    expect(titleMatchesRule('Fußball heute', 1, { pattern: 'fußball', whole_word: true, feed_id: null })).toBe(true)
  })
  it('counts significant characters', () => {
    expect(countSignificantChars('a-')).toBe(1)
    expect(countSignificantChars('KI')).toBe(2)
    expect(countSignificantChars('!!')).toBe(0)
  })
  it('builds a normalised duplicate key', () => {
    expect(muteRuleKey({ pattern: ' KI ', whole_word: 1, feed_id: null }))
      .toBe(muteRuleKey({ pattern: 'ki', whole_word: true, feed_id: undefined }))
    expect(muteRuleKey({ pattern: 'ki', whole_word: 1, feed_id: 1 }))
      .not.toBe(muteRuleKey({ pattern: 'ki', whole_word: 1, feed_id: null }))
  })
  it('exempts bookmarked, liked and clip articles', () => {
    expect(isMuteExempt({ bookmarked_at: 'x' }, false)).toBe(true)
    expect(isMuteExempt({ liked_at: 'x' }, false)).toBe(true)
    expect(isMuteExempt({}, true)).toBe(true)
    expect(isMuteExempt({ bookmarked_at: null, liked_at: null }, false)).toBe(false)
  })
})

describe('titleWords', () => {
  it('strips punctuation, keeps inner hyphens and dedupes', () => {
    expect(titleWords('KI-Modell: „Neu", neu & schnell?')).toEqual(['KI-Modell', 'Neu', 'schnell'])
  })
})
