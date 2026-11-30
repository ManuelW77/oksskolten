// Known cookie-consent banner containers (CMP-specific ids/classes only).
// Generic names such as "cookie-banner" are deliberately left out: they could
// match real content. Class names that CMPs toggle on <body> (e.g.
// "didomi-popup-open") are not listed either.
export const CONSENT_BANNER_SELECTORS: string[] = [
  // Didomi
  '#didomi-host', '#didomi-popup', '#didomi-notice', '.didomi-popup-container', '.didomi-consent-popup',
  // Usercentrics
  '#usercentrics-root', '#usercentrics-cmp-ui', '#uc-banner-modal', '#uc-central-modal-wrapper',
  // Sourcepoint
  'div[id^="sp_message_container"]', 'iframe[id^="sp_message_iframe"]',
  // Consentmanager
  '#cmpbox', '#cmpbox2', '.cmpboxBG', '#cmpwrapper',
  // OneTrust
  '#onetrust-consent-sdk', '#onetrust-banner-sdk', '#onetrust-pc-sdk', '.onetrust-pc-dark-filter',
  // Cookiebot
  '#CybotCookiebotDialog', '#CybotCookiebotDialogBodyUnderlay',
  // Quantcast / Google Funding Choices / TrustArc
  '#qc-cmp2-container', '.fc-consent-root', '#truste-consent-track', '.truste_overlay',
  // WordPress plugins and other widely used widgets
  '#cookie-notice', '#cookie-law-info-bar', '#cmplz-cookiebanner-container', '.cmplz-cookiebanner',
  '#BorlabsCookieBox', '#borlabs-cookie', '#cookiescript_injected', '.cc-window.cc-banner',
  // AMP
  'amp-consent', 'amp-user-notification',
]

const JOINED = CONSENT_BANNER_SELECTORS.join(',')

/** Whether the document carries a known consent-banner container. */
export function hasConsentBanner(doc: Document): boolean {
  try {
    return !!doc.querySelector(JOINED)
  } catch {
    return false
  }
}

/**
 * Remove known consent-banner containers. An element that wraps the page's
 * <article>/<main> (or is <html>/<body>) is never removed, so a CMP that
 * wraps the page cannot take genuine content with it. Returns the number removed.
 */
export function removeConsentBanners(doc: Document): number {
  let removed = 0
  let nodes: Element[]
  try {
    nodes = Array.from(doc.querySelectorAll(JOINED))
  } catch {
    return 0
  }
  for (const el of nodes) {
    if (!el.parentNode) continue
    const tag = el.tagName.toLowerCase()
    if (tag === 'html' || tag === 'body') continue
    if (el.querySelector('article, main')) continue
    el.remove()
    removed++
  }
  return removed
}

/** Convert AMP <amp-img> elements to plain <img> (srcset/alt/dimensions kept) and drop AMP chrome. */
export function adaptAmpElements(doc: Document): void {
  for (const amp of Array.from(doc.querySelectorAll('amp-img'))) {
    const src = amp.getAttribute('src') || amp.getAttribute('data-src')
    const srcset = amp.getAttribute('srcset')
    if (!src && !srcset) {
      amp.remove()
      continue
    }
    const img = doc.createElement('img')
    if (src) img.setAttribute('src', src)
    if (srcset) img.setAttribute('srcset', srcset)
    for (const attr of ['alt', 'width', 'height']) {
      const v = amp.getAttribute(attr)
      if (v) img.setAttribute(attr, v)
    }
    amp.replaceWith(img)
  }
  for (const el of Array.from(doc.querySelectorAll('amp-ad, amp-sticky-ad, amp-analytics, amp-sidebar, amp-auto-ads, amp-pixel'))) {
    el.remove()
  }
}
