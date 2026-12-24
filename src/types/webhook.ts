import { z } from 'zod'
import { KNOWN_EVENT_TYPES, EgressAllowlistEntry } from '../services/webhooks.js'

export type { EgressAllowlistEntry }

const webhookUrlSchema = z.string().trim().min(1, 'url is required').url('url must be a valid URL')

const webhookEventsSchema = z.array(
  z
    .string()
    .trim()
    .min(1)
    .superRefine((e, ctx) => {
      if (!KNOWN_EVENT_TYPES.has(e)) {
        ctx.addIssue({
          code: 'custom',
          message: `Unknown event type: "${e}". Known types: ${[...KNOWN_EVENT_TYPES].join(', ')}`,
        })
      }
    }),
)

const webhookBaseSchema = z.object({
  url: webhookUrlSchema,
  events: webhookEventsSchema,
  active: z.boolean(),
})

export const webhookCreateSchema = webhookBaseSchema
  .extend({
    events: webhookEventsSchema.default([]),
    active: z.boolean().optional().default(true),
  })
  .superRefine((data, ctx) => {
    if (data.active && data.events.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['events'],
        message:
          'An active webhook subscriber must include at least one event type. Either provide events or set active to false.',
      })
    }
  })

export const webhookUpdateSchema = webhookBaseSchema
  .partial()
  .strict()
  .superRefine((data, ctx) => {
    if (data.events !== undefined && data.events.length === 0 && data.active !== false) {
      ctx.addIssue({
        code: 'custom',
        path: ['events'],
        message:
          'An active webhook subscriber must include at least one event type. Either provide events or set active to false.',
      })
    }
  })

// Explicitly accept either no body (`undefined`) or an empty object.
// This documents "no body expected" while still rejecting any extra properties.
export const webhookRotateSchema = z.union([
  z.undefined(),
  z
    .object({})
    .strict()
    .refine((obj) => Object.keys(obj).length === 0, { message: 'Request body must be empty' }),
])

export type WebhookCreateInput = z.infer<typeof webhookCreateSchema>
export type WebhookUpdateInput = z.infer<typeof webhookUpdateSchema>
export type WebhookRotateInput = z.infer<typeof webhookRotateSchema>