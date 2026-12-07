import { withClients, type Db } from '../db/pool.js';
import type { TokenCipher } from './crypto.js';
import type { TokenProvider } from './http.js';
import type { FortnoxOAuth, TokenSet } from './oauth.js';

const MARGIN_MS = 60_000;

/** Sparar en ny koppling efter att klienten godkänt appen i Fortnox. */
export async function saveConnection(db: Db, cipher: TokenCipher, clientId: string, t: TokenSet) {
  await withClients(db, [clientId], (tx) =>
    tx.query(
      `INSERT INTO ledger_connections (client_id, provider, access_token_enc, refresh_token_enc, access_expires_at, scopes)
       VALUES ($1, 'fortnox', $2, $3, $4, $5)
       ON CONFLICT (client_id) DO UPDATE SET access_token_enc = $2, refresh_token_enc = $3, access_expires_at = $4, scopes = $5, updated_at = now()`,
      [clientId, cipher.encrypt(t.accessToken), cipher.encrypt(t.refreshToken), t.expiresAt, t.scope],
    ),
  );
}

/**
 * Token för ett klientbolag. Förnyelse sker under radlås, eftersom Fortnox
 * refresh-token troligen bara kan användas en gång (VERIFIERA). Två processer
 * som förnyar samtidigt skulle annars göra kopplingen ogiltig.
 */
export class DbTokenProvider implements TokenProvider {
  constructor(private db: Db, private cipher: TokenCipher, private oauth: FortnoxOAuth, private clientId: string) {}

  async get(): Promise<string> {
    const row = await withClients(this.db, [this.clientId], async (tx) => {
      const r = await tx.query('SELECT access_token_enc, access_expires_at FROM ledger_connections WHERE client_id = $1', [this.clientId]);
      return r.rows[0];
    });
    if (!row) throw new Error('Klienten är inte kopplad till Fortnox');
    if (row.access_token_enc && new Date(row.access_expires_at).getTime() - Date.now() > MARGIN_MS) {
      return this.cipher.decrypt(row.access_token_enc);
    }
    return this.refresh(false);
  }

  async refresh(force = true): Promise<string> {
    return withClients(this.db, [this.clientId], async (tx) => {
      const r = await tx.query(
        'SELECT access_token_enc, refresh_token_enc, access_expires_at, updated_at FROM ledger_connections WHERE client_id = $1 FOR UPDATE',
        [this.clientId],
      );
      const row = r.rows[0];
      if (!row?.refresh_token_enc) throw new Error('Klienten är inte kopplad till Fortnox');
      // Någon annan kan ha förnyat medan vi väntade på låset.
      const fresh = new Date(row.access_expires_at).getTime() - Date.now() > MARGIN_MS;
      const justUpdated = Date.now() - new Date(row.updated_at).getTime() < 10_000;
      if (fresh && (!force || justUpdated)) return this.cipher.decrypt(row.access_token_enc);
      const t = await this.oauth.refresh(this.cipher.decrypt(row.refresh_token_enc));
      await tx.query(
        'UPDATE ledger_connections SET access_token_enc = $2, refresh_token_enc = $3, access_expires_at = $4, scopes = $5, updated_at = now() WHERE client_id = $1',
        [this.clientId, this.cipher.encrypt(t.accessToken), this.cipher.encrypt(t.refreshToken), t.expiresAt, t.scope],
      );
      return t.accessToken;
    });
  }
}
