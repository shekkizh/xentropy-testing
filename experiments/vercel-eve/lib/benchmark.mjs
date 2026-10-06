import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import { loadComponent, simulationPrompt } from '@xentropy/core';

export async function componentRequest(input) {
  const component = await loadComponent(resolve('../../examples/pricing/component.json'));
  if (!component.input(input)) throw new Error('Input does not match the component contract.');
  const { prompt, outputSchema } = simulationPrompt(component, input);
  return { component, prompt, outputSchema,
    promptHash: createHash('sha256').update(prompt).digest('hex'),
    schemaHash: createHash('sha256').update(JSON.stringify(outputSchema)).digest('hex') };
}

export function validResponse(component, value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 2 && Object.hasOwn(value, 'status') && Object.hasOwn(value, 'body')
    && Number.isInteger(value.status) && Boolean(component.responses.get(value.status)?.(value.body));
}

export function grade(component, actual, expected) {
  return { contractValid: validResponse(component, actual), behaviorCorrect: isDeepStrictEqual(actual, expected) };
}
