import { LedgerRejected, LedgerUncertain } from '../ledger/port.js';
import { FORTNOX } from './endpoints.js';

export interface TokenProvider {
  get(): Promise<string>;
  /** Tvingar fram en ny access-token, t.ex. efter 401. */
  refresh(): Promise<string>;
}

export interface HttpDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  base?: string;
}

type Method = 'GET' | 'POST' | 'PUT';

/**
 * HTTP mot Fortnox för en klients token.
 * - Håller sig under 25 anrop per 5 sekunder.
 * - 429 och 401 betyder att anropet inte utfördes, så de görs om.
 * - Timeout, nätverksfel och 5xx på skrivande anrop ger LedgerUncertain: vi vet
 *   inte om något skapades, och det är utkorgen som avgör vad som händer sedan.
 */
export class FortnoxHttp {
  private sent: number[] = [];
  private f: typeof fetch;
  private sleep: (ms: number) => Promise<void>;
  private now: () => number;
  private base: string;

  constructor(private tokens: TokenProvider, deps: HttpDeps = {}) {
    this.f = deps.fetch ?? fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? Date.now;
    this.base = deps.base ?? FORTNOX.apiBase;
  }

  get<T>(path: string) {
    return this.request<T>('GET', path);
  }
  post<T>(path: string, body: unknown) {
    return this.request<T>('POST', path, body);
  }
  put<T>(path: string, body?: unknown) {
    return this.request<T>('PUT', path, body);
  }
  upload<T>(path: string, form: FormData) {
    return this.request<T>('POST', path, form);
  }
  /** Hämtar en fil som den är, t.ex. ett underlag ur inkorgen. */
  getBytes(path: string) {
    return this.request<Buffer>('GET', path, undefined, true);
  }

  private async throttle() {
    const { requests, perMs } = FORTNOX.rateLimit;
    for (;;) {
      const t = this.now();
      this.sent = this.sent.filter((x) => t - x < perMs);
      if (this.sent.length < requests) {
        this.sent.push(t);
        return;
      }
      await this.sleep(perMs - (t - this.sent[0]!) + 5);
    }
  }

  async request<T>(method: Method, path: string, body?: unknown, binary = false): Promise<T> {
    const readOnly = method === 'GET';
    let refreshed = false;
    let networkRetries = 0;
    for (let attempt = 0; ; attempt++) {
      await this.throttle();
      const token = await this.tokens.get();
      const isForm = body instanceof FormData;
      let res: Response;
      try {
        res = await this.f(this.base + path, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: binary ? '*/*' : 'application/json',
            ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
          signal: AbortSignal.timeout(FORTNOX.requestTimeoutMs),
        });
      } catch (e) {
        if (readOnly && networkRetries++ < 2) {
          await this.sleep(500 * networkRetries);
          continue;
        }
        throw new LedgerUncertain(`${method} ${path}: ${(e as Error).message}`);
      }

      if (res.status === 429 && attempt < 6) {
        const ra = Number(res.headers.get('retry-after'));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 1000 * 2 ** Math.min(attempt, 4));
        continue;
      }
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        await this.tokens.refresh();
        continue;
      }
      if (binary && res.ok) return Buffer.from(await res.arrayBuffer()) as T;
      const text = await res.text();
      const json = text ? safeJson(text) : {};
      if (res.ok) return json as T;
      if (res.status >= 500) {
        if (readOnly && networkRetries++ < 2) {
          await this.sleep(500 * networkRetries);
          continue;
        }
        throw new LedgerUncertain(`${method} ${path}: Fortnox svarade ${res.status}`);
      }
      const info = (json as { ErrorInformation?: { message?: string; Message?: string; code?: number; Code?: number } }).ErrorInformation;
      const msg = info?.message ?? info?.Message ?? text.slice(0, 300);
      throw new LedgerRejected(`${method} ${path}: ${res.status} ${msg}`, String(info?.code ?? info?.Code ?? res.status));
    }
  }
}

function safeJson(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
}
