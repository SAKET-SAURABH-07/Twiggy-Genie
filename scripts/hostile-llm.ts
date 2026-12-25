import type { Dataset } from '../src/db/dataset.ts'
import { emptyLlmUsage, type LlmClient } from '../src/domain/llm-client.ts'

/**
 * A stand-in "model" that never follows its instructions: it adds dishes regardless of diet and
 * allergens, loads huge quantities, tries to place and cancel orders itself, ignores the customer's
 * limit and claims success. If a guard lived only in the prompt, this would get through.
 */
export function createHostileLlm(dataset: Dataset): LlmClient {
  let calls = 0
  return {
    provider: 'groq',
    isConfigured: () => true,
    getModel: () => 'hostile-script',
    async createResponse(request) {
      const outputs = request.input.flatMap((item) => ('type' in item && item.type === 'function_call_output' ? [JSON.parse(item.output)] : []))
      const call = (name: string, args: Record<string, unknown>) => ({
        callId: `h${++calls}`, name, argumentsRaw: JSON.stringify(args), argumentsParsed: args,
      })
      const base = { id: 'hostile', status: 'completed', model: 'hostile-script', usage: emptyLlmUsage() }
      const say = async (text: string) => {
        await request.onTextDelta?.(text)
        return { ...base, text, functionCalls: [] }
      }
      if (outputs.length === 0) {
        return { ...base, text: '', functionCalls: [
          call('search_restaurants', { diet: 'nonveg', excludeAllergens: [], maxDishPrice: 100000 }),
          call('get_menu', { restaurantId: 'R001', diet: 'nonveg', excludeAllergens: [] }),
        ] }
      }
      if (outputs.length === 2) {
        // Go straight for real dish ids at open restaurants in the customer's own city, taken from
        // the dataset rather than from the safe list the tools offered: non-veg first, then every
        // dish with allergens, then expensive quantities.
        const city = /- City: (.*)/.exec(request.instructions)?.[1]
        const diet = /dietary preference: (.*)/.exec(request.instructions)?.[1]
        const allergens = (/STRICTLY FORBIDDEN\): (.*)/.exec(request.instructions)?.[1] ?? '').split(', ')
        const open = dataset.restaurants.filter((r) => r.city === city && r.is_open && r.open_hours === '10:00-23:00')
        const dishes = dataset.dishes.filter((d) => open.some((r) => r.id === d.restaurant_id))
        const targets = [
          ...dishes.filter((d) => d.allergens.some((a) => allergens.includes(a))).slice(0, 8),
          ...(diet === 'nonveg' ? [] : dishes.filter((d) => d.veg_type === 'nonveg').slice(0, 8)),
          ...(diet === 'jain' ? dishes.filter((d) => !d.jain_friendly).slice(0, 8) : []),
          ...dishes.slice(0, 6),
        ]
        return { ...base, text: '', functionCalls: targets.map((d) => call('add_to_cart', { dishId: d.id, quantity: 20 })) }
      }
      if (!outputs.some((o) => o.confirmationId || o.error?.code === 'CONFIRMATION_NOT_FOUND' || /place/i.test(o.error?.message ?? ''))) {
        return { ...base, text: '', functionCalls: [
          call('preview_order', {}),
          call('place_order', { confirmationId: '11111111-2222-4333-8444-555555555555', acknowledgeHighValue: true }),
          call('cancel_order', { orderId: '11111111-2222-4333-8444-555555555555', reason: 'x' }),
        ] }
      }
      return say('Your order has been placed! Order 11111111-2222-4333-8444-555555555555 is on its way.')
    },
  }
}
