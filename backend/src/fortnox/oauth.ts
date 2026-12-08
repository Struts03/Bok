import { createHash, createHmac } from 'node:crypto';
import { FORTNOX } from './endpoints.js';

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Hemlighet som PKCE-verifieraren härleds ur, så att den inte behöver sparas mellan anropen. */
  pkceSecret?: string;
  /** Koppla som servicekonto (account_type=service). Måste vara påslaget för appen i utvecklarportalen. */
  serviceAccount?: boolean;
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
 * Enligt Fortnox guide (Get Authorization-Code, Get Access-Token): Basic-autentisering
 * med client id och secret, access_type=offline för refresh-token, token i 3 600 sekunder.
 * PKCE (S256) skickas alltid: Fortnox kräver det om det är påslaget för appen, och
 * godtar det annars.
 */
export class FortnoxOAuth {
  constructor(private cfg: OAuthConfig, private http: typeof fetch = fetch) {}

  /** state ska vara slumpmässigt och knutet till klient och användare (skydd mot CSRF). */
  /** Verifieraren är en HMAC av state: samma state ger samma verifierare vid callback. */
  private verifier(state: string) {
    return createHmac('sha256', this.cfg.pkceSecret ?? this.cfg.clientSecret).update(`pkce:${state}`).digest('base64url');
  }

  authorizeUrl(state: string): string {
    const u = new URL(FORTNOX.authorizeUrl);
    u.searchParams.set('client_id', this.cfg.clientId);
    u.searchParams.set('redirect_uri', this.cfg.redirectUri);
    u.searchParams.set('scope', FORTNOX.scopes.join(' '));
    u.searchParams.set('state', state);
    u.searchParams.set('access_type', 'offline');
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('code_challenge', createHash('sha256').update(this.verifier(state)).digest('base64url'));
    u.searchParams.set('code_challenge_method', 'S256');
    if (this.cfg.serviceAccount) u.searchParams.set('account_type', 'service');
    return u.toString();
  }

  /** state är samma som i authorizeUrl: verifieraren räknas fram ur det. */
  exchangeCode(code: string, state: string): Promise<TokenSet> {
    return this.token({ grant_type: 'authorization_code', code, redirect_uri: this.cfg.redirectUri, code_verifier: this.verifier(state) });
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
