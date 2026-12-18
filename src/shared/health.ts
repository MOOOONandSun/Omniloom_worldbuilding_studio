import * as z from 'zod/mini'

export const healthSchema = z.object({
  service: z.literal('omniloom'),
  status: z.literal('ok'),
})

export const health: z.infer<typeof healthSchema> = {
  service: 'omniloom',
  status: 'ok',
}
