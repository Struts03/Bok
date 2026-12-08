/**
 * Hela tolkningen av ett underlag: textlager, regler, LLM och avstämning.
 */
import { LlmRefused, llmToMethodResult, type AccountSuggestion, type LlmExtractor, type LlmInput } from './llm.js';
import { parseOcr, type Ocr } from './ocr.js';
import { reconcile, type ExtractionOutcome } from './reconcile.js';
import { parseWithRules } from './rules.js';
import { layerAsText, readTextLayer, type TextLayer } from './textlayer.js';
import type { MethodResult } from './types.js';

/** Under så här många tecken räknas PDF:en som inskannad (bild utan text). */
export const MIN_TEXT_CHARS = 30;

export interface ExtractOptions {
  llm?: LlmExtractor;
  /** OCR för foton och inskannade PDF:er. Utan den läses de bara av LLM-steget. */
  ocr?: Ocr;
  clientOrgnr?: string;
  clientName?: string;
  knownAccounts?: LlmInput['knownAccounts'];
  /** Se reconcile. Stäng bara av efter mätning på riktiga underlag. */
  requireTwoMethods?: boolean;
}

export type ExtractionReport = ExtractionOutcome & {
  methods: string[];
  pageSizes: Array<{ width: number; height: number }>;
  textChars: number;
  /** LLM-stegets kontoförslag. Det påverkar inte tolkningen, bara konteringen när regel saknas. */
  account?: AccountSuggestion | null;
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
  let account: AccountSuggestion | null = null;
  if (hasText) results.push(parseWithRules(layer!, { clientOrgnr: opts.clientOrgnr }));

  // Foto eller inskannad PDF: OCR ger ett eget textlager med positioner. Det skickas inte till
  // LLM-steget, så att de två metoderna förblir oberoende av varandra.
  let ocrLayer: TextLayer | null = null;
  const scanned = file.mime === 'application/pdf' && !!layer && !hasText;
  if (opts.ocr && (scanned || file.mime.startsWith('image/'))) {
    try {
      const o = await opts.ocr.read(file, scanned ? layer!.pages : undefined);
      if (!o) notes.push(`OCR kan inte läsa ${file.mime}`);
      else if (o.charCount < MIN_TEXT_CHARS) notes.push('OCR hittade nästan ingen text');
      else {
        results.push(parseOcr(o, { clientOrgnr: opts.clientOrgnr }));
        ocrLayer = o;
      }
    } catch (e) {
      notes.push(`OCR misslyckades: ${(e as Error).message.split('\n')[0]}`);
    }
  }

  const readable = hasText || file.mime === 'application/pdf' || file.mime.startsWith('image/');
  if (opts.llm && readable && !(file.mime === 'application/pdf' && !layer)) {
    try {
      const out = await opts.llm.extract({ file, text: hasText ? layerAsText(layer!) : undefined, clientName: opts.clientName, clientOrgnr: opts.clientOrgnr, knownAccounts: opts.knownAccounts });
      // LLM-svarets citat kontrolleras mot textlagret, eller mot OCR-lagret för foton. LLM:en har
      // inte sett OCR-texten, så ett citat som hittas där är en oberoende bekräftelse.
      const { account: a, ...res } = llmToMethodResult(out, hasText ? layer : ocrLayer);
      results.push(res);
      account = a;
    } catch (e) {
      // Avböjt svar är ett besked, inte ett tillfälligt fel. Allt annat får workern försöka igen med.
      if (!(e instanceof LlmRefused)) throw e;
      notes.push(e.message);
    }
  }

  const meta = { account, methods: results.map((r) => r.method), pageSizes: (hasText ? layer?.pages : ocrLayer?.pages ?? layer?.pages) ?? [], textChars: layer?.charCount ?? 0 };
  if (!results.length) {
    const reason = file.mime === 'application/pdf' && layer
      ? 'Inskannad PDF utan läsbar text, och varken OCR eller LLM gav något'
      : file.mime === 'application/pdf' ? 'PDF:en gick inte att öppna' : `Filtypen ${file.mime} gick inte att läsa med OCR, och ingen LLM är konfigurerad`;
    return { kind: 'needs_human', docType: 'unreadable', reason, sources: [], notes, ...meta };
  }
  const r = reconcile(results, { clientOrgnr: opts.clientOrgnr, requireTwoMethods: opts.requireTwoMethods });
  return { ...r, notes: [...notes, ...r.notes], ...meta };
}
