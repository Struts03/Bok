import { FORTNOX } from './endpoints.js';

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scope: string;
}

/**
 * OAuth 2.0 med authorization code mot Fortnox. Varje klientbolag godkänner
 * vår app i sitt eget Fortnox, och vi får en token per bolag.
 * VERIFIERA: parametrar, livslängd och om byråer kan godkänna åt sina klienter.
 */
export class FortnoxOAuth {
  constructor(private cfg: OAuthConfig, private http: typeof fetch = fetch) {}

  /** state ska vara slumpmässigt och knutet till klient och användare (skydd mot CSRF). */
  authorizeUrl(state: string): string {
    const u = new URL(FORTNOX.authorizeUrl);
    u.searchParams.set('client_id', this.cfg.clientId);
    u.searchParams.set('redirect_uri', this.cfg.redirectUri);
    u.searchParams.set('scope', FORTNOX.scopes.join(' '));
    u.searchParams.set('state', state);
    u.searchParams.set('access_type', 'offline');
    u.searchParams.set('response_type', 'code');
    return u.toString();
  }

  exchangeCode(code: string): Promise<TokenSet> {
    return this.token({ grant_type: 'authorization_code', code, redirect_uri: this.cfg.redirectUri });
  }

  refresh(refreshToken: string): Promise<TokenSet> {
    return this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  private async token(params: Record<string, string>): Promise<TokenSet> {
    const basic = Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString('base64');
    const res = await this.http(FORTNOX.tokenUrl, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(FORTNOX.requestTimeoutMs),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(`Fortnox token-fel ${res.status}: ${String(body.error_description ?? body.error ?? 'okänt')}`);
    const expiresIn = Number(body.expires_in ?? 3600);
    return {
      accessToken: String(body.access_token),
      refreshToken: String(body.refresh_token),
      scope: String(body.scope ?? ''),
      expiresAt: new Date(Date.now() + expiresIn * 1000),
    };
  }
}
