/** Reads server-sent events from a fetch response. `onEvent` gets each event's JSON. Ends when the stream does. */
export async function readEvents(response, onEvent) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buffer += value
    let end
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const data = buffer.slice(0, end).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n')
      buffer = buffer.slice(end + 2)
      if (data) onEvent(JSON.parse(data))
    }
  }
}
