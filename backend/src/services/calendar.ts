/**
 * Kalenderprenumerationen: en hemlig länk per bolag som telefonens kalender hämtar själv.
 * Innehåller de återkommande tidsgränserna och det som står på Översikt med en sista dag.
 */
import { createHash, randomBytes } from 'node:crypto';
import { withClients, type Db } from '../db/pool.js';
import { recurringDeadlines, toIcs, type CalendarEvent } from '../domain/calendar.js';
import type { VatPeriodKind } from '../domain/vat.js';
import type { LedgerPort } from '../ledger/port.js';
import { monthOverview } from './overview.js';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export async function calendarStatus(db: Db, clientId: string) {
  return withClients(db, [clientId], async (tx) => {
    const r = (await tx.query('SELECT created_at, created_by, last_fetched_at FROM calendar_feeds WHERE client_id = $1 AND revoked_at IS NULL', [clientId])).rows[0];
    return r ? { active: true, createdAt: r.created_at, createdBy: r.created_by, lastFetchedAt: r.last_fetched_at } : { active: false };
  });
}

/** Ny länk. En tidigare länk slutar fungera. Nyckeln visas bara nu. */
export async function createCalendarFeed(db: Db, clientId: string, actor: string) {
  const token = randomBytes(24).toString('base64url');
  await withClients(db, [clientId], async (tx) => {
    await tx.query('UPDATE calendar_feeds SET revoked_at = now() WHERE client_id = $1 AND revoked_at IS NULL', [clientId]);
    await tx.query('INSERT INTO calendar_feeds (client_id, token_hash, created_by) VALUES ($1,$2,$3)', [clientId, hash(token), actor]);
  });
  return { token };
}

export async function revokeCalendarFeed(db: Db, clientId: string) {
  await withClients(db, [clientId], (tx) => tx.query('UPDATE calendar_feeds SET revoked_at = now() WHERE client_id = $1 AND revoked_at IS NULL', [clientId]));
}

/** Bolaget för en nyckel, eller null. */
export async function calendarClient(db: Db, token: string): Promise<string | null> {
  if (!/^[\w-]{20,64}$/.test(token)) return null;
  return ((await db.query('SELECT calendar_feed_client($1) AS id', [hash(token)])).rows[0]?.id as string | null) ?? null;
}

export async function calendarEvents(db: Db, ledger: LedgerPort, clientId: string, today: string): Promise<{ name: string; events: CalendarEvent[] }> {
  const info = await withClients(db, [clientId], async (tx) => {
    const c = (await tx.query('SELECT name, vat_period FROM clients WHERE id = $1', [clientId])).rows[0];
    const employees = (await tx.query('SELECT count(*)::int AS n FROM employees WHERE active')).rows[0].n as number;
    const ends = (await tx.query("SELECT to_char(to_date,'YYYY-MM-DD') AS e FROM ledger_years ORDER BY to_date DESC LIMIT 2")).rows.map((r) => r.e as string);
    return { name: c.name as string, vatKind: c.vat_period as VatPeriodKind, employees, ends };
  });
  // Utan kopia av bokföringen: kalenderår.
  const y = Number(today.slice(0, 4));
  const yearEnds = info.ends.length ? info.ends : [`${y - 1}-12-31`, `${y}-12-31`];
  const events = recurringDeadlines({ today, clientId, vatKind: info.vatKind, hasEmployees: info.employees > 0, yearEnds });

  // Det som står på Översikt med en sista dag och som inte redan finns ovan. Försenat läggs på i dag.
  const ov = await monthOverview(db, ledger, clientId, today).catch(() => null);
  const taken = new Set(events.map((e) => `${e.href?.split('/').slice(0, 4).join('/')}|${e.date}`));
  for (const t of ov?.tasks ?? []) {
    if (!t.due || (t.level !== 'fail' && t.level !== 'todo')) continue;
    const late = t.due < today;
    if (taken.has(`${t.href.split('/').slice(0, 4).join('/')}|${t.due}`) && !late) continue;
    const uid = `uppgift-${createHash('sha1').update(`${t.area}|${t.title}`).digest('hex').slice(0, 16)}`;
    events.push({ uid, date: late ? today : t.due, title: late ? `Försenat: ${t.title}` : t.title, detail: t.detail, href: t.href, remindDays: 2 });
  }
  return { name: `Bok: ${info.name}`, events: events.sort((a, b) => a.date.localeCompare(b.date)) };
}

export async function calendarIcs(db: Db, ledger: LedgerPort, clientId: string, baseUrl: string, now = new Date()) {
  const { name, events } = await calendarEvents(db, ledger, clientId, now.toISOString().slice(0, 10));
  return toIcs(events, { name, baseUrl, now });
}
