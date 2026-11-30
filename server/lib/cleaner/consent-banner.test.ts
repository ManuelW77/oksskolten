import { describe, it, expect } from 'vitest'
import { JSDOM } from 'jsdom'
import { removeConsentBanners, hasConsentBanner, adaptAmpElements } from './consent-banner.js'
import { preClean } from './index.js'

const dom = (body: string) => new JSDOM(`<html><body>${body}</body></html>`).window.document

describe('removeConsentBanners', () => {
  it.each([
    '<div id="didomi-host"><p>x</p></div>',
    '<div id="usercentrics-root"></div>',
    '<div id="sp_message_container_12345"><p>x</p></div>',
    '<div id="cmpbox"><p>x</p></div>',
    '<div id="onetrust-consent-sdk"><p>x</p></div>',
    '<div id="CybotCookiebotDialog"><p>x</p></div>',
  ])('removes %s and keeps the article', banner => {
    const doc = dom(`${banner}<article><p>Real content stays.</p></article>`)
    expect(hasConsentBanner(doc)).toBe(true)
    expect(removeConsentBanners(doc)).toBe(1)
    expect(doc.body.textContent).toContain('Real content stays.')
    expect(doc.body.textContent).not.toContain('x')
  })

  it('does not remove genuine content that merely talks about cookies or uses similar names', () => {
    const doc = dom('<article><h2 class="cookie-policy">Cookie policy</h2><p id="consent-text">About consent.</p><div class="onetrust-article">Hi</div></article>')
    expect(hasConsentBanner(doc)).toBe(false)
    expect(removeConsentBanners(doc)).toBe(0)
    expect(doc.body.textContent).toContain('Cookie policy')
  })

  it('never removes a banner container that wraps the article', () => {
    const doc = dom('<div id="onetrust-consent-sdk"><article><p>Wrapped content.</p></article></div>')
    expect(removeConsentBanners(doc)).toBe(0)
    expect(doc.body.textContent).toContain('Wrapped content.')
  })

  it('preClean applies it without a cleaner config', () => {
    const doc = dom('<div id="didomi-host">Alle akzeptieren</div><article><p>Body.</p></article>')
    preClean(doc)
    expect(doc.body.textContent).not.toContain('Alle akzeptieren')
  })
})

describe('adaptAmpElements', () => {
  it('converts amp-img to img with srcset/alt and drops AMP chrome', () => {
    const doc = dom('<amp-img src="/a.jpg" srcset="/a.jpg 1x, /b.jpg 2x" width="10" alt="Pic" layout="responsive"></amp-img><amp-ad type="x"></amp-ad><amp-img></amp-img>')
    adaptAmpElements(doc)
    const img = doc.querySelector('img')!
    expect(img.getAttribute('src')).toBe('/a.jpg')
    expect(img.getAttribute('srcset')).toContain('2x')
    expect(img.getAttribute('alt')).toBe('Pic')
    expect(doc.querySelectorAll('img').length).toBe(1)
    expect(doc.querySelector('amp-ad, amp-img')).toBeNull()
  })
})
