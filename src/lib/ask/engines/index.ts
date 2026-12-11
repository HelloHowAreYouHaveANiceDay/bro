import { perplexity } from './perplexity.ts';
import { braveAsk } from './braveAsk.ts';
import { bingCopilot } from './bingCopilot.ts';
import { googleAiMode } from './googleAiMode.ts';
import { duckAi, chatgpt, gemini, kagi } from './optIn.ts';
import type { AskAdapter, AskEngineId } from '../types.ts';

export const ASK_ADAPTERS: Record<AskEngineId, AskAdapter> = {
  perplexity, 'brave-ask': braveAsk, 'bing-copilot': bingCopilot, 'google-ai-mode': googleAiMode,
  'duck-ai': duckAi, chatgpt, gemini, kagi,
};

/** Default order (issue #43): engines that answered logged out with sources, least touchy first. */
export const ASK_DEFAULT_ORDER: readonly AskEngineId[] = ['perplexity', 'brave-ask', 'bing-copilot', 'google-ai-mode'];
