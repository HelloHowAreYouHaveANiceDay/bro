import { ddg } from './ddg.ts';
import { bing } from './bing.ts';
import { google } from './google.ts';
import { brave } from './brave.ts';
import type { EngineAdapter, EngineId } from '../types.ts';

export const ADAPTERS: Record<EngineId, EngineAdapter> = { ddg, bing, google, brave };

/** Default fallback order (fastest and least touchy first). */
export const DEFAULT_ORDER: readonly EngineId[] = ['ddg', 'bing', 'google', 'brave'];
