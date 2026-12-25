// Speech in and out. Uses the server (Sarvam: good at Hindi, Hinglish and Indian English) when it is
// set up there, otherwise whatever this browser offers by itself.
import { backend, request } from './api.js'

const MAX_SECONDS = 28
let serverVoice = null

export async function voiceSupport() {
  if (serverVoice === null) serverVoice = await backend.voiceStatus().then((s) => s.available, () => false)
  const canRecord = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder)
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition
  return { input: (serverVoice && canRecord) || Boolean(Recognition), output: serverVoice || 'speechSynthesis' in window }
}

/**
 * Starts listening. Returns { stop } and calls `onText` once with what was said ('' for nothing),
 * or `onError` with a message for the customer. Stops by itself after a pause or 28 seconds.
 */
export function listen({ onText, onError, onWorking }) {
  return serverVoice ? recordAndSend({ onText, onError, onWorking }) : browserListen({ onText, onError })
}

const micError = (error) => (error.name === 'NotAllowedError' || error.name === 'SecurityError'
  ? 'The microphone is blocked. Allow it in your browser to speak.' : 'We couldn’t use your microphone.')

function recordAndSend({ onText, onError, onWorking }) {
  let recorder = null
  let cancelled = false
  let finish = () => {}
  const start = async () => {
    let stream
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }) } catch (error) { return onError(micError(error)) }
    const release = () => stream.getTracks().forEach((track) => track.stop())
    if (cancelled) { release(); return onText('') }
    const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) => MediaRecorder.isTypeSupported(t))
    recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined)
    const chunks = []
    recorder.ondataavailable = (event) => chunks.push(event.data)
    const quiet = watchForSilence(stream, () => finish())
    const limit = setTimeout(() => finish(), MAX_SECONDS * 1000)
    finish = () => { if (recorder.state === 'recording') recorder.stop() }
    recorder.onstop = async () => {
      clearTimeout(limit)
      quiet()
      release()
      if (cancelled) return onText('')
      onWorking?.()
      try {
        const audio = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' })
        const response = await request('/api/voice/transcribe', { method: 'POST', body: audio, headers: { 'Content-Type': audio.type } })
        const data = await response.json()
        if (!response.ok) return onError(data.error?.message ?? 'That didn’t work. Please try again or type.')
        onText(data.text)
      } catch { onError('We couldn’t reach the server. Please try again or type.') }
    }
    recorder.start(250)
  }
  start()
  return { stop: () => finish(), cancel: () => { cancelled = true; finish() } }
}

/** Ends the recording after the speaker has said something and then paused. */
function watchForSilence(stream, onSilence) {
  const context = new AudioContext()
  const analyser = context.createAnalyser()
  analyser.fftSize = 1024
  context.createMediaStreamSource(stream).connect(analyser)
  const samples = new Float32Array(analyser.fftSize)
  let heard = false
  let quietSince = 0
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples)
    const level = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length)
    if (level > 0.02) { heard = true; quietSince = 0 }
    else if (heard) {
      quietSince ||= Date.now()
      if (Date.now() - quietSince > 1600) onSilence()
    }
  }, 100)
  return () => { clearInterval(timer); context.close() }
}

function browserListen({ onText, onError }) {
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition
  const recognition = new Recognition()
  let text = ''
  let failed = false
  recognition.lang = 'en-IN'
  recognition.onresult = (event) => { text = [...event.results].map((r) => r[0].transcript).join(' ') }
  recognition.onerror = (event) => { failed = true; onError(event.error === 'not-allowed' ? micError({ name: 'NotAllowedError' }) : 'We didn’t catch that. Please try again or type.') }
  recognition.onend = () => { if (!failed) onText(text) }
  recognition.start()
  return { stop: () => recognition.stop(), cancel: () => { failed = true; recognition.abort() } }
}

let playing = null
export function stopSpeaking() {
  playing?.pause()
  playing = null
  window.speechSynthesis?.cancel()
}

/** Reads a reply aloud. Resolves when it has finished, was stopped, or could not play. */
export async function speak(text) {
  stopSpeaking()
  if (!serverVoice) {
    if (!('speechSynthesis' in window)) return
    return new Promise((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text.replace(/[*_`#]/g, ''))
      utterance.lang = 'en-IN'
      utterance.onend = utterance.onerror = resolve
      speechSynthesis.speak(utterance)
    })
  }
  const response = await request('/api/voice/speak', { method: 'POST', body: { text } })
  if (!response.ok) throw new Error((await response.json()).error?.message ?? 'Voice isn’t available right now.')
  const url = URL.createObjectURL(await response.blob())
  const audio = new Audio(url)
  playing = audio
  return new Promise((resolve, reject) => {
    const done = () => { URL.revokeObjectURL(url); resolve() }
    audio.onended = audio.onpause = done
    audio.onerror = done
    audio.play().catch((error) => { URL.revokeObjectURL(url); reject(error) })
  })
}
