import { describe, it, expect } from 'vitest'
import { extractLinkHints, findNextPageUrl, isNextPageOf, pickAlternates, isAcceptableAlternateUrl, registrableDomain } from './links.js'

describe('extractLinkHints', () => {
  const base = 'https://news.example.com/story/abc'

  it('finds rel=next, amphtml and print links regardless of attribute order and quoting', () => {
    const html = `<head>
      <link href="/story/abc/2" rel="next">
      <link rel='amphtml' href='https://news.example.com/amp/story/abc'>
      <link rel="alternate" media="print" href="/print/abc">
    </head><body><a rel="next" href="/story/abc?page=2">Next</a></body>`
    const h = extractLinkHints(html, base)
    expect(h.relNext).toEqual(['https://news.example.com/story/abc/2', 'https://news.example.com/story/abc?page=2'])
    expect(h.amphtml).toBe('https://news.example.com/amp/story/abc')
    expect(h.print).toBe('https://news.example.com/print/abc')
  })

  it('collects only same-host anchors, skips javascript:/fragment links and caps the count', () => {
    const many = Array.from({ length: 600 }, (_, i) => `<a href="/p/${i}">x</a>`).join('')
    const h = extractLinkHints(`<a href="https://other.example/x">o</a><a href="javascript:void(0)">j</a><a href="#top">t</a>${many}`, base)
    expect(h.anchors.length).toBe(400)
    expect(h.anchors.every(a => a.startsWith('https://news.example.com/'))).toBe(true)
  })

  it('uses a ?print=1 anchor only when it is linked in the page and has the same path', () => {
    expect(extractLinkHints('<a href="/story/abc?print=1">Print</a>', base).print).toBe('https://news.example.com/story/abc?print=1')
    expect(extractLinkHints('<a href="/other?print=1">Print</a>', base).print).toBeNull()
    expect(extractLinkHints('<p>no links</p>', base).print).toBeNull()
  })

  it('decodes &amp; in hrefs', () => {
    const h = extractLinkHints('<a rel="next" href="/s?id=1&amp;page=2">n</a>', 'https://e.com/s?id=1')
    expect(h.relNext).toEqual(['https://e.com/s?id=1&page=2'])
  })
})

describe('isNextPageOf', () => {
  it.each([
    ['https://e.com/a/story', 'https://e.com/a/story?page=2'],
    ['https://e.com/a/story', 'https://e.com/a/story?seite=2'],
    ['https://e.com/a/story', 'https://e.com/a/story/2'],
    ['https://e.com/a/story/', 'https://e.com/a/story/2/'],
    ['https://e.com/a/story', 'https://e.com/a/story/seite-2'],
    ['https://e.com/a/story', 'https://e.com/a/story/page/2'],
    ['https://e.com/a/story.html', 'https://e.com/a/story-2.html'],
    ['https://e.com/a/story?id=5', 'https://e.com/a/story?id=5&page=2'],
    ['https://e.com/a/story?page=2', 'https://e.com/a/story?page=3'],
    ['https://e.com/a/story/seite-2', 'https://e.com/a/story/seite-3'],
  ])('accepts %s -> %s', (cur, next) => {
    expect(isNextPageOf(cur, next)).toBe(true)
  })

  it.each([
    // next ARTICLE on a blog
    ['https://e.com/blog/first-post', 'https://e.com/blog/second-post'],
    ['https://e.com/news/12345', 'https://e.com/news/12346'],
    ['https://e.com/news/12', 'https://e.com/news/13'],
    ['https://e.com/2024/05', 'https://e.com/2024/06'],
    // different host, query, or skipped / same page
    ['https://e.com/a/story', 'https://other.com/a/story?page=2'],
    ['https://e.com/a/story?id=5', 'https://e.com/a/story?id=6&page=2'],
    ['https://e.com/a/story', 'https://e.com/a/story?page=3'],
    ['https://e.com/a/story', 'https://e.com/a/story'],
    // numeric ids are not page markers
    ['https://e.com/a/story', 'https://e.com/a/story/123456'],
    ['https://e.com/a/story', 'https://e.com/a/story?p=2'],
  ])('rejects %s -> %s', (cur, next) => {
    expect(isNextPageOf(cur, next)).toBe(false)
  })
})

describe('findNextPageUrl', () => {
  const cur = 'https://e.com/blog/post-a'
  it('ignores a blog rel=next that points to another article, and falls back to an unambiguous pager link', () => {
    const hints = extractLinkHints(
      '<link rel="next" href="/blog/post-b"><a href="/blog/post-a/2">2</a>', cur)
    expect(findNextPageUrl(cur, hints, new Set())).toBe('https://e.com/blog/post-a/2')
  })
  it('returns null when only the next article is linked', () => {
    const hints = extractLinkHints('<link rel="next" href="/blog/post-b"><a href="/blog/post-c">c</a>', cur)
    expect(findNextPageUrl(cur, hints, new Set())).toBeNull()
  })
  it('skips already seen URLs (duplicate protection)', () => {
    const hints = extractLinkHints('<a rel="next" href="/blog/post-a/2">2</a>', cur)
    expect(findNextPageUrl(cur, hints, new Set(['https://e.com/blog/post-a/2']))).toBeNull()
  })
})

describe('alternates', () => {
  it('registrableDomain handles co.uk-style TLDs', () => {
    expect(registrableDomain('www.news.example.com')).toBe('example.com')
    expect(registrableDomain('www.bbc.co.uk')).toBe('bbc.co.uk')
  })
  it('accepts same registrable domain and the AMP cache, rejects foreign hosts and the article itself', () => {
    const a = 'https://www.example.com/a'
    expect(isAcceptableAlternateUrl(a, 'https://amp.example.com/a')).toBe(true)
    expect(isAcceptableAlternateUrl(a, 'https://example-com.cdn.ampproject.org/c/s/example.com/a')).toBe(true)
    expect(isAcceptableAlternateUrl(a, 'https://evil.com/a')).toBe(false)
    expect(isAcceptableAlternateUrl(a, 'ftp://www.example.com/a')).toBe(false)
    expect(isAcceptableAlternateUrl(a, a)).toBe(false)
  })
  it('picks at most max alternates, AMP first, skipping tried', () => {
    const a = 'https://www.example.com/a'
    const hints = { relNext: [], amphtml: 'https://www.example.com/amp/a', print: 'https://www.example.com/print/a', anchors: [] }
    expect(pickAlternates(a, hints, new Set(), 2)).toEqual(['https://www.example.com/amp/a', 'https://www.example.com/print/a'])
    expect(pickAlternates(a, hints, new Set(), 1)).toEqual(['https://www.example.com/amp/a'])
    expect(pickAlternates(a, hints, new Set(['https://www.example.com/amp/a']), 2)).toEqual(['https://www.example.com/print/a'])
  })
})

describe('extractLinkHints on hostile input', () => {
  it.each(['<a ', '<link ', '<a href='])('stays fast for a flood of %j', (chunk) => {
    const start = performance.now()
    extractLinkHints(chunk.repeat(200_000), 'https://example.com/a')
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

it('requires the same origin for the next page', () => {
  expect(isNextPageOf('https://e.com/a', 'https://e.com:8080/a?page=2')).toBe(false)
  expect(isNextPageOf('https://e.com/a', 'https://e.com/a?page=2')).toBe(true)
})
