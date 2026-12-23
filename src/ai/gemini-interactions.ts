import type { AIProvider, AIGenerationRequest, AIGenerationResult } from './types.js';
import type { AIConfig } from './config.js';

interface InteractionResponse {
  steps?: { type?: string; content?: { type?: string; text?: string }[] }[];
  output?: { type?: string; text?: string }[];
  usage?: { total_input_tokens?: number; total_output_tokens?: number };
  error?: { message?: string };
}

export class AIProviderError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
    this.name = 'AIProviderError';
  }
}

export class GeminiInteractionsProvider implements AIProvider {
  readonly name = 'gemini';
  readonly model: string;
  readonly capabilities = new Set(['text'] as const);

  constructor(private readonly config: AIConfig) {
    this.model = config.AI_MODEL;
  }

  async generateText(request: AIGenerationRequest): Promise<AIGenerationResult> {
    const input = request.messages.map((message) => `${message.role === 'user' ? 'User' : 'SnapBot'}: ${message.content}`).join('\n\n');
    const body = {
      model: this.model,
      input,
      system_instruction: request.systemInstruction,
      store: false,
      generation_config: {
        temperature: request.temperature,
        max_output_tokens: request.maxOutputTokens,
      },
    };
    let lastError: Error = new AIProviderError('Gemini request failed.');
    for (let attempt = 0; attempt <= this.config.AI_MAX_RETRIES; attempt += 1) {
      try {
        const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': this.config.GEMINI_API_KEY },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.config.AI_TIMEOUT_MS),
        });
        const payload = await response.json().catch(() => ({})) as InteractionResponse;
        if (!response.ok) {
          lastError = new AIProviderError(response.status >= 500 || response.status === 429 ? 'Gemini is temporarily unavailable.' : 'Gemini rejected the configured request.', response.status);
          if ((response.status < 500 && response.status !== 429) || attempt >= this.config.AI_MAX_RETRIES) throw lastError;
          continue;
        }
        const stepText = (payload.steps ?? []).filter((step) => step.type === 'model_output')
          .flatMap((step) => step.content ?? []).filter((part) => part.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text).join('');
        const legacyText = (payload.output ?? []).filter((part) => part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('');
        const text = (stepText || legacyText).trim();
        if (!text) throw new AIProviderError('Gemini returned no text output.');
        return {
          text,
          provider: this.name,
          model: this.model,
          usage: { inputTokens: payload.usage?.total_input_tokens ?? null, outputTokens: payload.usage?.total_output_tokens ?? null },
        };
      } catch (error) {
        if (error instanceof AIProviderError) {
          lastError = error;
          if (error.status !== null && error.status < 500 && error.status !== 429) throw error;
        } else {
          lastError = error instanceof Error && error.name === 'TimeoutError' ? new AIProviderError('Gemini request timed out.') : new AIProviderError('Could not reach Gemini.');
        }
        if (attempt >= this.config.AI_MAX_RETRIES) throw lastError;
      }
    }
    throw lastError;
  }
}
