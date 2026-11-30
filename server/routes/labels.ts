import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getLabels, getLabelById, createLabel, updateLabel, deleteLabel, reorderLabels, getArticlesByLabel } from '../db.js'
import { requireJson } from '../auth.js'
import { decodeCursor, encodeCursor, cursorFromRow, type ListCursor } from '../lib/cursor.js'
import { NumericIdParams, parseOrBadRequest } from '../lib/validation.js'

const MatchField = z.enum(['title', 'full_text', 'both'])
const RuleType = z.enum(['and', 'or', 'not'])

const LabelRule = z.object({
  match_text: z.string().trim().min(1),
  match_field: MatchField.default('both'),
  rule_type: RuleType.default('or'),
})

const CreateLabelBody = z.object({
  name: z.string({ error: 'name is required' }).trim().min(1, 'name is required'),
  auto_summarize: z.boolean().default(false),
  exclusive: z.boolean().default(false),
  rules: z.array(LabelRule).min(1, 'at least one rule is required'),
})

const UpdateLabelBody = z.object({
  name: z.string().trim().min(1).optional(),
  sort_order: z.number().int().optional(),
  auto_summarize: z.boolean().optional(),
  exclusive: z.boolean().optional(),
  rules: z.array(LabelRule).min(1).optional(),
})

const ReorderBody = z.object({
  ids: z.array(z.number().int()).min(1, 'at least one id is required'),
})

const LabelArticlesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  unread: z.string().optional(),
  cursor: z.string().optional(),
})

export async function labelRoutes(api: FastifyInstance): Promise<void> {
  api.get('/api/labels', async (request, reply) => {
    const unreadOnly = (request.query as Record<string, string>).unread === '1'
    reply.send({ labels: getLabels({ unreadOnly }) })
  })

  api.get('/api/labels/:id', async (request, reply) => {
    const params = parseOrBadRequest(NumericIdParams, request.params, reply)
    if (!params) return
    const label = getLabelById(params.id)
    if (!label) {
      reply.status(404).send({ error: 'Label not found' })
      return
    }
    reply.send(label)
  })

  api.post(
    '/api/labels',
    { preHandler: [requireJson] },
    async (request, reply) => {
      const body = parseOrBadRequest(CreateLabelBody, request.body, reply)
      if (!body) return
      const label = createLabel(body)
      reply.status(201).send(label)
    },
  )

  // Static path — Fastify prioritizes it over the parametric `/api/labels/:id`.
  api.post(
    '/api/labels/reorder',
    { preHandler: [requireJson] },
    async (request, reply) => {
      const body = parseOrBadRequest(ReorderBody, request.body, reply)
      if (!body) return
      reorderLabels(body.ids)
      reply.send({ labels: getLabels() })
    },
  )

  api.patch(
    '/api/labels/:id',
    { preHandler: [requireJson] },
    async (request, reply) => {
      const params = parseOrBadRequest(NumericIdParams, request.params, reply)
      if (!params) return
      const body = parseOrBadRequest(UpdateLabelBody, request.body, reply)
      if (!body) return
      const label = updateLabel(params.id, body)
      if (!label) {
        reply.status(404).send({ error: 'Label not found' })
        return
      }
      reply.send(label)
    },
  )

  api.delete(
    '/api/labels/:id',
    async (request, reply) => {
      const params = parseOrBadRequest(NumericIdParams, request.params, reply)
      if (!params) return
      const deleted = deleteLabel(params.id)
      if (!deleted) {
        reply.status(404).send({ error: 'Label not found' })
        return
      }
      reply.status(204).send()
    },
  )

  api.get(
    '/api/labels/:id/articles',
    async (request, reply) => {
      const params = parseOrBadRequest(NumericIdParams, request.params, reply)
      if (!params) return
      if (!getLabelById(params.id)) {
        reply.status(404).send({ error: 'Label not found' })
        return
      }
      const query = parseOrBadRequest(LabelArticlesQuery, request.query, reply)
      if (!query) return
      const unreadOnly = query.unread === '1'
      let cursor: ListCursor | undefined
      if (query.cursor) {
        try {
          cursor = decodeCursor(query.cursor)
        } catch {
          reply.status(400).send({ error: 'Invalid cursor' })
          return
        }
      }
      const result = getArticlesByLabel(params.id, { limit: query.limit, offset: query.offset, unreadOnly, cursor })
      const last = result.items[result.items.length - 1]
      reply.send({
        articles: result.items,
        total: result.total,
        has_more: result.hasMore,
        ...(result.hasMore && last ? { next_cursor: encodeCursor(cursorFromRow(last as unknown as { id: number } & Record<string, unknown>, 'published_at')) } : {}),
      })
    },
  )
}
