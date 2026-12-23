export type AICapability = 'text' | 'structured_output' | 'image_understanding' | 'tool_calling' | 'streaming';

export interface AIUsage {
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface AIMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AIGenerationRequest {
  systemInstruction: string;
  messages: AIMessage[];
  maxOutputTokens: number;
  temperature: number;
}

export interface AIGenerationResult {
  text: string;
  provider: string;
  model: string;
  usage: AIUsage;
}

export interface AIProvider {
  readonly name: string;
  readonly model: string;
  readonly capabilities: ReadonlySet<AICapability>;
  generateText(request: AIGenerationRequest): Promise<AIGenerationResult>;
}
