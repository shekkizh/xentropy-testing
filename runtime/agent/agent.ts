import { defineAgent } from 'eve';
const model = process.env.EVE_MODEL;
if (!model)
    throw new Error('EVE_MODEL required');
export default defineAgent({
    defaultTools: false, tool: false, model, limits: {
        maxInputTokensPerSession: 200000, maxOutputTokensPerSession: 32000, sessionTimeoutMs: 86400000
    }
});
