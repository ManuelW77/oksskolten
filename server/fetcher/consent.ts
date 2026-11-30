// Cookie-consent wall detection. Deliberately conservative: a normal article
// that merely mentions cookies, or carries a CMP script/banner in its DOM, is
// never a wall. A wall is either a redirect to a consent host or a SHORT
// extracted text that contains several consent phrases.

/** Same cut-off as isBotBlockPage: longer texts are real content. */
export const CONSENT_MAX_LENGTH = 1500

/** Distinct consent phrases required for a short text to count as a wall. */
const MIN_PHRASES = 3
/** With a CMP vendor / "Pur-Abo" marker present, fewer generic phrases suffice. */
const MIN_PHRASES_WITH_STRONG = 2

const STRONG_MARKERS = [
  'didomi', 'usercentrics', 'sourcepoint', 'consentmanager', 'onetrust', 'cookiebot',
  'pur-abo', 'pur abo', 'mit werbung weiterlesen',
]

const CONSENT_PHRASES = [
  // accept / reject controls
  'alle akzeptieren', 'akzeptieren und weiter', 'alle ablehnen', 'accept all', 'reject all',
  'accept and continue', 'agree and continue', 'zustimmen und weiter', 'accept cookies', 'cookies akzeptieren',
  // settings
  'einstellungen verwalten', 'cookie-einstellungen', 'cookie settings', 'manage preferences', 'manage settings',
  'datenschutzeinstellungen', 'privacy settings', 'privacy preferences', 'einstellungen anpassen',
  // purposes
  'berechtigtes interesse', 'legitimate interest', 'speichern und/oder abrufen', 'store and/or access',
  'personalisierte werbung', 'personalized ads', 'personalised ads', 'werbepartner', 'marketingzwecke',
  // statements
  'wir verwenden cookies', 'we use cookies', 'diese website verwendet cookies', 'this website uses cookies',
  'ihre privatsphäre', 'your privacy', 'ohne werbung weiterlesen', 'zustimmung widerrufen',
  // Pur-Abo (pay or accept)
  'mit werbung weiterlesen', 'pur-abo', 'pur abo',
]

/** Hosts a consent redirect lands on: consent.*, cmp.*, myprivacy.* (any subdomain level). */
const CONSENT_HOST_LABELS = new Set(['consent', 'cmp', 'myprivacy'])

export function isConsentHostUrl(url: string | null | undefined): boolean {
  if (!url) return false
  try {
    const labels = new URL(url).hostname.toLowerCase().split('.')
    // The registrable part (last two labels) never counts: consent.com itself is not a CMP redirect target
    return labels.slice(0, -2).some(l => CONSENT_HOST_LABELS.has(l))
  } catch {
    return false
  }
}

/** Whether a short extracted text is essentially a cookie-consent / Pur-Abo wall. */
export function isConsentWall(text: string): boolean {
  const norm = text.toLowerCase().replace(/\s+/g, ' ').trim()
  if (!norm || norm.length >= CONSENT_MAX_LENGTH) return false
  const hits = CONSENT_PHRASES.reduce((n, p) => n + (norm.includes(p) ? 1 : 0), 0)
  if (hits >= MIN_PHRASES) return true
  return hits >= MIN_PHRASES_WITH_STRONG && STRONG_MARKERS.some(m => norm.includes(m))
}

/** Path segments of own-host consent gates (e.g. golem.de/sonstiges/zustimmung/auswahl.html). */
// Whole segments only: an article slug such as /zustimmung-zu-ceta is not a gate.
const CONSENT_PATH_RE = /(?:^|\/)(?:zustimmung|einwilligung|consent|cmp|cookie-?consent|privacy-?gate)(?:\/|\.html?$|$)/i

function pathOf(url: string): string | null {
  try {
    return new URL(url).pathname
  } catch {
    return null
  }
}

/**
 * Whether fetching `requestedUrl` ended on a consent gate: a consent host, or a
 * redirect (final URL differs) to a consent-looking path the article URL itself
 * does not have.
 */
export function isConsentRedirect(requestedUrl: string, finalUrl: string): boolean {
  if (isConsentHostUrl(finalUrl)) return true
  if (finalUrl === requestedUrl) return false
  const fp = pathOf(finalUrl)
  const rp = pathOf(requestedUrl)
  return !!fp && CONSENT_PATH_RE.test(fp) && !(rp && CONSENT_PATH_RE.test(rp))
}
