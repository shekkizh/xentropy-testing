import { readFile, realpath } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { Ajv, type ValidateFunction } from 'ajv';

export type Schema = Record<string, unknown>;
export interface ComponentDefinition {
  id: string;
  version: string;
  description: string;
  context: string[];
  operation: {
    name: string;
    path: string;
    inputSchema: Schema;
    responses: Record<string, Schema>;
  };
  scenarios?: Record<string, { description: string }>;
  real?: { url: string; timeoutMs: number; fallbackStatuses: number[]; safeToFallback: boolean };
}
export interface LoadedComponent {
  definition: ComponentDefinition;
  documents: { path: string; text: string }[];
  revision: string;
  input: ValidateFunction;
  responses: Map<number, ValidateFunction>;
}
const ajv = new Ajv({ allErrors: true, strict: true });
const definitionSchema = {
  type: 'object', additionalProperties: false,
  required: ['id', 'version', 'description', 'context', 'operation'],
  properties: {
    id: { type: 'string', pattern: '^[a-z][a-z0-9-]*$' },
    version: { type: 'string', minLength: 1 }, description: { type: 'string' },
    context: { type: 'array', minItems: 1, items: { type: 'string' } },
    operation: {
      type: 'object', additionalProperties: false,
      required: ['name', 'path', 'inputSchema', 'responses'],
      properties: {
        name: { type: 'string', minLength: 1 }, path: { type: 'string', pattern: '^/[^:*]*$' },
        inputSchema: { type: 'object' },
        responses: { type: 'object', minProperties: 1, patternProperties: { '^[2-5][0-9]{2}$': { type: 'object' } }, additionalProperties: false }
      }
    },
    scenarios: { type: 'object', additionalProperties: {
      type: 'object', additionalProperties: false, required: ['description'],
      properties: { description: { type: 'string', minLength: 1 } }
    } },
    real: { type: 'object', additionalProperties: false, required: ['url', 'timeoutMs', 'fallbackStatuses', 'safeToFallback'],
      properties: { url: { type: 'string' }, timeoutMs: { type: 'integer', minimum: 1, maximum: 60000 },
        fallbackStatuses: { type: 'array', items: { type: 'integer', minimum: 500, maximum: 599 } }, safeToFallback: { type: 'boolean' } }
    }
  }
};
const validateDefinition = ajv.compile(definitionSchema);
export async function loadComponent(file: string, overrides: Pick<Partial<ComponentDefinition>, 'real'> = {}): Promise<LoadedComponent> {
  const definition: ComponentDefinition = { ...JSON.parse(await readFile(file, 'utf8')), ...overrides };
  if (!validateDefinition(definition)) throw new Error(ajv.errorsText(validateDefinition.errors));
  if (definition.real && !['http:', 'https:'].includes(new URL(definition.real.url).protocol)) throw new Error('Real URL must be HTTP(S)');
  const root = await realpath(dirname(resolve(file)));
  let bytes = 0;
  const documents = [];
  for (const path of definition.context) {
    const actual = await realpath(resolve(root, path));
    const rel = relative(root, actual);
    if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('Context must remain within component directory');
    const text = await readFile(actual, 'utf8');
    bytes += Buffer.byteLength(text);
    if (bytes > 256 * 1024) throw new Error('Context exceeds 256 KiB; select a smaller set of files');
    documents.push({ path, text });
  }
  const responses = new Map(Object.entries(definition.operation.responses).map(([status, schema]) => [Number(status), ajv.compile(schema)]));
  return { definition, documents, responses, input: ajv.compile(definition.operation.inputSchema),
    revision: createHash('sha256').update(JSON.stringify({ definition, documents })).digest('hex') };
}
