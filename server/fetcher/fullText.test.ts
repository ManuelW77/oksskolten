import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockFetchHtml, mockFlare } = vi.hoisted(() => ({
  mockFetchHtml: vi.fn(),
  mockFlare: vi.fn(),
}))

vi.mock('./http.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./http.js')>()),
  fetchHtml: (...args: unknown[]) => mockFetchHtml(...args),
}))
vi.mock('./flaresolverr.js', () => ({
  fetchViaFlareSolverr: (...args: unknown[]) => mockFlare(...args),
}))

import { fetchFullText, MAX_ARTICLE_PAGES } from './content.js'

const ART = 'https://news.example.com/world/big-story'

/** Distinct, Readability-friendly paragraphs: unique per `tag`. */
function paras(tag: string, n = 8): string {
  return Array.from({ length: n }, (_, i) =>
    `<p>Paragraph ${i} of ${tag}. This sentence carries distinct reporting detail number ${tag}-${i} about the events. `
    + `A second sentence adds context for ${tag}-${i} so the paragraph is long enough to count as real prose.</p>`).join('\n')
}

function page(opts: { title?: string; tag: string; head?: string; foot?: string; before?: string; paraCount?: number }): string {
  return `<!DOCTYPE html><html><head><title>${opts.title ?? 'Big Story'}</title>${opts.head ?? ''}</head>
<body>${opts.before ?? ''}<article><h1>${opts.title ?? 'Big Story'}</h1>${paras(opts.tag, opts.paraCount)}</article>
${opts.foot ?? ''}</body></html>`
}

const ok = (html: string, finalUrl?: string) => ({ html, contentType: 'text/html', usedFlareSolverr: false, finalUrl: finalUrl ?? '' })

/** Route fetchHtml by URL. */
function routes(map: Record<string, string | Error>): void {
  mockFetchHtml.mockImplementation(async (url: string) => {
    const r = map[url]
    if (r === undefined) throw new Error(`HTTP 404 for ${url}`)
    if (r instanceof Error) throw r
    return ok(r, url)
  })
}

const urlsFetched = (): string[] => mockFetchHtml.mock.calls.map(c => c[0] as string)

beforeEach(() => {
  mockFetchHtml.mockReset()
  mockFlare.mockReset().mockResolvedValue(null)
})

describe('fetchFullText: multi-page articles', () => {
  it('merges pages found via rel=next / pager links (links in <nav> and <footer> too) and drops the repeated title', async () => {
    routes({
      [ART]: page({ tag: 'p1', foot: `<footer><a href="${ART}?page=2">2</a></footer>` }),
      [`${ART}?page=2`]: page({ tag: 'p2', head: `<link rel="next" href="${ART}?page=3">` }),
      [`${ART}?page=3`]: page({ tag: 'p3' }),
    })
    const r = await fetchFullText(ART)
    expect(r.pages).toBe(3)
    expect(r.fullText).toContain('p1-0')
    expect(r.fullText).toContain('p2-0')
    expect(r.fullText).toContain('p3-7')
    expect(r.fullText.match(/# Big Story/g)?.length ?? 0).toBeLessThanOrEqual(1)
    expect(r.wall).toBeNull()
    // extra pages never use the browser
    expect(mockFetchHtml.mock.calls.slice(1).every(c => c[1].noBrowser === true)).toBe(true)
  })

  it('does not follow a blog rel=next that points to the next ARTICLE', async () => {
    routes({
      'https://blog.example.com/2026/first-post': page({ tag: 'a', head: '<link rel="next" href="https://blog.example.com/2026/second-post">' }),
      'https://blog.example.com/2026/second-post': page({ tag: 'b' }),
    })
    const r = await fetchFullText('https://blog.example.com/2026/first-post')
    expect(r.pages).toBe(1)
    expect(r.fullText).not.toContain('b-0')
    expect(mockFetchHtml).toHaveBeenCalledTimes(1)
  })

  it('stops when the site serves page 1 for every page number', async () => {
    const p1 = page({ tag: 'same', foot: `<a href="${ART}?page=2">2</a><a rel="next" href="${ART}?page=2">next</a>` })
    mockFetchHtml.mockImplementation(async (url: string) => ok(p1, url))
    const r = await fetchFullText(ART)
    expect(r.pages).toBe(1)
    expect(mockFetchHtml).toHaveBeenCalledTimes(2)
  })

  it('stops when an unknown page redirects back to page 1', async () => {
    mockFetchHtml.mockImplementation(async (url: string) =>
      url === ART
        ? ok(page({ tag: 'x', head: `<link rel="next" href="${ART}?page=2">` }), ART)
        : ok(page({ tag: 'other' }), ART))
    const r = await fetchFullText(ART)
    expect(r.pages).toBe(1)
    expect(r.fullText).not.toContain('other-0')
  })

  it('keeps already collected pages when a later page fails', async () => {
    routes({
      [ART]: page({ tag: 'p1', head: `<link rel="next" href="${ART}?page=2">` }),
      [`${ART}?page=2`]: page({ tag: 'p2', head: `<link rel="next" href="${ART}?page=3">` }),
      [`${ART}?page=3`]: new Error('HTTP 500'),
    })
    const r = await fetchFullText(ART)
    expect(r.pages).toBe(2)
    expect(r.fullText).toContain('p2-0')
  })

  it('keeps the article when page 2 is empty', async () => {
    routes({
      [ART]: page({ tag: 'p1', head: `<link rel="next" href="${ART}?page=2">` }),
      [`${ART}?page=2`]: '<html><body><article><p>x</p></article></body></html>',
    })
    const r = await fetchFullText(ART)
    expect(r.pages).toBe(1)
    expect(r.fullText).toContain('p1-0')
  })

  it(`caps at ${MAX_ARTICLE_PAGES} pages`, async () => {
    mockFetchHtml.mockImplementation(async (url: string) => {
      const n = Number(new URL(url).searchParams.get('page') ?? '1')
      return ok(page({ tag: `n${n}`, head: `<link rel="next" href="${ART}?page=${n + 1}">` }), url)
    })
    const r = await fetchFullText(ART)
    expect(r.pages).toBe(MAX_ARTICLE_PAGES)
    expect(mockFetchHtml).toHaveBeenCalledTimes(MAX_ARTICLE_PAGES)
  })

  it('does not append pages when page 1 came from a JSON-LD article body', async () => {
    const body = Array.from({ length: 12 }, (_, i) => `Full body sentence number ${i} of the complete article text.`).join(' ')
    const ld = `<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', articleBody: body })}</script>`
    routes({
      [ART]: `<html><head>${ld}<link rel="next" href="${ART}?page=2"></head><body><article><p>Teaser only.</p></article></body></html>`,
      [`${ART}?page=2`]: page({ tag: 'p2' }),
    })
    const r = await fetchFullText(ART)
    expect(r.fromJsonLd).toBe(true)
    expect(r.pages).toBe(1)
    expect(mockFetchHtml).toHaveBeenCalledTimes(1)
  })

  it('does not follow pages for anchor-link articles', async () => {
    const url = `${ART}#section`
    routes({ [url]: page({ tag: 'p1', head: `<link rel="next" href="${ART}?page=2">` }) })
    const r = await fetchFullText(url)
    expect(r.pages).toBe(1)
    expect(mockFetchHtml).toHaveBeenCalledTimes(1)
  })

  it('does not start extra pages when the time budget is already spent', async () => {
    routes({
      [ART]: page({ tag: 'p1', head: `<link rel="next" href="${ART}?page=2">` }),
      [`${ART}?page=2`]: page({ tag: 'p2' }),
    })
    const r = await fetchFullText(ART, { budgetMs: 1_000 })
    expect(r.pages).toBe(1)
    expect(mockFetchHtml).toHaveBeenCalledTimes(1)
  })
})

describe('fetchFullText: consent walls', () => {
  const wallHtml = '<html><head><title>Consent</title></head><body><article><p>Wir verwenden Cookies und ähnliche Technologien. '
    + 'Alle akzeptieren, alle ablehnen oder Einstellungen verwalten. Berechtigtes Interesse und Partner.</p></article></body></html>'

  it('retries once in the browser with waitForSelector and gives up when it is still a wall', async () => {
    routes({ [ART]: wallHtml })
    mockFlare.mockResolvedValue({ body: wallHtml, contentType: 'text/html', url: ART })
    const r = await fetchFullText(ART)
    expect(r.wall).toBe('consent')
    expect(mockFlare).toHaveBeenCalledTimes(1)
    expect(mockFlare.mock.calls[0][1].waitForSelector).toBeTruthy()
  })

  it('uses the browser result when it renders the real article', async () => {
    routes({ [ART]: wallHtml })
    mockFlare.mockResolvedValue({ body: page({ tag: 'real' }), contentType: 'text/html', url: ART })
    const r = await fetchFullText(ART)
    expect(r.wall).toBeNull()
    expect(r.fullText).toContain('real-0')
  })

  it('flags a redirect to a consent host as a wall even when the HTML is long', async () => {
    mockFetchHtml.mockResolvedValue(ok(page({ tag: 'consentpage' }), 'https://consent.news.example.com/?ref=x'))
    const r = await fetchFullText(ART)
    expect(r.wall).toBe('consent')
  })

  it('flags an own-host consent gate reached by redirect (golem-style) even when the gate text is long', async () => {
    mockFetchHtml.mockResolvedValue(ok(page({ tag: 'gate' }), 'https://news.example.com/sonstiges/zustimmung/auswahl.html?from=x'))
    const r = await fetchFullText(ART)
    expect(r.wall).toBe('consent')
  })

  it('does not flag a long article that merely mentions cookies and carries a CMP banner + script', async () => {
    const banner = '<div id="didomi-host"><div>Wir verwenden Cookies. Alle akzeptieren. Alle ablehnen. Einstellungen verwalten.</div></div>'
    const html = page({
      tag: 'cookies',
      head: '<script src="https://sdk.privacy-center.org/didomi.js"></script>',
      before: banner,
      paraCount: 9,
    }).replace('Paragraph 0 of cookies.', 'Paragraph 0 of cookies. Cookie settings, accept all and reject all are discussed here.')
    routes({ [ART]: html })
    const r = await fetchFullText(ART)
    expect(r.wall).toBeNull()
    expect(r.fullText).toContain('cookies-3')
    // the banner never ends up in the article text
    expect(r.fullText).not.toContain('Wir verwenden Cookies')
    expect(mockFlare).not.toHaveBeenCalled()
  })

  it('treats a page that was only a consent banner (removed, nothing left) as a wall', async () => {
    routes({ [ART]: '<html><body><div id="didomi-host">Alle akzeptieren</div><article><p>Hi there everyone.</p></article></body></html>' })
    const r = await fetchFullText(ART)
    expect(r.wall).toBe('consent')
  })
})

describe('fetchFullText: AMP / print alternates', () => {
  const shortHtml = (extra: string) =>
    `<html><head><title>T</title>${extra}</head><body><article><p>Teaser only, subscribe to read more of this story today.</p></article></body></html>`
  const AMP = 'https://news.example.com/amp/world/big-story'
  const PRINT = 'https://news.example.com/print/world/big-story'

  it('uses a clearly longer AMP page before trying the browser, and adapts amp-img', async () => {
    const ampHtml = page({ tag: 'amp', before: '' }).replace('</article>', '<amp-img src="/img/a.jpg" width="600" height="400" alt="Photo"></amp-img></article>')
    routes({
      [ART]: shortHtml(`<link rel="amphtml" href="${AMP}">`),
      [AMP]: ampHtml,
    })
    const r = await fetchFullText(ART)
    expect(r.fullText).toContain('amp-0')
    expect(r.fullText).toContain('https://news.example.com/img/a.jpg')
    expect(mockFlare).not.toHaveBeenCalled()
    expect(r.pages).toBe(1)
  })

  it('ignores alternates that are not clearly longer and then falls through to the browser', async () => {
    routes({
      [ART]: shortHtml(`<link rel="amphtml" href="${AMP}">`),
      [AMP]: shortHtml(''),
    })
    const r = await fetchFullText(ART)
    expect(r.pages).toBe(1)
    expect(urlsFetched()).toContain(AMP)
    expect(mockFlare).toHaveBeenCalledTimes(1)
  })

  it('does not accept an alternate that is itself a consent wall', async () => {
    const wallAmp = '<html><body><article><p>Wir verwenden Cookies. Alle akzeptieren. Alle ablehnen. Einstellungen verwalten. Berechtigtes Interesse. '
      + 'Dies ist eine sehr lange Wand, die absichtlich etwas länger ist als der Teaser selbst, damit nur die Wanderkennung sie stoppt.</p></article></body></html>'
    routes({ [ART]: shortHtml(`<link rel="amphtml" href="${AMP}">`), [AMP]: wallAmp })
    const r = await fetchFullText(ART)
    expect(r.fullText).not.toContain('Berechtigtes')
    expect(r.wall).toBeNull()
    expect(urlsFetched()).toContain(AMP)
  })

  it('tries at most 2 alternates (AMP, then print) and never foreign hosts', async () => {
    routes({
      [ART]: shortHtml(`<link rel="amphtml" href="${AMP}"><link rel="alternate" media="print" href="${PRINT}">`
        + '<link rel="alternate" media="print" href="https://evil.example.org/print">'),
      [AMP]: shortHtml(''),
      [PRINT]: page({ tag: 'print' }),
    })
    const r = await fetchFullText(ART)
    expect(r.fullText).toContain('print-0')
    expect(urlsFetched()).toEqual([ART, AMP, PRINT])

    mockFetchHtml.mockReset()
    routes({
      [ART]: shortHtml('<link rel="amphtml" href="https://evil.example.org/amp">'),
    })
    await fetchFullText(ART)
    expect(urlsFetched()).toEqual([ART])
  })

  it('never fetches alternates for an adequate article', async () => {
    routes({ [ART]: page({ tag: 'fine', head: `<link rel="amphtml" href="${AMP}">` }), [AMP]: page({ tag: 'amp' }) })
    const r = await fetchFullText(ART)
    expect(r.fullText).toContain('fine-0')
    expect(urlsFetched()).toEqual([ART])
  })

  it('does not append pages to an alternate', async () => {
    routes({
      [ART]: shortHtml(`<link rel="amphtml" href="${AMP}">`),
      [AMP]: page({ tag: 'amp', head: `<link rel="next" href="${AMP}?page=2">` }),
      [`${AMP}?page=2`]: page({ tag: 'amp2' }),
    })
    const r = await fetchFullText(ART)
    expect(r.pages).toBe(1)
    expect(r.fullText).not.toContain('amp2-0')
  })
})
