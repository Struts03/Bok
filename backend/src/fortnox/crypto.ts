import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Kryptering av Fortnox-token i databasen (AES-256-GCM).
 * I produktion ersätts nyckeln av en nyckel i KMS, gärna en per klient.
 */
export class TokenCipher {
  private key: Buffer;

  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) throw new Error('TOKEN_ENC_KEY måste vara 32 byte i base64');
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
  }

  decrypt(enc: string): string {
    const [v, iv, tag, data] = enc.split('.');
    if (v !== 'v1' || !iv || !tag || !data) throw new Error('Okänt tokenformat');
    const d = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  }
}
