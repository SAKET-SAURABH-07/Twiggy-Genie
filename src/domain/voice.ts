import { AppError } from './errors.ts'
import { replyLanguage } from './genie-guards.ts'

/**
 * Speech in and out through Sarvam, which understands Indian English, Hindi and the mix of both.
 * The browser never talks to Sarvam: the key stays here.
 */
export type VoiceClient = {
  isConfigured(): boolean
  /** Audio (at most 30 seconds) to text. Hindi comes back in Latin letters, the way people type it. */
  transcribe(audio: Blob): Promise<string>
  /** Text to MP3. */
  speak(text: string): Promise<Uint8Array>
}

const BASE = 'https://api.sarvam.ai'
export const MAX_SPOKEN_CHARS = 700

/** Turns a chat reply into something worth hearing: no markdown, no symbols read aloud, not too long. */
export function speakable(reply: string): string {
  const plain = reply
    .replace(/[*_`#>|]/g, ' ')
    .replace(/₹\s?([\d,]+)(?:\.00)?/g, '$1 rupees')
    .replace(/\s[–—]\s/g, ', ')
    .replace(/★/g, '')
    .replace(/^\s*(?:[-•]|\d+[.)])\s*/gm, '')
    .split(/\n+/).map((line) => line.trim()).filter(Boolean)
    .map((line) => (/[.!?।:,]$/.test(line) ? line : `${line}.`))
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/ ([,.!?])/g, '$1')
    .trim()
  if (plain.length <= MAX_SPOKEN_CHARS) return plain
  const cut = plain.slice(0, MAX_SPOKEN_CHARS)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '))
  return end > 200 ? cut.slice(0, end + 1) : cut
}

export function createSarvamVoice(options: { apiKey?: string; fetchFn?: typeof fetch; timeoutMs?: number }): VoiceClient {
  const { apiKey } = options
  const fetchFn = options.fetchFn ?? fetch
  const configured = Boolean(apiKey) && !apiKey!.startsWith('gsk_')

  async function call(path: string, init: { body: BodyInit; headers?: Record<string, string> }): Promise<Record<string, unknown>> {
    if (!configured) throw new AppError(503, 'VOICE_NOT_CONFIGURED', 'Voice is not available on this server.')
    let response: Response
    try {
      response = await fetchFn(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'api-subscription-key': apiKey!, ...init.headers },
        body: init.body,
        signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
      })
    } catch {
      throw new AppError(504, 'VOICE_TIMEOUT', 'The voice service took too long. Please try again.')
    }
    if (response.status === 429) throw new AppError(429, 'VOICE_BUSY', 'Voice is very busy right now. Please try again in a minute.')
    // The provider's own message is not passed on: it is meant for developers and could echo the request.
    if (!response.ok) throw new AppError(502, 'VOICE_FAILED', 'That did not work. Please try again or type instead.')
    return (await response.json()) as Record<string, unknown>
  }

  return {
    isConfigured: () => configured,
    async transcribe(audio) {
      const form = new FormData()
      const type = audio.type.split(';')[0] || 'audio/webm'
      form.set('file', new Blob([await audio.arrayBuffer()], { type }), `speech.${type.split('/')[1] ?? 'webm'}`)
      // v3, not v4: on the same recordings v3 wrote "under 400" where v4 wrote "under four hundred".
      form.set('model', 'saaras:v3')
      form.set('mode', 'translit')
      const result = await call('/speech-to-text', { body: form })
      return typeof result['transcript'] === 'string' ? result['transcript'].trim() : ''
    },
    async speak(text) {
      const spoken = speakable(text)
      const result = await call('/text-to-speech', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: spoken,
          target_language_code: replyLanguage(spoken) === 'English' ? 'en-IN' : 'hi-IN',
          model: 'bulbul:v3', speaker: 'priya', output_audio_codec: 'mp3', speech_sample_rate: 24000,
        }),
      })
      const audios = Array.isArray(result['audios']) ? result['audios'] : []
      if (audios.length === 0) throw new AppError(502, 'VOICE_FAILED', 'That did not work. Please try again.')
      return new Uint8Array(Buffer.concat(audios.map((part) => Buffer.from(String(part), 'base64'))))
    },
  }
}
