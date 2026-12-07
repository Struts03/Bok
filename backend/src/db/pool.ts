import pg from 'pg';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(url: string): Db {
  return new pg.Pool({ connectionString: url, max: 10 });
}

/**
 * Kör fn i en transaktion där RLS släpper igenom exakt de angivna klienterna.
 * All åtkomst till klientdata ska gå via den här funktionen.
 */
export async function withClients<T>(db: Db, clientIds: string[], fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    await tx.query("SELECT set_config('app.client_ids', $1, true)", [clientIds.join(',')]);
    const result = await fn(tx);
    await tx.query('COMMIT');
    return result;
  } catch (e) {
    await tx.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    tx.release();
  }
}

/** Klienter användaren arbetar med som konsult. Kundroller räknas inte: en kund når aldrig byråns vyer. */
export async function clientIdsForUser(db: Db, userId: string): Promise<string[]> {
  const r = await db.query("SELECT client_id FROM assignments WHERE user_id = $1 AND role <> 'kund'", [userId]);
  return r.rows.map((x) => x.client_id as string);
}

/** Bolag där användaren är kund (sin egen sida: ladda upp och svara på frågor). */
export async function customerClientIds(db: Db, userId: string): Promise<string[]> {
  const r = await db.query("SELECT client_id FROM assignments WHERE user_id = $1 AND role = 'kund'", [userId]);
  return r.rows.map((x) => x.client_id as string);
}

export async function audit(tx: Tx, e: { clientId: string; actor: string; entity: string; entityId: string; action: string; data?: unknown }) {
  await tx.query(
    'INSERT INTO audit_events (client_id, actor, entity, entity_id, action, data) VALUES ($1,$2,$3,$4,$5,$6)',
    [e.clientId, e.actor, e.entity, e.entityId, e.action, e.data === undefined ? null : JSON.stringify(e.data)],
  );
}
