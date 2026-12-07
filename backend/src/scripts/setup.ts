/**
 * Lägger upp ett eget bolag: byrå, bolag och en ägare som sköter bokföringen själv (ensamläge).
 *
 *   npm run setup -- --bolag "Mitt Bolag AB" --orgnr 559xxx-xxxx --namn "För Efternamn" --epost du@exempel.se
 *
 * Körs som databasens ägare (DATABASE_URL_OWNER), efter migreringarna. Lösenordet tas från
 * SETUP_PASSWORD om det finns, annars skapas ett starkt lösenord som skrivs ut en gång.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { hashPassword } from '../auth/passwords.js';
import { migrate } from '../db/migrate.js';
import { normOrgnr, orgnrValid } from '../extraction/swedish.js';

const { values: a } = parseArgs({
  options: {
    bolag: { type: 'string' }, orgnr: { type: 'string' }, namn: { type: 'string' }, epost: { type: 'string' },
    byra: { type: 'string' }, gräns: { type: 'string' },
  },
});
const usage = 'Användning: npm run setup -- --bolag "Mitt Bolag AB" --orgnr 559xxx-xxxx --namn "För Efternamn" --epost du@exempel.se';
if (!a.bolag || !a.orgnr || !a.namn || !a.epost) throw new Error(usage);
const orgnr = normOrgnr(a.orgnr);
if (!orgnr || !orgnrValid(orgnr)) throw new Error(`Org.nr ${a.orgnr} ser inte rätt ut (kontrollsiffran stämmer inte)`);
const email = a.epost.trim().toLowerCase();
const limitKr = Number(a.gräns ?? 2000);
if (!Number.isFinite(limitKr) || limitKr < 0) throw new Error('--gräns är högsta belopp i kronor för automatik');

const OWNER = process.env.DATABASE_URL_OWNER;
if (!OWNER) throw new Error('Sätt DATABASE_URL_OWNER');
const ran = await migrate(OWNER);
if (ran.length) console.log(`Körde migreringar: ${ran.join(', ')}`);

const generated = !process.env.SETUP_PASSWORD;
const password = process.env.SETUP_PASSWORD ?? randomBytes(12).toString('base64url');
const hash = await hashPassword(password);

const db = new pg.Client({ connectionString: OWNER });
await db.connect();
try {
  await db.query('BEGIN');
  if ((await db.query('SELECT 1 FROM users WHERE lower(email) = $1', [email])).rowCount) throw new Error(`Användaren ${email} finns redan`);
  const firm = (await db.query('INSERT INTO firms (name) VALUES ($1) RETURNING id', [a.byra ?? a.bolag])).rows[0].id;
  // Startar försiktigt: låg gräns för automatik och ensamläge. Ändras under Inställningar.
  // Radnivåsäkerheten gäller även ägaren: avgränsa transaktionen till det nya bolaget, som appen gör.
  const client = randomUUID();
  await db.query("SELECT set_config('app.client_ids', $1, true)", [client]);
  await db.query(
    'INSERT INTO clients (id, firm_id, name, orgnr, auto_limit_ore, solo_mode) VALUES ($1,$2,$3,$4,$5,true)',
    [client, firm, a.bolag, orgnr, Math.round(limitKr * 100)],
  );
  const user = (await db.query('INSERT INTO users (firm_id, name, email, password_hash) VALUES ($1,$2,$3,$4) RETURNING id', [firm, a.namn, email, hash])).rows[0].id;
  // Ägaren är både den som granskar och den som laddar upp: konsultroll på sitt eget bolag räcker.
  await db.query("INSERT INTO assignments (user_id, client_id, role) VALUES ($1,$2,'admin')", [user, client]);
  await db.query(
    "INSERT INTO audit_events (client_id, actor, entity, entity_id, action, data) VALUES ($1,'setup','client',$2,'created',$3)",
    [client, client, JSON.stringify({ name: a.bolag, orgnr, owner: email, soloMode: true, autoLimitKr: limitKr })],
  );
  await db.query('COMMIT');
  console.log(`\nKlart: ${a.bolag} (${orgnr}) i ensamläge, automatik upp till ${limitKr} kr.`);
  console.log(`Logga in som ${email}${generated ? ` med lösenordet ${password}\nSpara det nu. Det visas inte igen.` : ' med lösenordet i SETUP_PASSWORD.'}`);
  console.log('Koppla sedan Fortnox från bolagets sida (knappen "Koppla Fortnox").');
} catch (e) {
  await db.query('ROLLBACK');
  throw e;
} finally {
  await db.end();
}
