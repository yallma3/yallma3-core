import { describe, it, expect, vi, afterEach } from 'vitest';
import { getLLMProvider, testLLMHealth } from '../../../LLM/LLMRunner';
import { DeepSeekProvider, GroqProvider } from '../../../LLM/LLMProvider';
import { AvailableLLMs } from '../../../LLM/config';
import type { LLMOption } from '../../../Models/LLM';

const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/v1/chat/completions';

const model = {
  id: 'deepseek-chat',
  name: 'DeepSeek Chat',
  contextWindow: { input: 64000, output: 8000 },
};

interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

function mockFetch(impl: (url: string, init?: FetchInit) => Promise<unknown>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// AC1: LLMOption.provider accepts "DeepSeek"
describe('LLMOption provider union', () => {
  it('accepts provider "DeepSeek"', () => {
    const option: LLMOption = { provider: 'DeepSeek', model };
    expect(option.provider).toBe('DeepSeek');
  });
});

// AC2 + AC5: getLLMProvider returns a DeepSeekProvider; class exported
describe('getLLMProvider DeepSeek wiring', () => {
  it('provider "DeepSeek" returns a DeepSeekProvider', () => {
    const provider = getLLMProvider({ provider: 'DeepSeek', model }, 'key');
    expect(provider).toBeInstanceOf(DeepSeekProvider);
  });

  it('DeepSeekProvider is exported and constructible', () => {
    expect(new DeepSeekProvider('deepseek-chat', 'key')).toBeInstanceOf(DeepSeekProvider);
  });
});

// AC3: testLLMHealth probes https://api.deepseek.com/v1/chat/completions
describe('testLLMHealth DeepSeek', () => {
  it('provider "DeepSeek" probes the DeepSeek endpoint with max_tokens 1', async () => {
    const fetchMock = mockFetch(() => Promise.resolve({ ok: true, status: 200 }));

    await expect(testLLMHealth({ provider: 'DeepSeek', model }, 'dk-test')).resolves.toEqual({ ok: true });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(DEEPSEEK_ENDPOINT);
    expect(init?.method).toBe('POST');
    expect(init?.headers?.Authorization).toBe('Bearer dk-test');
    expect(JSON.parse(String(init?.body)).max_tokens).toBe(1);
  });
});

// DeepSeekProvider itself posts to the DeepSeek endpoint
describe('DeepSeekProvider.callLLM', () => {
  it('posts to the DeepSeek chat completions endpoint', async () => {
    const fetchMock = mockFetch(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
      })
    );

    const provider = new DeepSeekProvider('deepseek-chat', 'key');
    const res = await provider.callLLM([{ role: 'user', content: 'hi' }]);

    expect(fetchMock.mock.calls[0]![0]).toBe(DEEPSEEK_ENDPOINT);
    expect(res.content).toBe('ok');
  });
});

// (b) + never silently use the wrong provider: unknown provider throws, no silent Groq fallback
describe('getLLMProvider unknown provider', () => {
  it('never silently falls back to GroqProvider', () => {
    expect(() => getLLMProvider({ provider: 'Nope' as never, model }, 'key')).toThrow(/Unknown LLM provider/);
  });

  it('dropped "Deepseek" alias throws (not silently Groq)', () => {
    expect(() => getLLMProvider({ provider: 'Deepseek' as never, model }, 'key')).toThrow(/Unknown LLM provider: Deepseek/);
  });

  it('known "Groq" still returns GroqProvider', () => {
    expect(getLLMProvider({ provider: 'Groq', model }, 'key')).toBeInstanceOf(GroqProvider);
  });
});

// AC4: AvailableLLMs exposes a DeepSeek model array
describe('AvailableLLMs', () => {
  it('exposes a DeepSeek model array with DeepSeek models', () => {
    expect(Array.isArray(AvailableLLMs.DeepSeek)).toBe(true);
    expect(AvailableLLMs.DeepSeek.some((m) => m.id === 'deepseek-chat')).toBe(true);
  });
});
