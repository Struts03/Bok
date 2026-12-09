# Driftsätta Bok för ett eget bolag

Den här guiden tar dig från koden till automatisk bokföring av ditt eget bolag. Gå steg för steg och låt varje steg gå en tid innan nästa.

## 1. Var den ska köras

Appen är en process (API, webb, tolkning och utkorg) och Postgres. Den behöver:

- en server i EU med Docker,
- en beständig disk för originalunderlagen och databasen,
- https, eftersom Fortnox kräver det för inloggningen och sessionskakan bara skickas över https.

**Enklast:** en liten VPS i Sverige eller EU (2 GB minne räcker), Docker Compose från det här repot och Caddy framför för https. För Hetzner finns en färdig installation, se nedan. Du kan också köra i en containertjänst med EU-region, t.ex. Fly.io i Stockholm. Då behöver du en hanterad Postgres och en beständig volym för `/data/documents`. Vercel passar inte, eftersom utkorgen och tolkningen körs i bakgrunden hela tiden.

### Hetzner på tio minuter

1. I Hetzner Cloud Console: **Add Server**. Välj plats i EU (Helsingfors, Falkenstein eller Nürnberg), **Ubuntu 24.04** och den minsta delade x86-servern (2 vCPU, 4 GB). Lägg gärna till din SSH-nyckel.
2. Under **Cloud config**: klistra in hela [`deploy/hetzner/cloud-config.yaml`](deploy/hetzner/cloud-config.yaml). Vill du ha egen domän direkt, skriv den på raden `BOK_DOMAIN=` och peka en A-post på serverns IP. Annars får du `<ip-med-streck>.sslip.io`, som fungerar utan DNS.
3. Slå gärna på **Backups** för servern (Hetzner tar en kopia av hela disken varje dag).
4. Skapa servern och vänta fem minuter. Installationen loggas i `/var/log/bok-install.log`.
5. Logga in på servern (SSH eller **Console** i Hetzner) och kör:

```bash
bok status
bok fortnox
bok bolag --bolag "Mitt Bolag AB" --orgnr 559xxx-xxxx --namn "Ditt Namn" --epost du@exempel.se --gräns 0
```

`bok fortnox` frågar efter Client ID och Client Secret och skriver ut redirect-URI:n som ska stå i Fortnox-appen. Hemligheten visas inte när du skriver och hamnar bara i `/opt/bok/backend/.env` på servern. `bok hjälp` visar resten: logg, backup, återställning, byte av domän och uppdatering.

Installationen ([`deploy/hetzner/install.sh`](deploy/hetzner/install.sh)) gör det som står i steg 2 nedan åt dig: Docker, brandvägg (bara ssh, http och https), `.env` med slumpade lösenord, Caddy med certifikat från Let's Encrypt och backup varje natt till `/var/backups/bok` (databas, underlag och `.env`, sparas 14 dagar). Kopiera backuperna någon annanstans också, t.ex. till en Hetzner Storage Box, eftersom de annars ligger på samma disk.

## 2. Starta

```bash
cd backend
cp .env.example .env
```

Fyll i `.env`:

| Variabel | Värde |
|---|---|
| `DOMAIN` | Serverns domän, t.ex. `bok.dindoman.se`. Caddy hämtar certifikat för den. |
| `POSTGRES_PASSWORD`, `APP_OWNER_PASSWORD`, `APP_USER_PASSWORD` | Långa slumpade värden, t.ex. `openssl rand -hex 24`. Skapas när databasen startar första gången. |
| `TOKEN_ENC_KEY` | `openssl rand -base64 32`. Krypterar Fortnox-token. Byt den inte senare, annars måste Fortnox kopplas om. |
| `FORTNOX_CLIENT_ID`, `FORTNOX_CLIENT_SECRET` | Från din app i Fortnox utvecklarportal. |
| `FORTNOX_REDIRECT_URI` | `https://<din-domän>/oauth/fortnox/callback`. Samma adress ska stå i Fortnox-appen. |
| `FORTNOX_SERVICE_ACCOUNT` | `1` för att koppla som servicekonto (rekommenderas: kopplingen hänger inte på en viss användare). Slå först på servicekonto för appen i utvecklarportalen. Tomt för vanlig användare. |
| `LEDGER` | Tom. `memory` bara för demo. |
| `SECURE_COOKIES` | `1` (standard). |
| `LLM_PROVIDER`, `ANTHROPIC_API_KEY` | Se steg 5. Tomt till att börja med. |

```bash
docker compose --profile https up -d --build
```

Med profilen `https` startar Caddy framför appen och hämtar certifikat för `DOMAIN` i `.env`. Utan profilen körs bara databasen och appen, på `http://localhost:3000`. Appen lyssnar bara på maskinen själv.

Databasens roller skapas av `deploy/init-roles.sh`, och migreringarna körs när appen startar (`MIGRATE_ON_START=1`). Appen kör migreringarna som `app_owner`. Själva arbetet görs som `app_user`, och där gäller radnivåsäkerheten.


## 3. Lägg upp ditt bolag

```bash
docker compose exec app npx tsx src/scripts/setup.ts --bolag "Mitt Bolag AB" --orgnr 559xxx-xxxx --namn "Ditt Namn" --epost du@exempel.se --gräns 0
```

Kommandot skapar byrån, bolaget och din användare. Lösenordet skrivs ut en gång, eller tas från `SETUP_PASSWORD` om den är satt. Bolaget startar i **ensamläge**: du får själv godkänna dina regler som automatiska, men först när tre underlag från leverantören har bokförts för hand på samma konto. `--gräns` är högsta belopp i kronor som får bokföras automatiskt. `0` betyder att allt granskas.

Logga in och klicka **Koppla Fortnox** på bolagets sida. Ställ sedan in kvitton under **Inställningar**:

- konto för företagskortet (1930 om kortet dras från företagskontot),
- konto för utlägg (oftast 2893),
- verifikationsserie.

## 4. Verifiera mot Fortnox

Kopplingen är kontrollerad mot Fortnox API-dokumentation men inte provad mot ett riktigt bolag. Ställ först in appen i utvecklarportalen:

- Redirect-URI: samma som `FORTNOX_REDIRECT_URI`.
- Scopes: `bookkeeping`, `supplierinvoice`, `supplier`, `payment`, `inbox`, `connectfile`, `settings`, `companyinformation`, `invoice` (kundfakturor, bara läsning). Läggs ett scope till i efterhand: bocka i det i utvecklarportalen först, och tryck sedan **Koppla om Fortnox** i Bok.
- Servicekonto påslaget, om du använder `FORTNOX_SERVICE_ACCOUNT=1`.
- I bolaget: ett betalsätt (t.ex. BG) som bokför på bankkontot, under Inställningar, Bokföring, Betalsätt.

Prova sedan i ett testbolag hos Fortnox innan ditt riktiga bolag kopplas:

1. Koppla, vänta mer än en timme och bokför något. Token har då gått ut och ska förnyas utan att du kopplar om.
2. Bokför en faktura och ett kvitto. Kontrollera i Fortnox:
   - att verifikationen balanserar,
   - att momsen hamnar på 2641,
   - att filen sitter på verifikationen.
3. Stoppa appen mitt i en bokning (`docker compose stop app`) och starta igen. Bokningen ska hittas via vårt id och inte skapas två gånger.
4. Lås en period i Fortnox och bokför ett underlag i den. Det ska stoppas, inte bokas.
5. Öppna **Avstämning** och tryck **Hämta bokföringen**. Jämför sedan med Fortnox: antalet verifikationer i räkenskapsåret, saldot på 1930 och balansräkningen. Saknas ingående balanser (Fortnox fält `BalanceBroughtForward`, markerat `VERIFIERA`) varnar Bok för det.
6. Bokslutet: öppna **Bokslut** för ett år som redan är avslutat i Fortnox. Det ska stå att bokslutet redan är gjort. Prova att bokföra ett bokslut först i ett testbolag, och kontrollera att Fortnox har kontot för årets periodiseringsfond (BAS 2126 för 2026, markerat `VERIFIERA`).
7. Årsredovisningen: öppna **Årsredovisning** för förra året och jämför resultat- och balansräkningen med Fortnox rapporter för samma år. Kontrollera att kontona har SRU-koder i Fortnox kontoplan och att punktnumren i INK2S stämmer med årets blankett (markerat `VERIFIERA` i `src/domain/annual.ts`).
8. Lön eller utdelning: kontrollera inkomstbasbeloppen och 3:12-reglerna i `src/domain/owner.ts` mot Skatteverket (sidan om gränsbelopp och Belopp och procent för året), och fyll i ditt sparade utdelningsutrymme från senaste K10 under **Dina uppgifter**.
9. Skattekonto: klistra in transaktionerna från Skatteverkets e-tjänst under **Skattekonto** och kontrollera att Bok läser rätt antal rader och rätt saldo. Konteringen följer texterna Skatteverket använder; rader Bok inte känner igen bokförs för hand.
10. Lön: kontrollera avgiftssatserna och rutnumren i arbetsgivardeklarationen (`FEE` och `AGI_FIELDS` i `src/domain/payroll.ts`) mot Skatteverket för året, och skatteavdraget för varje anställd mot skattetabellen.
11. Inbetalningar från kunder: kräver Kundfaktura i Fortnox och ett betalsätt som bokför på bankkontot. Kontrollera första gången att inbetalningen syns på fakturan i Fortnox och att 1510 minskar. Använder du Fortnox egen bankkoppling som prickar av fakturor, låt bara en av dem göra det.
12. Bankens saldo: läs in kontoutdraget med saldokolumnen (Swedbanks "Bokfört saldo", annars "Saldo") eller som camt.053, och kontrollera att saldot på sidan Bank är detsamma som i internetbanken.
13. Översikt: kontrollera tidsgränserna för årsredovisning och inkomstdeklaration 2 i `src/domain/deadlines.ts` mot Bolagsverket och Skatteverket.
14. Fortnox inkorg: tryck **Hämta från Fortnox nu** under Underlag och kontrollera att det som ligger i Fortnox inkorg kommer in. Kommer inget från en mapp där det finns filer, jämför mappens id och namn med `INBOX_FOLDER_IDS` och `INBOX_FOLDER_NAMES` i `src/fortnox/adapter.ts` (markerat `VERIFIERA`). När Bok bokfört ett sådant underlag ska filen ha försvunnit ur inkorgen och synas på fakturan eller verifikationen i Fortnox.
15. Leverantörsreskontran: under **Avstämning** ska kontrollen av 2440 mot obetalda leverantörsfakturor stämma. Gör den inte det finns troligen en betalning som bokförts som verifikation utan att fakturan prickats av. Prova sedan **Koppla** på en utbetalning under **Bank** för en faktura som är registrerad direkt i Fortnox, och kontrollera att betalningen syns på fakturan i Fortnox.
16. Kalendern: tryck **Lägg till i kalendern** under Översikt på telefonen. Kontrollera att händelserna kommer in och att datumen stämmer med Skatteverkets och Bolagsverkets (moms, skattekontot och årsredovisning är markerade `VERIFIERA` i `src/domain/vat.ts`, `src/domain/taxaccount.ts` och `src/domain/deadlines.ts`). Länken byggs från adressen du använder, så öppna Bok via den riktiga adressen när du skapar den.
17. K10: öppna **K10** och jämför med din senaste K10. Fyll i sparat utdelningsutrymme under **Lön eller utdelning → Dina uppgifter**. Kontrollera uppställningen och rutnumren mot Skatteverkets blankett för 2026 när den finns; Bok använder beskrivningar, inte rutnummer.

## 5. Slå på LLM-tolkningen

Utan LLM får varje underlag en enda tolkningsmetod: textlagret för PDF:er, OCR (Tesseract, ingår i Docker-avbilden) för foton och inskannade PDF:er. Allt går då till granskning, men fälten är ifyllda. Med LLM jämförs två metoder, och ett underlag där båda är eniga kan bli automatiskt. Det gäller även fotade kvitton, så länge fotot är skarpt nog för att OCR och LLM ska läsa samma belopp. Foton i HEIC (iPhone) läses bara av LLM och går till granskning; ställ gärna in kameran på "Mest kompatibel" (JPEG).

Kör du utan Docker behöver servern `tesseract-ocr`, `tesseract-ocr-swe`, `poppler-utils` och `imagemagick`. Saknas de skrivs en varning ut vid start. `OCR=off` stänger av OCR.

```
LLM_PROVIDER=anthropic
ANTHROPIC_API_KEY=<nyckel från console.anthropic.com>
```

Starta om med `docker compose up -d`. Underlag som redan tolkats kan tolkas om från underlagets sida.

Gör två saker innan riktiga underlag skickas. Läs Anthropics villkor för personuppgiftsbiträden. Bestäm också var data får behandlas, eftersom kvitton kan innehålla namn.

## 6. Läs in banken

Under **Bank** läser du in kontoutdraget från internetbanken, helst som camt.053 (ISO 20022), annars CSV. Gör det varje vecka, eller oftare. Överlappande perioder går bra, eftersom samma rad aldrig läses in två gånger.

- Betalningar av bokförda fakturor registreras i Fortnox.
- Kortköp kopplas till sina kvitton.
- Har bolaget ett kreditkort: lägg upp det under **Inställningar → Kort** med skuldkonto (t.ex. 2890) och texten som står på företagskontot när fakturan betalas. Läs in kortets utdrag på kortets flik under Bank.
- Saknas ett kvitto får du (som kund) en fråga efter fem dagar.
- När du bokför en avgift eller ränta för hand föreslås en bankregel. När tre rader bokförts likadant kan du godkänna den i ensamläge, och sedan sköts de själva.

Har du redan bankkopplingen i Fortnox påslagen, stäng av dess automatiska avstämning för samma konto eller låt bli att läsa in banken här. Annars kan en betalning registreras på två ställen.

## 7. Underlag via e-post

Varje bolag får en egen adress, t.ex. `mittbolagab-3f9a1c7b@kvitton.dindoman.se`. Leverantörer kan skicka fakturor dit och du kan vidarebefordra kvitton. Enklast är Cloudflare Email Routing, som är gratis och tar emot mejl för en domän eller underdomän du har hos Cloudflare.

1. Skapa en hemlighet: `openssl rand -hex 24`. Lägg i `.env`:
   ```
   INBOUND_EMAIL_DOMAIN=kvitton.dindoman.se
   INBOUND_EMAIL_SECRET=<hemligheten>
   ```
   Starta om med `docker compose up -d`.
2. I Cloudflare: **Email → Email Routing**, slå på det för domänen. Cloudflare lägger till MX-posterna.
3. Skapa en Worker med innehållet i `deploy/email-worker.js`. Under Worker-inställningarna:
   - `BOK_URL`: `https://bok.dindoman.se`
   - `BOK_SECRET`: hemligheten, som en hemlig variabel
   - `FALLBACK` (valfri): din vanliga e-post, verifierad i Email Routing. Mejl hamnar där om Bok inte svarar, så att inget försvinner.
4. Under **Routing rules**: lägg en catch-all-regel för domänen med åtgärden **Send to a Worker** och välj din Worker.
5. Adressen står under **Inställningar → Underlag via e-post**. Skicka ett mejl med en PDF dit. Det ska synas i listan inom någon minut och tolkas som vanligt.

En annan mottagningstjänst fungerar också, om den kan skicka det råa mejlet till `POST /inbound/email` med rubrikerna som i `deploy/email-worker.js`.

Mejl utan bilaga men med ett digitalt kvitto i texten sparas som PDF och tolkas. Fakturor som bara är en länk ("logga in för att se din faktura") går inte att hämta automatiskt; ladda ner och släpp dem i fönstret i stället. Byt adress under Inställningar om den börjar få skräppost.

## 8. Från skuggläge till automatik

Börja med att låta Bok lära sig av Fortnox: **Leverantörer och regler**, **Läs historiken**. Granska förslagen och tryck **Godkänn N regler som automatiska**. Återkommande leverantörer har då regler från första dagen, och skuggläget behöver bara täcka nya leverantörer.

| Fas | Inställning | Vad du gör |
|---|---|---|
| Skuggläge, 2–4 veckor | `--gräns 0` | Ladda upp allt. Godkänn eller rätta varje förslag. **Utfall** visar hur ofta förslaget var rätt. |
| Låg gräns | Gräns 500–1 000 kr | Godkänn regler för återkommande leverantörer (abonnemang, telefon, programvara). Titta igenom det som bokförts automatiskt varje vecka och markera fel med **Bokades fel**; leverantörens regel går då tillbaka till förslag. |
| Höj | Gräns efter utfall | Höj när ingenting automatiskt har behövt rättas på en månad. **Utfall** föreslår en gräns när förslagen över den nuvarande varit rätt. |

Gränsen ändras under **Inställningar** och varje ändring loggas med värdet före och efter. Oavsett gräns går de här till granskning:

- representation (6071/6072),
- nya bankgiron,
- möjliga dubbletter,
- negativa kvitton,
- osäker tolkning.

## 9. Säkerhetskopior och drift

- **Databasen:** `docker compose exec db pg_dump -U postgres bokforing > backup.sql` varje natt, och kopian sparas utanför servern.
- **Underlagen:** volymen `documents` (`/data/documents`). Säkerhetskopiera den på samma sätt. Originalen ska sparas i sju år enligt bokföringslagen. Lokal disk har inget objektlås, så det här ska bytas mot objektlagring med lås innan andra bolag än ditt eget läggs in.
- **Hälsa:** `GET /health` svarar `{"ok":true}`. Containern har en healthcheck.
- **Uppdatering:** `git pull && docker compose up -d --build`. Migreringarna körs vid start.

## Kvar innan andra bolag än ditt eget

Se "Måste göras innan riktiga klientdata" i `README.md`:

- tvåfaktorsinloggning,
- objektlagring med lås,
- nyckel i KMS,
- mätning av tolkningen,
- avtal med LLM-leverantören.
