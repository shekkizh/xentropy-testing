import { defineAgent, defineDynamic } from 'eve';
import { defineState } from 'eve/context';
import { mockModel } from 'eve/evals';
import { openai } from 'eve/models/openai';
import { fixtureResponse } from '../lib/fixture.mjs';

const steps = defineState('xentropy.component.model-steps', () => 0);
export default defineAgent({
  defaultTools: false,
  tool: false,
  model: defineDynamic({ events: {
    'step.started': () => {
      if (steps.get() >= 3) throw new Error('Component simulation reached its three-step limit.');
      steps.update(count => count + 1);
      const mode = process.env.XENTROPY_EVE_MODE ?? 'fixture';
      if (mode === 'fixture') return {
        model: mockModel({ modelId: 'component-fixture', respond: fixtureResponse }),
        modelContextWindowTokens: 32768,
      };
      if (mode !== 'live') throw new Error('XENTROPY_EVE_MODE must be fixture or live.');
      if (process.env.NODE_ENV === 'test' || process.env.EVE_MOCK_AUTHORED_MODELS === '1') {
        throw new Error('Live evaluation refuses framework model-mocking settings.');
      }
      const model = process.env.XENTROPY_EVE_MODEL;
      if (!model || !process.env.OPENAI_API_KEY) throw new Error('Live mode requires XENTROPY_EVE_MODEL and OPENAI_API_KEY.');
      return { model: openai(model), modelContextWindowTokens: 32768 };
    },
  } }),
  limits: { maxInputTokensPerSession: 12000, maxOutputTokensPerSession: 2000, sessionTimeoutMs: 60000 },
});
