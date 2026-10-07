import { defineAgent, defineDynamic } from 'eve';
import { defineState } from 'eve/context';
import { openai } from 'eve/models/openai';

const steps = defineState('service-fidelity.model-steps', () => 0);
export default defineAgent({
  defaultTools: false,
  tool: false,
  model: defineDynamic({ events: {
    'step.started': () => {
      if (process.env.NODE_ENV === 'test' || process.env.EVE_MOCK_AUTHORED_MODELS === '1') {
        throw new Error('mocking_forbidden');
      }
      const model = process.env.FIDELITY_EVE_MODEL;
      if (!model || !(model.includes('/') ? process.env.AI_GATEWAY_API_KEY : process.env.OPENAI_API_KEY)) throw new Error('missing_model_credentials');
      if (Date.now() >= Number(process.env.FIDELITY_EVE_DEADLINE)) throw new Error('timeout');
      if (steps.get() >= 80) throw new Error('step_limit');
      steps.update(count => count + 1);
      // Provider/model IDs use Eve's AI Gateway integration.
      // Native OpenAI IDs retain the direct-provider benchmark path.
      return { model: model.includes('/') ? model : openai(model), ...(model.includes('/') ? { reasoning: 'low' as const } : {}), modelContextWindowTokens: 128_000 };
    },
  } }),
  limits: {
    maxInputTokensPerSession: 600_000,
    maxOutputTokensPerSession: 32_000,
    sessionTimeoutMs: Number(process.env.FIDELITY_EVE_TIMEOUT_MS ?? 900_000),
  },
});
