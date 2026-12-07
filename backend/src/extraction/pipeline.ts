/**
 * Hela tolkningen av ett underlag: textlager, regler, LLM och avstämning.
 */
import { LlmRefused, llmToMethodResult, type LlmExtractor } from './llm.js';
import { reconcile, type ExtractionOutcome } from './reconcile.js';
import { parseWithRules } from './rules.js';
import { layerAsText, readTextLayer, type TextLayer } from './textlayer.js';
import type { MethodResult } from './types.js';

/** Under så här många tecken räknas PDF:en som inskannad (bild utan text). */
export const MIN_TEXT_CHARS = 30;

export interface ExtractOptions {
  llm?: LlmExtractor;
  clientOrgnr?: string;
  clientName?: string;
  /** Se reconcile. Stäng bara av efter mätning på riktiga underlag. */
  requireTwoMethods?: boolean;
}

export type ExtractionReport = ExtractionOutcome & {
  methods: string[];
  pageSizes: Array<{ width: number; height: number }>;
  textChars: number;
};

export async function extractDocument(file: { mime: string; bytes: Buffer }, opts: ExtractOptions = {}): Promise<ExtractionReport> {
  const notes: string[] = [];
  let layer: TextLayer | null = null;
  if (file.mime === 'application/pdf') {
    try {
      layer = await readTextLayer(file.bytes);
    } catch (e) {
      notes.push(`PDF:en gick inte att öppna: ${(e as Error).message}`);
    }
  }
  const hasText = !!layer && layer.charCount >= MIN_TEXT_CHARS;
  if (layer && !hasText) notes.push('Inget textlager. Troligen inskannad, så inget fält får källa');

  const results: MethodResult[] = [];
  if (hasText) results.push(parseWithRules(layer!, { clientOrgnr: opts.clientOrgnr }));

  const readable = hasText || file.mime === 'application/pdf' || file.mime.startsWith('image/');
  if (opts.llm && readable && !(file.mime === 'application/pdf' && !layer)) {
    try {
      const out = await opts.llm.extract({ file, text: hasText ? layerAsText(layer!) : undefined, clientName: opts.clientName, clientOrgnr: opts.clientOrgnr });
      results.push(llmToMethodResult(out, hasText ? layer : null));
    } catch (e) {
      // Avböjt svar är ett besked, inte ett tillfälligt fel. Allt annat får workern försöka igen med.
      if (!(e instanceof LlmRefused)) throw e;
      notes.push(e.message);
    }
  }

  const meta = { methods: results.map((r) => r.method), pageSizes: layer?.pages ?? [], textChars: layer?.charCount ?? 0 };
  if (!results.length) {
    const reason = file.mime === 'application/pdf' && layer
      ? 'Inskannad PDF utan textlager och ingen LLM konfigurerad'
      : file.mime === 'application/pdf' ? 'PDF:en gick inte att öppna' : `Filtypen ${file.mime} kan inte tolkas utan LLM`;
    return { kind: 'needs_human', docType: 'unreadable', reason, sources: [], notes, ...meta };
  }
  const r = reconcile(results, { clientOrgnr: opts.clientOrgnr, requireTwoMethods: opts.requireTwoMethods });
  return { ...r, notes: [...notes, ...r.notes], ...meta };
}
