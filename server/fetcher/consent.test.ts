import { describe, it, expect } from 'vitest'
import { isConsentWall, isConsentHostUrl, isConsentRedirect } from './consent.js'

describe('isConsentWall', () => {
  it('detects a short Didomi-style German wall', () => {
    expect(isConsentWall('Wir verwenden Cookies. Alle akzeptieren Einstellungen verwalten Alle ablehnen')).toBe(true)
  })
  it('detects a Pur-Abo page with two phrases plus the marker', () => {
    expect(isConsentWall('Mit Werbung weiterlesen oder Pur-Abo. Zustimmung widerrufen jederzeit.')).toBe(true)
  })
  it('detects an English wall', () => {
    expect(isConsentWall('We use cookies. Accept all. Reject all. Privacy settings. Legitimate interest.')).toBe(true)
  })
  it('does not flag a long article that talks about cookies and consent', () => {
    const body = 'Cookie settings, accept all, reject all and legitimate interest are explained in this long article. '
      + 'The article goes on about the history of the web and its privacy regulation. '.repeat(30)
    expect(body.length).toBeGreaterThan(1500)
    expect(isConsentWall(body)).toBe(false)
  })
  it('does not flag a short normal text mentioning cookies once', () => {
    expect(isConsentWall('Our new recipe for chocolate cookies takes twenty minutes and uses three ingredients.')).toBe(false)
    expect(isConsentWall('Die Firma verwendet Cookies, um die Seite zu verbessern.')).toBe(false)
  })
  it('does not flag empty text or two generic phrases without a CMP marker', () => {
    expect(isConsentWall('')).toBe(false)
    expect(isConsentWall('Privacy settings and cookie settings are in the footer.')).toBe(false)
  })
})

describe('isConsentHostUrl', () => {
  it.each([
    'https://consent.spiegel.de/?ref=x',
    'https://cmp.example.com/consent',
    'https://myprivacy.dpgmediagroup.net/consent',
    'https://consent.news.example.co.uk/x',
  ])('flags %s', u => expect(isConsentHostUrl(u)).toBe(true))

  it.each([
    'https://www.spiegel.de/article',
    'https://consent.com/blog',
    'https://example.com/consent/page',
    'not a url',
    '',
  ])('does not flag %s', u => expect(isConsentHostUrl(u)).toBe(false))
})

describe('isConsentRedirect', () => {
  const art = 'https://www.golem.de/news/some-story-2611-215802.html'
  it('flags own-host consent gate paths reached by redirect, and consent hosts', () => {
    expect(isConsentRedirect(art, 'https://www.golem.de/sonstiges/zustimmung/auswahl.html?from=x')).toBe(true)
    expect(isConsentRedirect(art, 'https://consent.golem.de/x')).toBe(true)
  })
  it('does not flag normal articles, same-URL fetches or articles that are about consent', () => {
    expect(isConsentRedirect(art, art)).toBe(false)
    expect(isConsentRedirect(art, 'https://www.golem.de/news/other-2611-1.html')).toBe(false)
    const about = 'https://example.com/blog/consent-management-explained'
    expect(isConsentRedirect(about, about)).toBe(false)
    expect(isConsentRedirect(about, 'https://example.com/blog/consent-management-explained/')).toBe(false)
  })
})

it('does not mistake an article slug starting with a consent word for a gate', () => {
  expect(isConsentRedirect('https://feeds.example.com/r/1', 'https://example.com/politik/zustimmung-zu-ceta.html')).toBe(false)
  expect(isConsentRedirect('https://example.com/a', 'https://example.com/consent.html?back=a')).toBe(true)
})
