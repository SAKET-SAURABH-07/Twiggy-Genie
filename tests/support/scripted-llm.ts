import { emptyLlmUsage, type LlmClient, type LlmRequest, type LlmResult } from '../../src/domain/llm-client.ts'

type Step = { text: string } | { tools: Array<{ name: string; args?: Record<string, unknown> }> }

export type ScriptContext = {
  request: LlmRequest
  /** Parsed outputs of the tools called so far in this turn. */
  outputs: any[]
  /** Text of the customer's latest message. */
  message: string
}

/**
 * A deterministic stand-in for the language model. The script decides what "the model" does; every
 * tool call still runs through the real MCP server, database and guards. It proves how the system
 * treats a model's choices, not how good a real model's choices are.
 */
export function createScriptedLlm(script: (context: ScriptContext) => Step | Promise<Step>) {
  const requests: LlmRequest[] = []
  let callId = 0
  const client: LlmClient = {
    provider: 'groq',
    isConfigured: () => true,
    getModel: () => 'scripted',
    async createResponse(request): Promise<LlmResult> {
      requests.push(structuredClone({ ...request, onTextDelta: undefined }))
      const lastUser = request.input.findLastIndex((item) => 'role' in item && item.role === 'user')
      const outputs = request.input
        .slice(lastUser)
        .flatMap((item) => ('type' in item && item.type === 'function_call_output' ? [JSON.parse(item.output)] : []))
      const userItem = request.input[lastUser]
      const message = userItem && 'content' in userItem ? userItem.content : ''
      const step = await script({ request, outputs, message })
      const base = { id: 'scripted', status: 'completed', model: 'scripted', usage: { ...emptyLlmUsage(), inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
      if ('text' in step) {
        await request.onTextDelta?.(step.text)
        return { ...base, text: step.text, functionCalls: [] }
      }
      return {
        ...base,
        text: '',
        functionCalls: step.tools.map((tool) => ({
          callId: `call_${++callId}`,
          name: tool.name,
          argumentsRaw: JSON.stringify(tool.args ?? {}),
          argumentsParsed: tool.args ?? {},
        })),
      }
    },
  }
  return { client, requests }
}
