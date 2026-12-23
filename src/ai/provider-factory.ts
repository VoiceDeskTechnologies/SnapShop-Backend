import { getAIUnavailableReason, readAIConfig } from './config.js';
import { GeminiInteractionsProvider } from './gemini-interactions.js';
import type { AIProvider } from './types.js';

export class AIConfigurationError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'AIConfigurationError';
  }
}

export function createAIProvider(env: NodeJS.ProcessEnv = process.env): AIProvider {
  const config = readAIConfig(env);
  const reason = getAIUnavailableReason(config);
  if (reason) throw new AIConfigurationError(reason);
  return new GeminiInteractionsProvider(config);
}
