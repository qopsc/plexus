import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import { asFetch, registerSpy } from '../../../test/test-utils';
import { setConfigForTesting } from '../../config';
import { Dispatcher } from '../dispatch/dispatcher';
import { TransformerFactory } from '../dispatch/transformer-factory';
import { OAuthAuthManager } from '../oauth/oauth-auth-manager';
import * as catalog from '../pi-ai/catalog';
import { CooldownManager } from '../runtime/cooldown-manager';

const MODEL = 'gemini-4-neon';
const INTERACTION = {
  id: 'int-1',
  model: MODEL,
  status: 'completed',
  steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Hello from Gemini' }] }],
  usage: { total_input_tokens: 5, total_output_tokens: 3, total_tokens: 8 },
};
const SSE = [
  { event_type: 'interaction.created', interaction: { id: 'int-1', model: MODEL } },
  { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
  { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'Hello from Gemini' } },
  { event_type: 'step.stop', index: 0 },
  { event_type: 'interaction.completed', interaction: { ...INTERACTION, steps: undefined } },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join('');

const CLIENT_BODIES: Record<string, Record<string, unknown>> = {
  chat: { messages: [{ role: 'user', content: 'Hi' }] },
  messages: { max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] },
  responses: { input: 'Hi' },
  gemini: { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] },
};

async function clientRequest(apiType: string, stream: boolean) {
  const body = { model: 'ultra', stream, ...CLIENT_BODIES[apiType] };
  const request = await TransformerFactory.getTransformer(apiType).parseRequest(body);
  return { ...request, model: 'ultra', stream, incomingApiType: apiType, originalBody: body };
}

let respond: (stream: boolean) => Response;
let fetchSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  const model = {
    id: MODEL,
    api: 'google-interactions',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  } as any;
  spyOn(catalog, 'getCatalogModel').mockReturnValue(model);
  spyOn(catalog, 'getCatalogModels').mockReturnValue([model]);
  OAuthAuthManager.resetForTesting();
  registerSpy(OAuthAuthManager.getInstance(), 'getApiKey').mockResolvedValue('google-token');

  respond = (stream) =>
    stream
      ? new Response(SSE, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(INTERACTION);
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    asFetch(async (_url: any, init?: RequestInit) => respond(JSON.parse(String(init?.body)).stream))
  );
  setConfigForTesting({
    providers: {
      Ultra: {
        type: 'oauth',
        api_base_url: 'oauth://',
        oauth_provider: 'google-ai-ultra',
        oauth_account: 'me',
        models: { [MODEL]: { pricing: { source: 'simple', input: 0, output: 0 }, access_via: [] } },
      },
    },
    models: { ultra: { targets: [{ provider: 'Ultra', model: MODEL }] } },
    keys: {},
  } as any);
});

afterEach(() => OAuthAuthManager.resetForTesting());

describe('Google AI Ultra dispatch', () => {
  for (const apiType of Object.keys(CLIENT_BODIES)) {
    test(`answers a ${apiType} client without streaming`, async () => {
      const unified = await new Dispatcher().dispatch((await clientRequest(apiType, false)) as any);
      const [url, init] = fetchSpy.mock.calls[0] as any[];
      expect(url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota'
      );
      expect(init.headers.Authorization).toBe('Bearer google-token');
      expect(init.headers['User-Agent']).toStartWith('Plexus/');
      expect(JSON.parse(init.body)).toMatchObject({
        model: MODEL,
        store: false,
        input: [{ type: 'user_input', content: [{ type: 'text', text: 'Hi' }] }],
      });

      const formatted = await TransformerFactory.getTransformer(apiType).formatResponse(unified);
      expect(JSON.stringify(formatted)).toContain('Hello from Gemini');
    });

    test(`answers a streaming ${apiType} client`, async () => {
      const unified = await new Dispatcher().dispatch((await clientRequest(apiType, true)) as any);
      const upstream = TransformerFactory.getTransformer('interactions');
      const client = TransformerFactory.getTransformer(apiType);
      const output = await new Response(
        client.formatStream!(upstream.transformStream!(unified.stream as ReadableStream))
      ).text();
      expect(output).toContain('Hello from Gemini');
      expect(output).not.toContain('"error":{');
    });
  }

  test('cools down for an hour once the monthly allowance is used', async () => {
    respond = () =>
      Response.json(
        { error: { code: 429, message: 'You have reached your monthly plan allowance.' } },
        { status: 429, headers: { 'retry-after': '30' } }
      );
    const markFailure = registerSpy(
      CooldownManager.getInstance(),
      'markProviderFailure'
    ).mockResolvedValue(undefined as any);
    const request = (await clientRequest('chat', false)) as any;
    await expect(new Dispatcher().dispatch(request)).rejects.toThrow(/monthly plan allowance/);
    expect(markFailure.mock.calls[0]).toContain(3_600_000);
  });
});
