import { lookup } from 'node:dns/promises'
import type { LookupAddress } from 'node:dns'
import { BlockList, isIP } from 'node:net'

// Everything that is not globally routable unicast
const BLOCKED = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) BLOCKED.addSubnet(net, prefix, 'ipv6')

/** IPv4 address embedded in an IPv4-mapped/-compatible, NAT64 or 6to4 IPv6 address, or null. */
function embeddedIPv4(ip: string): string | null {
  let host: string
  try {
    host = new URL(`http://[${ip}]/`).hostname.slice(1, -1) // canonical hex form
  } catch {
    return null
  }
  const [head, tail] = host.split('::')
  const a = head ? head.split(':') : []
  const b = tail ? tail.split(':') : []
  const groups = host.includes('::')
    ? [...a, ...Array<string>(8 - a.length - b.length).fill('0'), ...b]
    : a
  const n = groups.map(g => parseInt(g, 16))
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  const zero = (count: number) => n.slice(0, count).every(x => x === 0)
  if (zero(5) && n[5] === 0xffff) return v4(n[6], n[7])
  if (zero(4) && n[4] === 0xffff && n[5] === 0) return v4(n[6], n[7])
  if (zero(6)) return v4(n[6], n[7])
  if (n[0] === 0x64 && n[1] === 0xff9b) return v4(n[6], n[7])
  if (n[0] === 0x2002) return v4(n[1], n[2])
  return null
}

function isPrivateIP(raw: string): boolean {
  const ip = raw.split('%')[0] // zone id
  const family = isIP(ip)
  if (family === 0) return true
  if (family === 4) return BLOCKED.check(ip, 'ipv4')
  if (BLOCKED.check(ip, 'ipv6')) return true
  const v4 = embeddedIPv4(ip)
  return v4 !== null && BLOCKED.check(v4, 'ipv4')
}

export interface AssertSafeUrlOptions {
  /**
   * Reject hosts that cannot be resolved here. Required when another service
   * (the browser) does the fetching, because it may resolve them differently.
   */
  requireResolvable?: boolean
}

export async function assertSafeUrl(url: string, opts?: AssertSafeUrlOptions): Promise<void> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL: disallowed protocol ${parsed.protocol}`)
  }
  const hostname = parsed.hostname.replace(/\.$/, '')
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error(`Blocked URL: private hostname ${hostname}`)
  }
  // If hostname is already an IP literal, check directly
  if (/^[\d.]+$/.test(hostname) || hostname.startsWith('[')) {
    const ip = hostname.replace(/^\[|\]$/g, '')
    if (isPrivateIP(ip)) throw new Error(`Blocked URL: private IP ${ip}`)
    return
  }
  // Resolve DNS and check every resulting IP: the client may use any of them
  let addresses: LookupAddress[]
  try {
    addresses = await lookup(hostname, { all: true })
  } catch {
    if (opts?.requireResolvable) throw new Error(`Blocked URL: ${hostname} cannot be resolved`)
    return // DNS resolution failed — let the subsequent fetch handle it
  }
  const bad = addresses.map(a => a.address).find(isPrivateIP)
  if (bad) throw new Error(`Blocked URL: ${hostname} resolves to private IP ${bad}`)
}

const MAX_REDIRECTS = 5
// Only actual redirect statuses per RFC 7231/7538.
// Excludes 300 (Multiple Choices) and 304 (Not Modified).
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export async function safeFetch(url: string, init?: RequestInit): Promise<Response> {
  await assertSafeUrl(url)
  let currentUrl = url
  for (let i = 0; i < MAX_REDIRECTS; i++) {
    const res = await fetch(currentUrl, { ...init, redirect: 'manual' })
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location')
      if (!location) throw new Error(`Redirect without Location header from ${currentUrl}`)
      currentUrl = new URL(location, currentUrl).href
      await assertSafeUrl(currentUrl)
      continue
    }
    // Response.url is empty for manually followed redirects: expose where we ended up
    try { Object.defineProperty(res, 'url', { value: currentUrl, configurable: true }) } catch { /* readonly mock */ }
    return res
  }
  throw new Error(`Too many redirects (max ${MAX_REDIRECTS})`)
}
