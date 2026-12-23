import { z } from 'zod';

const optionalValue = z.string().trim().optional().default('');
const schema = z.object({
  AI_PROVIDER: z.enum(['gemini']).default('gemini'),
  AI_MODEL: optionalValue,
  GEMINI_API_KEY: optionalValue,
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(64).max(32768).default(2048),
  AI_DEFAULT_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.6),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  AI_MAX_RETRIES: z.coerce.number().int().min(0).max(3).default(1),
  AI_ENABLE_FALLBACK: z.enum(['true', 'false']).default('false'),
  AI_USAGE_LOGGING: z.enum(['true', 'false']).default('true'),
});

export type AIConfig = z.infer<typeof schema>;

export function readAIConfig(env: NodeJS.ProcessEnv = process.env): AIConfig {
  return schema.parse(env);
}

export function getAIUnavailableReason(config: AIConfig): string | null {
  if (config.AI_PROVIDER !== 'gemini') return 'provider_not_supported';
  if (!config.AI_MODEL) return 'model_not_configured';
  if (!config.GEMINI_API_KEY) return 'provider_key_not_configured';
  return null;
}
