// A local protocol fixture, not an inference model or quality benchmark.
// It derives an answer from supplied catalog data, never from held-out answers.
export function fixtureResponse({ lastUserMessage, tools }) {
  const prompt = lastUserMessage ?? '';
  const match = prompt.match(/REQUEST:\n([^\n]+)/);
  const documents = prompt.match(/COMPONENT AND CONTEXT:\n([^\n]+)/);
  if (!match || !documents) throw new Error('Expected the component core prompt.');
  const input = JSON.parse(match[1]);
  const texts = JSON.parse(documents[1]).documents.map(document => document.text);
  const catalog = texts.map(text => {
    try { return JSON.parse(text); } catch { return null; }
  }).find(value => value && value['WIDGET-1']?.unitCents !== undefined);
  if (!catalog) throw new Error('Fixture requires the pricing catalog.');
  const product = Object.hasOwn(catalog, input.sku) ? catalog[input.sku] : undefined;
  const result = product
    ? { status: 200, body: { sku: input.sku, subtotalCents: product.unitCents * input.quantity, currency: product.currency } }
    : { status: 404, body: { error: 'unknown_sku' } };
  // eve's schema-output mechanism may expose a framework result tool.
  const resultTool = tools.find(tool => tool.inputSchema?.properties?.status && tool.inputSchema?.properties?.body);
  return resultTool ? { toolCalls: [{ name: resultTool.name, input: result }] } : JSON.stringify(result);
}
