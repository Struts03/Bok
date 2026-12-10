# Bok – sammanfattning av allt som är byggt

Den här filen beskriver systemet Bok: vad det gör, hur det är byggt, vad som är klart, vad som inte är kontrollerat och vad som återstår. Den är skriven för att ges till en annan AI-assistent eller utvecklare som ska förstå projektet utan att läsa koden.

Uppdaterad 9 december 2026, efter första steget mot månadsstängning.

---

## 1. Syfte

Bok är automatisk bokföring för ett svenskt, momsregistrerat aktiebolag som har sin bokföring i **Fortnox**. Målet är att Bok ska ersätta redovisningskonsulten som arbetar i Fortnox: ta emot underlag, kontera och bokföra, stämma av bank och skattekonto, hålla koll på moms, lön och tidsgränser, och göra bokslut, årsredovisning och underlag till deklarationerna.

Grundprincipen: **hellre stoppa och fråga än gissa.** Det som inte är säkert går till granskning hos en människa eller som en fråga till kunden. Bok bokför aldrig något två gånger.

Systemet var först tänkt för en redovisningsbyrå med flera klienter, och det stöds fortfarande (konsulter, klienter, kundapp). I praktiken körs det nu för ägarens eget bolag i **ensamläge**, där ägaren själv godkänner.

---

## 2. Status i korthet

- Körs i produktion på en egen server (Hetzner, Docker Compose, Postgres), kopplad till ägarens riktiga Fortnox.
- 240 automatiska tester, alla gröna, alla med syntetisk data.
- Det mesta är provat i en demo med påhittad data. Mot riktig Fortnox-data är hittills främst avstämningen provad.
- Regler som jag inte har kunnat kontrollera mot Skatteverket, Bolagsverket eller Fortnox är markerade `VERIFIERA` i koden (se avsnitt 9).
- Bok lämnar inte in något till myndigheter. Moms, arbetsgivardeklaration, årsredovisning, INK2 och K10 lämnas av ägaren själv, med Boks siffror.

---

## 3. Teknik

| Del | Val |
|---|---|
| Språk | TypeScript (ESM), Node 22 |
| Webbserver | Fastify 5 |
| Databas | Postgres 16 med radnivåsäkerhet (RLS) per klient |
| Validering | zod |
| Tester | vitest |
| Gränssnitt | Vanlig JavaScript utan byggsteg (`web/app.js`, `web/app.css`), en sida med hash-routing |
| Tolkning | pdfjs (textlager), Tesseract + ImageMagick (OCR för foton), Claude via Anthropic API (LLM-steg) |
| Drift | Docker Compose, ett kommandoradsverktyg `bok` på servern (`bok uppdatera`, `bok status`, `bok fortnox`, `bok anthropic`) |
| Kalender | iCalendar-prenumeration (`.ics`) |

### Mappar

| Mapp | Innehåll |
|---|---|
| `backend/src/domain/` | Ren affärslogik utan databas: belopp i öre, beslutstabell, verifikationer, moms, avstämning, bokslut, årsredovisning, 3:12/K10, lön, skattekonto, tidsgränser, kalender |
| `backend/src/services/` | Tjänster som läser och skriver databasen och anropar huvudboken |
| `backend/src/fortnox/` | OAuth, krypterade token, rate limit (25 anrop per 5 s), HTTP-klient, adapter mot Fortnox API |
| `backend/src/ledger/` | `port.ts` är gränssnittet mot huvudboken. Fortnox är implementationen i drift, och det finns en huvudbok i minnet för demo och tester |
| `backend/src/outbox/` | Utkorgen som skickar bokningar till Fortnox utan dubbelbokning |
| `backend/src/extraction/` | Tolkning av PDF:er och foton |
| `backend/src/api/` | HTTP-API och servering av gränssnittet |
| `backend/src/db/migrations/` | 24 SQL-migreringar |
| `backend/web/` | Gränssnittet |
| `backend/test/` | Testerna |
| `prototyp/` | Tidig klickbar prototyp av gränssnittet |

### Viktiga tekniska principer

- **Alla belopp i öre som heltal.** Inga flyttal i pengaberäkningar.
- **RLS:** varje tabell har en policy så att en användare bara ser sina klienters rader. Bakgrundsjobb utan inloggad användare använder särskilda databasfunktioner.
- **Utkorgen:** varje skrivning till Fortnox går genom en tabell med statusen `planned → sending → created → booked`. Vid timeout blir raden `unknown`, och Bok söker i Fortnox efter sitt eget id innan något skickas igen. Innan en leverantörsfaktura, betalning eller inbetalning skapas letar Bok efter en befintlig.
- **Två oberoende metoder** krävs för att en faktura ska kunna bokas automatiskt (textlager/OCR och LLM ska vara överens, och värdet ska gå att hitta i dokumentet).
- **Fyraögonsprincipen** för regler: en regel blir automatisk först när någon annan godkänt den. I ensamläge får ägaren godkänna själv, men bara med beloppsgräns och tre handbokförda underlag som bevis.
- **Loggen går inte att ändra.**
- Ändrande anrop kräver rubriken `x-bok: 1` (skydd mot förfalskade anrop från andra webbplatser).

---

## 4. Gränssnittet

Menyn har tre sidor per bolag:

- **Att göra** – en lista, en sak i taget. Bankrader med Boks förslag (från bankregler, matchning mot fakturor och reskontror, eller hur bolaget brukar bokföra samma motpart enligt historiken i Fortnox) och knapparna Godkänn, Ändra, Koppla, Ladda upp kvitto och Bokförs inte. Är Bok säker på flera bankrader kan de godkännas på en gång. Därefter skrivningar till Fortnox att godkänna, kvitton och fakturor att godkänna, underlag som inte gick att läsa och kontrollerna som stoppar den senast avslutade månaden. Kontoutdrag (CSV, camt) och underlag (PDF, bild) dras in överst på sidan. Är listan tom är man klar.
- **Månaden** – en rad per månad i år, grön när den är redo för stängning, annars vad som stoppar. Klick leder till månadsstängningen med underlag för varje kontroll.
- **Inställningar** – stegen från Kom igång överst, sedan bolagets inställningar.

Övriga sidor (Översikt, Bank, Underlag, Moms, Skattekonto, Avstämning, Bokslut, Årsredovisning, Lön, Lön eller utdelning, K10, Leverantörer och regler, Kundens användare, Hur bra Bok gissar) finns kvar bakom **Alla sidor** längst ner i menyn. Valet sparas i webbläsaren. En användare med ett enda bolag hamnar direkt på bolagets Att göra.

Det finns också en **kundapp** för mobilen, där kunden fotar kvitton, laddar upp filer och svarar på frågor. Kunden ser aldrig kontering eller regler.

---

## 5. Funktioner

### 5.1 Underlag in
- Dra och släpp i webbläsaren, fota i kundappen, eller e-post till bolagets egen adress (via en Cloudflare Email Worker).
- **Fortnox inkorg:** det som skickas eller laddas upp till Fortnox inkorg hämtas till Bok var tionde minut, eller direkt med en knapp. När Bok bokför kopplas filen som redan ligger i inkorgen. Om någon hanterar filen direkt i Fortnox först stoppar Bok sitt underlag.
- Samma fil eller samma faktura blir aldrig två underlag.

### 5.2 Tolkning
1. Textlager ur PDF:en.
2. Svenska fältregler (fakturanummer, datum, belopp, moms, bankgiro, OCR, org.nr med kontrollsiffra).
3. OCR för foton och inskannade PDF:er.
4. LLM-steg (Claude) som ska citera ordagrant var varje värde står.
5. Avstämning mellan metoderna. Oenighet eller saknad källa leder till granskning.

LLM-steget föreslår också kostnadskonto för nya leverantörer, med motivering. Förslaget bokför aldrig något själv.

### 5.3 Beslut och bokföring
- Beslutstabell med utfallen: automatiskt, fråga kunden, konsult, blockera. Det strängaste vinner. AI-säkerhet räcker aldrig ensam.
- Leverantörsfakturor registreras i Fortnox. Kvitton bokförs som verifikation (kostnad + ingående moms 2641 mot företagskort 1930 eller utlägg 2893).
- **Regler per leverantör** med versioner, beloppsgräns och fyraögonsprincip. Bok föreslår en regel efter tre godkännanden på samma konto.
- **Lär av Fortnox:** läser 24 månaders historik (leverantörsfakturor och verifikationer) och föreslår regler.
- **Hur bra Bok gissar:** statistik över hur ofta förslagen stämde. En automatisk bokning kan markeras som fel, och då går regeln tillbaka till att bara föreslå.

### 5.4 Bank
- Kontoutdrag som camt.053 eller CSV (Swedbank, SEB, Handelsbanken, Nordea). Fortnox API har inga banktransaktioner, därför läses kontoutdraget in.
- Matchning:
  - utbetalning mot obetald leverantörsfaktura (även sådana som bara finns i Fortnox) → betalning registreras i Fortnox
  - inbetalning mot obetald kundfaktura → inbetalning registreras i Fortnox
  - kortköp mot kvitto
  - bankregler (t.ex. "AVGIFT" → 6570)
  - allt annat till en människa
- Kortköp utan kvitto ger en fråga till kunden efter fem dagar.
- Kreditkort med eget skuldkonto stöds.
- **Saldoavstämning:** bankens saldo jämförs med 1930 i bokföringen, och skillnaden delas upp i obokförda bankrader, bokningar som inte hämtats än och det som inte förklaras.

### 5.5 Kundfakturor
Läser obetalda och nyss betalda kundfakturor från Fortnox. Visar förfallet och kunder som betalar sent. Inbetalningar registreras via bankmatchningen.

### 5.6 Moms
- Perioder per månad, kvartal eller år, med deadlines.
- Kontrollista per period.
- Räknar momsdeklarationens rutor (05–62, 49) ur verifikationerna enligt BAS.
- Lämnar inte in och bokför inte momsomföringen.

### 5.7 Avstämning (månadsavstämning som en konsult gör)
Bok håller en egen kopia av huvudboken i Fortnox (kontoplan, ingående balanser, alla verifikationer för innevarande och två föregående år), uppdaterad två gånger om dygnet. Kontroller:
- varje verifikation går jämnt ut
- ingående balanser finns och går jämnt ut, och stämmer konto för konto med förra årets utgående saldo. Om inte förklarar Bok om det är förra årets resultat som saknas på 2099, eller vilka konton som skiljer och om det räcker att uppdatera de ingående balanserna
- momsen är förd till 2650 efter varje avslutad period (skiljer på gammal moms från ingående balans)
- bankkontot är inte negativt, och bankens saldo stämmer med 1930
- kundfordringar 1510 stämmer med kundreskontran
- leverantörsskulder 2440 stämmer med leverantörsreskontran
- skattekontot 1630 visas

Sidan visar också resultat hittills, ungefärlig bolagsskatt och en balansräkning där skillnaden i ingående balanser står på egen rad.

### 5.8 Skattekonto
Skatteverket har inget öppet API, så transaktionerna klistras in från e-tjänsten. Bok stämmer av mot 1630, föreslår kontering för det som saknas (räntor, moms, löneskatter, preliminärskatt), bokför valda rader, visar vad som dras härnäst och jämför preliminärskatt med beräknad bolagsskatt.

### 5.9 Lön och arbetsgivardeklaration
- Anställda, månadslön och skatteavdrag (belopp ur skattetabellen anges av användaren).
- Lönekörning bokförs som en verifikation (lön, arbetsgivaravgifter 7510/2731, skatt 2710, netto från banken).
- Arbetsgivaravgifter 31,42 %, med undantag för äldre.
- Underlag per månad till arbetsgivardeklarationen, med rutor och sista dag. Lämnas i Skatteverkets e-tjänst.
- Ingår inte: semester, förmåner, sjuklön.

### 5.10 Bokslut (K2)
- Avskrivningar (linjärt fem år för inventarier m.m.), periodiseringar, periodiseringsfond (högst 25 %, återföring efter sex år, schablonintäkt), bolagsskatt (20,6 % efter skattemässiga justeringar och underskott), årets resultat till 2099.
- Visar alla verifikationer innan något bokförs. Kan bara bokföras efter årets slut, med färsk kopia och olåst period. Inga dubbletter vid nytt försök.

### 5.11 Årsredovisning och INK2
- Årsredovisning enligt K2: förvaltningsberättelse med flerårsöversikt, resultaträkning, balansräkning med jämförelseår, noter och underskrifter. Kan skrivas ut som PDF.
- Underlag till INK2: sidan 1, INK2S (skattemässiga justeringar) och INK2R per SRU-kod.
- Ingen digital inlämning och ingen SRU-fil än.

### 5.12 Lön eller utdelning (3:12) och K10
- Räknar enligt de nya 3:12-reglerna från 2026: grundbelopp (4 inkomstbasbelopp), lönebaserat utrymme, sparat utrymme.
- Jämför olika löner mot utdelning och räknar fram lägsta lön som räcker för det ägaren behöver.
- K10-sidan räknar blanketten för inkomståret och vad som sparas till nästa år.
- Förenklad skatt på lön (utan grundavdrag och jobbskatteavdrag). Beslutsunderlag, inte skatterådgivning.

### 5.13 Översikt och kalender
- Översikten samlar allt med sista dag: moms, arbetsgivardeklaration, skattekonto, bank, avstämning, kundfakturor, bokslut, årsstämma, årsredovisning, INK2 och K10.
- En hemlig länk för kalenderprenumeration ger samma datum i telefonens kalender, med påminnelser. Bara en hash av länken sparas.

---

### 5.14 Månadsstängning (steg 1 och 2)
En ren funktion (`src/domain/monthclose.ts`) avgör om en månad är redo för stängning. Varje kontroll har en fast nyckel, konto, belopp och underlag, och utfallen är *stoppar*, *behöver förklaring*, *godkänd* eller *information*. Data som saknas eller är för gammal ger aldrig godkänt. Kontrollerna i dag: kopians aktualitet, bankens saldo mot 1930 på månadens sista dag, obokade bankrader, kvitton som saknas, Boks bokningar som inte är klara, obokade underlag, verifikationer i balans, ingående balanser mot förra årets utgående per konto, tillgångar under noll och moms från ingående balans. Sidan läser bara.

Steg 2 är klart: bankrader som redan är bokförda i Fortnox paras med verifikationerna på bankkontot (samma belopp, högst 3 dagar isär) och får statusen *Bokförd i Fortnox* i stället för att bli frågor eller nya bokningar. Kontoutdragets täckning kontrolleras (period, saldo före den 1:a och på sista dagen, rader som går ihop mellan saldona). En facitkörning på stängningssidan jämför ett kontoutdrag för en bokförd månad med Fortnox, rad för rad, i en skrivskyddad transaktion (`src/services/closedryrun.ts`, `src/domain/dryrun.ts`).

Steg 3 är klart: skrivspärren (`clients.write_approval`, tillstånden `held` och `verify`, `src/services/writegate.ts`). Automatiska skrivningar väntar på godkännande i Att göra, osäkra utfall skickas aldrig igen av sig själv, och en betalning som liknar en befintlig i Fortnox (samma belopp, ±5 dagar) eller överstiger det som återstår stoppas för kontroll.

Dessutom finns sidan **Kom igång** (`src/services/onboarding.ts`, `src/domain/openingfacit.ts`): stegen till att Bok har allt, och uppladdning av balansräkningen per förra bokslutet (SIE, PDF eller text) som jämförs med Fortnox utgående saldon och årets ingående balanser.

Kvar enligt planen: förklaringar och uppgifter som sparas, öppnas igen och mäts, och reskontror och skattekonto per månad.

## 6. Säkerhet

- Inloggning med e-post och lösenord (scrypt), sessionskaka i 12 timmar, max fem felförsök per kvart.
- Fortnox-token krypteras i databasen.
- Hemligheter (Fortnox client secret, Anthropic-nyckel) finns bara i serverns `.env`, aldrig i koden.
- Bok läser och skriver bara det bolag som är kopplat, även om Fortnox-inloggningen har tillgång till flera bolag.

---

## 7. Fortnox-behörigheter som används

Bokföring (verifikationer, kontoplan, räkenskapsår), leverantörsfakturor och betalningar, leverantörer, inkorg/arkiv, och kundfakturor (behövs för kundreskontra och inbetalningar). Efter att en behörighet lagts till i Fortnox utvecklarportal måste Fortnox kopplas om i Bok.

---

## 8. Vad den riktiga datan har visat hittills

När avstämningen kördes mot det riktiga bolaget hittades:
- De ingående balanserna för 2026 stämmer inte med 2025 års utgående saldon (22 konton skiljer, flera tillgångar har ingående saldo 0). Troligen skapades de ingående balanserna innan bokföringen för 2025 var klar. Rättas i Fortnox genom att uppdatera de ingående balanserna från föregående år.
- Gammal moms ligger kvar från ingående balans och har inte förts till 2650.
- Ett tillgångskonto (1938) är negativt. Det hittas nu av kontrollen för tillgångar under noll i månadsstängningen.
- Det är oklart om årsredovisningen för 2025 är inskickad.

---

### Kända svagheter i skrivningarna till Fortnox
- Betalningar och inbetalningar känns fortfarande igen på faktura, belopp och exakt datum, inte på Boks id. Med skrivspärren på stoppas dock en betalning med samma belopp inom 5 dagar för kontroll i stället för att registreras igen.
- Utan skrivspärren skickar utkorgen igen av sig själv efter två sökningar utan träff. Med spärren blir det en kontroll.
- Om Fortnox har ett textfält för Boks id på kundinbetalningar är inte kontrollerat (`VERIFIERA`).

## 9. Inte kontrollerat (`VERIFIERA` i koden)

Skatteverket, Bolagsverket och delar av Fortnox dokumentation gick inte att nå från utvecklingsmiljön. Följande bygger på minne eller sekundära källor och bör kontrolleras:

- Tidsgränser: moms, skattekontot, arbetsgivardeklarationen, årsredovisningen, INK2 och K10 (2 maj).
- 3:12: inkomstbasbelopp (80 600 kr för 2025, 83 400 kr för 2026) och de nya reglerna.
- Arbetsgivaravgifternas nivåer och rutnumren i arbetsgivardeklarationen.
- Punktnumren i INK2S.
- BAS-konto för årets periodiseringsfond (2126 för 2026).
- Skatteverkets bankgiro för skattekontot.
- Fortnox: mappnamnen i inkorgen (`inbox_s`, `inbox_v`), fältet för ingående balanser, om refresh-token roterar, om vårt id syns när posten läses tillbaka, och om betalningens fakturanummer ska vara Fortnox löpnummer.
- Tolkningen är bara prövad på syntetiska fakturor och kvitton.

---

## 10. Kvar att göra

- Gå igenom resten av sidorna mot den riktiga datan (bokslut, årsredovisning, bank, skattekonto).
- Digital inlämning: SRU-fil för INK2, och eventuellt årsredovisning till Bolagsverket.
- Lön: semester, förmåner och skatt ur skattetabellen.
- Mäta tolkningen på riktiga fakturor innan mer går automatiskt.
- Om fler bolag ska använda Bok: tvåfaktorsinloggning, objektlagring i EU, nycklar i KMS, avtal med LLM-leverantören.

---

## 11. Så kan du hjälpa till

Bra frågor att ställa till en annan assistent med den här filen:
- Kontrollera punkterna i avsnitt 9 mot aktuella regler från Skatteverket, Bolagsverket och Fortnox.
- Granska om kontrollerna i avstämningen (5.7) täcker det en redovisningskonsult normalt gör varje månad och vid bokslut.
- Föreslå vad som saknas för att Bok ska kunna ersätta en redovisningskonsult helt.
