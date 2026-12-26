import { afterEach, describe, expect, it, vi } from 'vitest';
import { readAIConfig } from '../src/ai/config.js';
import { GeminiInteractionsProvider } from '../src/ai/gemini-interactions.js';

describe('Gemini Interactions provider', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads text and token usage from a stateless interaction response', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).store).toBe(false);
      return new Response(JSON.stringify({
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Hello from SnapBot.' }] }],
        usage: { total_input_tokens: 12, total_output_tokens: 7 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = readAIConfig({ AI_PROVIDER: 'gemini', AI_MODEL: 'gemini-3.8-flash', GEMINI_API_KEY: 'test-key' });
    const provider = new GeminiInteractionsProvider(config);

    const result = await provider.generateText({
      systemInstruction: 'Be helpful.',
      messages: [{ role: 'user', content: 'Hello' }],
      maxOutputTokens: 128,
      temperature: 0.5,
    });

    expect(result).toEqual({ text: 'Hello from SnapBot.', provider: 'gemini', model: 'gemini-3.8-flash', usage: { inputTokens: 12, outputTokens: 7 } });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
