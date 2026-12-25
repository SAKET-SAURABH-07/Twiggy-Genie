import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import * as z from 'zod'
import type { TokenVerifier } from '../domain/auth.ts'
import { invalidInput } from '../domain/errors.ts'
import { createRateLimiter } from '../domain/rate-limit.ts'
import type { VoiceClient } from '../domain/voice.ts'
import { parseJsonBody, requireDbPrincipal, runRoute } from './http.ts'

export const MAX_AUDIO_BYTES = 3 * 1024 * 1024
const speakSchema = z.strictObject({ text: z.string().trim().min(1).max(5000) })

export function createVoiceRoutes(verify: TokenVerifier, voice: VoiceClient) {
  const app = new Hono()
  const uses = createRateLimiter({ limit: 20, windowMs: 60_000 })
  const limit = (userId: string) => {
    uses.check(userId, 'You are using voice very quickly. Please wait a moment.')
    uses.hit(userId)
  }

  app.get('/voice/status', (c) => c.json({ available: voice.isConfigured() }, 200))

  app.post(
    '/voice/transcribe',
    bodyLimit({
      maxSize: MAX_AUDIO_BYTES,
      onError: (c) => c.json({ error: { code: 'BODY_TOO_LARGE', message: 'That recording is too long. Keep it under 30 seconds.' } }, 413),
    }),
    async (c) =>
      runRoute(c, async () => {
        const principal = await requireDbPrincipal(c, verify)
        if (principal instanceof Response) return principal
        const type = c.req.header('content-type') ?? ''
        if (!/^audio\/[a-z0-9.+-]+/i.test(type)) throw invalidInput('Send the recording as audio.')
        limit(principal.userId)
        const audio = await c.req.arrayBuffer()
        if (audio.byteLength < 500) throw invalidInput('The recording is empty.')
        return c.json({ text: await voice.transcribe(new Blob([audio], { type })) }, 200)
      }),
  )

  app.post('/voice/speak', async (c) =>
    runRoute(c, async () => {
      const principal = await requireDbPrincipal(c, verify)
      if (principal instanceof Response) return principal
      const { text } = await parseJsonBody(c, speakSchema)
      limit(principal.userId)
      const audio = await voice.speak(text)
      return new Response(audio as Uint8Array<ArrayBuffer>, { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' } })
    }),
  )
  return app
}
