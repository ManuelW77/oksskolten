import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  listMuteRulesWithCounts,
  createMuteRule,
  updateMuteRule,
  deleteMuteRule,
  previewMuteRule,
  getFeedById,
  getCategoryById,
  getLabelById,
  getMuteContext,
  DuplicateMuteRuleError,
} from '../db.js'
import { requireJson } from '../auth.js'
import { NumericIdParams, parseOrBadRequest } from '../lib/validation.js'
import { countScopes, countSignificantChars } from '../../shared/muteRules.js'

const Pattern = z
  .string({ error: 'pattern is required' })
  .trim()
  .min(1, 'pattern is required')
  .max(200, 'pattern must be at most 200 characters')
  .refine(p => countSignificantChars(p) >= 2, 'pattern needs at least 2 letters or digits')

const ScopeId = z.number().int().positive().nullable()

const SCOPE_ERROR = 'At most one of feed_id, category_id and label_id may be set'

const CreateBody = z.object({
  pattern: Pattern,
  whole_word: z.boolean().default(true),
  feed_id: ScopeId.optional(),
  category_id: ScopeId.optional(),
  label_id: ScopeId.optional(),
}).refine(b => countScopes(b) <= 1, SCOPE_ERROR)

const UpdateBody = z.object({
  pattern: Pattern.optional(),
  whole_word: z.boolean().optional(),
  feed_id: ScopeId.optional(),
  category_id: ScopeId.optional(),
  label_id: ScopeId.optional(),
}).refine(b => countScopes(b) <= 1, SCOPE_ERROR)

const ContextQuery = z.object({ article_id: z.coerce.number().int().positive() })

/** Returns an error message when a referenced feed/category/label does not exist. */
function checkScopeTargets(scope: { feed_id?: number | null; category_id?: number | null; label_id?: number | null }): string | null {
  if (scope.feed_id != null && !getFeedById(scope.feed_id)) return 'feed_id does not exist'
  if (scope.category_id != null && !getCategoryById(scope.category_id)) return 'category_id does not exist'
  if (scope.label_id != null && !getLabelById(scope.label_id)) return 'label_id does not exist'
  return null
}

const PreviewBody = CreateBody

export async function muteRuleRoutes(api: FastifyInstance): Promise<void> {
  api.get('/api/mute-rules', async (_request, reply) => {
    reply.send({ rules: listMuteRulesWithCounts() })
  })

  // Static paths, registered before the parametric ones
  api.get('/api/mute-rules/context', async (request, reply) => {
    const query = parseOrBadRequest(ContextQuery, request.query, reply)
    if (!query) return
    const ctx = getMuteContext(query.article_id)
    if (!ctx) {
      reply.status(404).send({ error: 'Article not found' })
      return
    }
    reply.send(ctx)
  })

  api.post(
    '/api/mute-rules/preview',
    { preHandler: [requireJson] },
    async (request, reply) => {
      const body = parseOrBadRequest(PreviewBody, request.body, reply)
      if (!body) return
      const scopeError = checkScopeTargets(body)
      if (scopeError) {
        reply.status(400).send({ error: scopeError })
        return
      }
      reply.send(previewMuteRule(body))
    },
  )

  api.post(
    '/api/mute-rules',
    { preHandler: [requireJson] },
    async (request, reply) => {
      const body = parseOrBadRequest(CreateBody, request.body, reply)
      if (!body) return
      const scopeError = checkScopeTargets(body)
      if (scopeError) {
        reply.status(400).send({ error: scopeError })
        return
      }
      try {
        const rule = createMuteRule(body)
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
      const scopeError = checkScopeTargets(body)
      if (scopeError) {
        reply.status(400).send({ error: scopeError })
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
