import { describe, it, expect, beforeEach } from 'vitest'
import { setupTestDb } from '../__tests__/helpers/testDb.js'
import { buildApp } from '../__tests__/helpers/buildApp.js'
import { createFeed, insertArticle } from '../db.js'
import type { FastifyInstance } from 'fastify'

let app: FastifyInstance
const json = { 'content-type': 'application/json' }
let feedId: number

beforeEach(async () => {
  setupTestDb()
  app = await buildApp()
  feedId = createFeed({ name: 'F', url: 'https://example.com/f' }).id
})

const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, headers: json, payload: payload as object })

describe('mute rule routes', () => {
  it('creates, lists with muted_count, patches and deletes', async () => {
    insertArticle({ feed_id: feedId, title: 'Fußball heute', url: 'https://example.com/1', published_at: null })
    const res = await post('/api/mute-rules', { pattern: '  Fußball ' })
    expect(res.statusCode).toBe(201)
    const rule = res.json()
    expect(rule).toMatchObject({ pattern: 'Fußball', whole_word: 1, feed_id: null })

    const list = (await app.inject({ method: 'GET', url: '/api/mute-rules' })).json()
    expect(list.rules[0].muted_count).toBe(1)

    const patched = await app.inject({ method: 'PATCH', url: `/api/mute-rules/${rule.id}`, headers: json, payload: { pattern: 'Tennis' } })
    expect(patched.statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/mute-rules' })).json().rules[0].muted_count).toBe(0)

    expect((await app.inject({ method: 'DELETE', url: `/api/mute-rules/${rule.id}` })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: `/api/mute-rules/${rule.id}` })).statusCode).toBe(404)
  })

  it('validates input', async () => {
    expect((await post('/api/mute-rules', { pattern: '' })).statusCode).toBe(400)
    expect((await post('/api/mute-rules', { pattern: 'a' })).statusCode).toBe(400)
    expect((await post('/api/mute-rules', { pattern: '!!' })).statusCode).toBe(400)
    expect((await post('/api/mute-rules', { pattern: 'x'.repeat(201) })).statusCode).toBe(400)
    expect((await post('/api/mute-rules', { pattern: 'abc', feed_id: 9999 })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/api/mute-rules', payload: 'x' })).statusCode).toBeGreaterThanOrEqual(400)
  })

  it('409 on duplicates, also after patch', async () => {
    expect((await post('/api/mute-rules', { pattern: 'KI' })).statusCode).toBe(201)
    expect((await post('/api/mute-rules', { pattern: 'ki', feed_id: null })).statusCode).toBe(409)
    const other = (await post('/api/mute-rules', { pattern: 'KI', feed_id: feedId })).json()
    const res = await app.inject({ method: 'PATCH', url: `/api/mute-rules/${other.id}`, headers: json, payload: { feed_id: null } })
    expect(res.statusCode).toBe(409)
  })

  it('previews without saving', async () => {
    for (let i = 0; i < 7; i++) insertArticle({ feed_id: feedId, title: `KI Meldung ${i}`, url: `https://example.com/p${i}`, published_at: null })
    const res = await post('/api/mute-rules/preview', { pattern: 'KI', whole_word: true, feed_id: null })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.count).toBe(7)
    expect(body.unread_count).toBe(7)
    expect(body.samples).toHaveLength(5)
    expect((await app.inject({ method: 'GET', url: '/api/mute-rules' })).json().rules).toEqual([])
  })
})
