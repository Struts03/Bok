import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface DocumentStore {
  /** Sparar originalbytes oförändrade. Samma innehåll ger samma nyckel. */
  put(clientId: string, bytes: Buffer): Promise<{ key: string; sha256: string }>;
  get(key: string): Promise<Buffer>;
}

export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * Lokal lagring för utveckling. I produktion: objektlagring i EU med objektlås
 * (WORM) och lagringstid på minst 7 år.
 */
export class LocalDocumentStore implements DocumentStore {
  constructor(private root: string) {}

  async put(clientId: string, bytes: Buffer) {
    const hash = sha256(bytes);
    const key = `${clientId}/${hash.slice(0, 2)}/${hash}`;
    const path = join(this.root, key);
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(path, bytes, { flag: 'wx' });
      await chmod(path, 0o444);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    return { key, sha256: hash };
  }

  get(key: string) {
    if (key.includes('..')) throw new Error('Ogiltig nyckel');
    return readFile(join(this.root, key));
  }
}
