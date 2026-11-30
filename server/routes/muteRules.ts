import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  listMuteRulesWithCounts,
  createMuteRule,
  updateMuteRule,
  deleteMuteRule,
  previewMuteRule,
  getFeedById,
  DuplicateMuteRuleError,
} from '../db.js'
import { requireJson } from '../auth.js'
import { NumericIdParams, parseOrBadRequest } from '../lib/validation.js'
import { countSignificantChars } from '../../shared/muteRules.js'

const Pattern = z
  .string({ error: 'pattern is required' })
  .trim()
  .min(1, 'pattern is required')
  .max(200, 'pattern must be at most 200 characters')
  .refine(p => countSignificantChars(p) >= 2, 'pattern needs at least 2 letters or digits')

const FeedId = z.number().int().positive().nullable()

const CreateBody = z.object({
  pattern: Pattern,
  whole_word: z.boolean().default(true),
  feed_id: FeedId.optional(),
})

const UpdateBody = z.object({
  pattern: Pattern.optional(),
  whole_word: z.boolean().optional(),
  feed_id: FeedId.optional(),
})

const PreviewBody = CreateBody

export async function muteRuleRoutes(api: FastifyInstance): Promise<void> {
  api.get('/api/mute-rules', async (_request, reply) => {
    reply.send({ rules: listMuteRulesWithCounts() })
  })

  // Static path, registered before the parametric ones
  api.post(
    '/api/mute-rules/preview',
    { preHandler: [requireJson] },
    async (request, reply) => {
      const body = parseOrBadRequest(PreviewBody, request.body, reply)
      if (!body) return
      const feedId = body.feed_id ?? null
      if (feedId !== null && !getFeedById(feedId)) {
        reply.status(400).send({ error: 'feed_id does not exist' })
        return
      }
      reply.send(previewMuteRule({ pattern: body.pattern, whole_word: body.whole_word, feed_id: feedId }))
    },
  )

  api.post(
    '/api/mute-rules',
    { preHandler: [requireJson] },
    async (request, reply) => {
      const body = parseOrBadRequest(CreateBody, request.body, reply)
      if (!body) return
      const feedId = body.feed_id ?? null
      if (feedId !== null && !getFeedById(feedId)) {
        reply.status(400).send({ error: 'feed_id does not exist' })
        return
      }
      try {
        const rule = createMuteRule({ pattern: body.pattern, whole_word: body.whole_word, feed_id: feedId })
        reply.status(201).send(rule)
      } catch (err) {
        if (err instanceof DuplicateMuteRuleError) {
          reply.status(409).send({ error: err.message })
          return
        }
        throw err
      }
    },
  )

  api.patch(
    '/api/mute-rules/:id',
    { preHandler: [requireJson] },
    async (request, reply) => {
      const params = parseOrBadRequest(NumericIdParams, request.params, reply)
      if (!params) return
      const body = parseOrBadRequest(UpdateBody, request.body, reply)
      if (!body) return
      if (body.feed_id != null && !getFeedById(body.feed_id)) {
        reply.status(400).send({ error: 'feed_id does not exist' })
        return
      }
      try {
        const rule = updateMuteRule(params.id, body)
        if (!rule) {
          reply.status(404).send({ error: 'Mute rule not found' })
          return
        }
        reply.send(rule)
      } catch (err) {
        if (err instanceof DuplicateMuteRuleError) {
          reply.status(409).send({ error: err.message })
          return
        }
        throw err
      }
    },
  )

  api.delete('/api/mute-rules/:id', async (request, reply) => {
    const params = parseOrBadRequest(NumericIdParams, request.params, reply)
    if (!params) return
    if (!deleteMuteRule(params.id)) {
      reply.status(404).send({ error: 'Mute rule not found' })
      return
    }
    reply.status(204).send()
  })
}
