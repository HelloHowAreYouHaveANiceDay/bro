import type { AskAdapter, AskEngineId } from '../types.ts';

/**
 * Opt-in engines that are not implemented yet. Each refuses cleanly (kind `unsupported`) before any
 * pacing slot or browser tab is used. Notes from the 2026-12-10 logged-out probe, for whoever
 * builds them (see bimcli references/bro-web-search.md):
 *   duck-ai  textarea[name=user-prompt]; the first prompt needs the "Continue" consent click.
 *   chatgpt  textarea; answer [data-message-role=assistant], done at data-message-complete;
 *            citation URLs unreliable logged out.
 *   gemini   div.ql-editor[role=textbox]; answer model-response; URLs only by clicking
 *            source-inline-chip, which opens tabs that must be closed.
 *   kagi     kagi.com/search?q= Quick Answer; ~50 free searches per browser, then a sign-up wall.
 */
function stub(id: AskEngineId, homeUrl: string): AskAdapter {
  return {
    id,
    unsupported: `${id} is not implemented yet (opt-in engine, TODO in src/lib/ask/engines/optIn.ts)`,
    homeUrl,
    input: { selector: 'textarea' },
    submit: 'enter',
    isAnswerUrl: () => false,
    extract: () => ({ text: '', citations: [] }),
  };
}

export const duckAi = stub('duck-ai', 'https://duck.ai/');
export const chatgpt = stub('chatgpt', 'https://chatgpt.com/');
export const gemini = stub('gemini', 'https://gemini.google.com/');
export const kagi = stub('kagi', 'https://kagi.com/');
