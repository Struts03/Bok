# Backend för bokföringsautomaten

Backend: tolkning av PDF:er, domänkärnan, Fortnox-kopplingen och utkorgen som skickar bokningar till Fortnox utan att dubbelboka. All data i tester och exempel är syntetisk.

## Kom igång

Kräver Node 22 och Postgres 16.

```bash
npm install
```

```bash
cp .env.example .env   # fyll i TOKEN_ENC_KEY och Fortnox-uppgifter
```

```bash
npm run migrate        # kör som databasens ägare (DATABASE_URL_OWNER)
```

```bash
npm start              # API på :3000, tolkning och utkorg var 2:a sekund
```

```bash
npm test               # 255 tester: inloggning, tolkning, OCR, e-post, domän, kvitton, kort, utfall, bank, ensamläge, kundapp, Fortnox-HTTP, hela flödet, historik, moms, avstämning, bokslut, årsredovisning, 3:12, skattekonto, lön, Fortnox inkorg, kalender, K10, månadsstängning och API
```

Testerna behöver databasen `bokforing_test` och rollerna `app_owner` (ägare) och `app_user` (appen). Se `test/helpers.ts`.

## Prova lokalt med demodata

Kräver Postgres med rollerna `app_owner` och `app_user` (se `test/helpers.ts`) och en tom databas.

```bash
DATABASE_URL_OWNER=postgres://app_owner:dev@localhost:5432/bok_demo DATABASE_URL=postgres://app_user:dev@localhost:5432/bok_demo npm run demo
```

```bash
DATABASE_URL=postgres://app_user:dev@localhost:5432/bok_demo TOKEN_ENC_KEY=$(openssl rand -base64 32) LEDGER=memory SECURE_COOKIES=0 npm start
```

Öppna http://localhost:3000 och logga in som `erik@demo.test` eller `sara@demo.test` (konsulter) eller `anna@demo.test` (kund på Klient Alfa AB, ser kundappen) med lösenordet `demo-losenord-2026`. Demot har en syntetisk byrå med sju underlag: vanliga fakturor, en leverantör utan regel, en kreditfaktura som inte summerar, ett nytt bankgiro, en påminnelse och en inskannad PDF. `LEDGER=memory` betyder att inget skickas till Fortnox; bokningarna hamnar i en huvudbok i minnet.

Utan LLM-steget (`LLM_PROVIDER=anthropic`) går alla fakturor till granskning, eftersom två metoder krävs för automatik.

## Arbetsytan

Servas av backend på `/` (`web/`, inget byggsteg). Den har:

- **Att göra per bolag** (`#/k/:id/att-gora`, `GET /clients/:id/todo`): bankrader med Boks förslag och Godkänn, skrivningar, fakturor, underlag och månadens kontroller i en lista. Förslag utan regel eller matchning kommer från hur bolaget bokfört samma motpart tidigare (`src/domain/learn.ts`). **Månaden** (`#/k/:id/manader`, `GET /clients/:id/months`) visar varje månad i år som klar eller inte. Menyn visar bara Att göra, Månaden och Inställningar; övriga sidor ligger bakom *Alla sidor*.
- **Att göra, alla bolag:** fakturor och underlag som behöver en människa, över alla klienter man har behörighet till. Läget de senaste 30 dagarna. <kbd>J</kbd>/<kbd>K</kbd> och <kbd>↵</kbd>.
- **Faktura:** originalet bredvid de utlästa fälten. Peka på ett fält så markeras var det står i PDF:en. Varför fakturan hamnade här, konteringen, godkänn (<kbd>⌘↵</kbd>) med eget konto, avvisa, lägg upp leverantör, bekräfta nytt bankgiro, kör beslutet igen, bokningen och loggen.
- **Klient:** släpp PDF:er för att ladda upp och tolka direkt, och lista över underlag.
- **Leverantörer och regler:** skapa och ändra regler. En regel blir automatisk först när en kollega godkänt den; knappen är avstängd för den som föreslog.
- **Fråga kunden:** från en faktura eller ett underlag. Fakturan väntar då på kunden och kommer tillbaka till kön med en markering när kunden svarat. Beslutet "fråga kunden" (uppgifter saknas, oläsligt foto) skapar frågan automatiskt. Högst en obesvarad fråga per faktura.
- **Kundens användare:** bjud in kunden. Länken gäller i 7 dagar och bara en gång, och kunden väljer själv lösenord. Ingen e-post skickas än: konsulten kopierar länken.

## Kundappen

`#/kund`, byggd för mobilen. Kunden fotar kvitton eller laddar upp PDF:er, svarar på byråns frågor med text och/eller en fil, och ser vad som hänt med det de skickat ("Bokförd", "Hos din konsult", "Behöver ditt svar"). Kunden är en egen roll (`kund`) och når bara `/kund/...`: aldrig kontering, regler eller byråns kö. En konsult når på samma sätt inte kundvyn.

## Kvitton och ensamläge

Ett kvitto bokförs som en verifikation: kostnaden (netto) och ingående moms (2641) i debet, och kontot det betalades från i kredit. Betalsättet väljs per kvitto. Kunden väljer det i kundappen, och konsulten kan ändra det vid godkännandet:

- **Företagskort:** standard 1930.
- **Utlägg:** standard 2893, skuld till ägaren.

Konton, verifikationsserie och standardbetalsätt ställs in per bolag under **Inställningar**. Kvitton på representation (6071/6072) och negativa kvitton går alltid till konsult. Ett foto som bara LLM-steget har läst går till granskning. Ett foto som inte går att läsa alls blir en fråga till kunden.

**Ensamläge** (per bolag, av som standard) är för ett bolag där ägaren sköter bokföringen själv. Ägaren får då godkänna sin egen regel som automatisk, men bara om regeln har en beloppsgräns och tre underlag från leverantören redan bokförts för hand på regelns konto. Annars gäller fyraögonsprincipen som vanligt. Databasen tillåter samma person som förslagsställare och godkännare bara när versionen är markerad som självgodkänd, och det loggas.

## Banken

Kontoutdraget läses in som camt.053 (ISO 20022) eller CSV från internetbanken (Swedbank, SEB, Handelsbanken och Nordea har rubriker som känns igen). Samma rad läses aldrig in två gånger. Varje rad går igenom matchningen:

| Raden är | Det som händer |
|---|---|
| Betalning av en obetald leverantörsfaktura, bokförd via Bok eller registrerad direkt i Fortnox (samma belopp som det som återstår, och OCR, fakturanummer eller leverantörens namn) | Betalningen registreras och bokförs i Fortnox via utkorgen (2440 mot banken). |
| Inbetalning på en obetald kundfaktura i Fortnox (samma belopp som det som återstår, och OCR, fakturanummer eller kundens namn) | Inbetalningen registreras på fakturan och bokförs i Fortnox via utkorgen (1510 mot banken). Bara samma belopp blir ett förslag. |
| Kortköp med kvitto (samma belopp, namn, högst 7 dagar efter kvittot) | Kopplas till kvittot. Ingen ny bokning, kvittot är redan bokfört mot 1930. |
| Text som en godkänd bankregel känner igen (t.ex. "AVGIFT" → 6570) | Bokförs som verifikation, inom bolagets beloppsgräns och utanför låst period. |
| Kortköp utan kvitto | Efter 5 dagar (inställning) får kunden en fråga i kundappen. Kommer kvittot kopplas det och frågan stängs. |
| Allt annat, eller flera möjliga träffar | Konsulten avgör: bokför (och föreslå en bankregel), koppla till ett underlag, eller "bokförs inte" med förklaring. |

**Saldot.** Har kontoutdraget en saldokolumn (eller utgående saldo i camt.053) sparar Bok saldot vid varje dags slut och jämför det senaste med bankkontot i Boks kopia av bokföringen samma dag. Skillnaden delas upp i bankrader som inte är bokförda än, bokningar som syns först efter nästa hämtning och det som inte förklaras. Går saldona i filen inte ihop rad för rad används de inte. Kontrollen syns på sidan Bank och under Avstämning.

Hellre ingen träff än en gissning: bara samma belopp, eller två fakturor som passar, blir ett förslag och aldrig automatik. Bankregler följer samma fyraögonsprincip som leverantörsregler (i ensamläge: tre handbokförda rader på samma konto). Matchningen körs efter varje import och var femte minut.

Inbetalningar kan också kopplas för hand till en obetald kundfaktura, även som delbetalning. Kundfakturorna läses färskt från Fortnox före varje matchning, och utkorgen letar efter en registrerad inbetalning innan den skapar en, så att en faktura som Fortnox egen bankkoppling redan prickat av inte betalas två gånger. Kräver behörigheten Kundfaktura i Fortnox.

Leverantörsfakturorna läses på samma sätt färskt från Fortnox (obetalda, bokförda, i SEK). En faktura som redan betalats i Fortnox matchas inte, och fakturor som registrerats direkt i Fortnox kan betalas härifrån, automatiskt vid säker träff eller med **Koppla**, även som delbetalning. Utkorgen letar efter en registrerad betalning innan den skapar en. Under Avstämning jämförs dessutom 2440 med det som återstår på obetalda leverantörsfakturor.

## Underlag in

- **Dra och släpp:** filer som släpps var som helst i fönstret läggs in hos bolaget som är öppet. Det gäller både arbetsytan och kundappen. På sidan Att göra fungerar det bara om du har ett enda bolag; annars ombeds du öppna bolaget först.
- **Fota eller välj fil** i kundappen på mobilen.
- **E-post:** varje bolag har en egen adress, t.ex. `klientalfaab-4bebc686@kvitton.dindoman.se`, som syns under Underlag, Inställningar och i kundappen. Leverantörer kan skicka fakturor dit och kunden kan vidarebefordra kvitton.
  - PDF- och bildbilagor blir underlag med kanalen `email`, även bilagor i ett vidarebefordrat mejl som skickats som bilaga (.eml).
  - Logotyper och signaturbilder hoppas över.
  - Ett mejl utan bilaga där texten ser ut som ett kvitto (belopp och ett ord som totalt, summa eller moms) sparas som PDF och tolkas. HTML-tabeller blir kolumner, så "Totalt" och beloppet hamnar på samma rad.
  - Själva mejlet sparas som original, och varje mejl loggas med vad det blev (Inställningar → Underlag via e-post).
  - Samma mejl två gånger tas emot en gång. Samma bilaga i två mejl blir ett underlag.
  - Adressen kan bytas om den spridits till fel personer.
- **Fortnox inkorg:** det som skickas eller laddas upp till Fortnox inkorg hämtas till Bok var tionde minut, eller direkt med **Hämta från Fortnox nu** under Underlag. Underlagen får kanalen `fortnox` och tolkas som alla andra.
  - Roten och mapparna för leverantörsfakturor och verifikationer läses (`inbox_s`, `inbox_v`, markerat `VERIFIERA` i `src/fortnox/adapter.ts`). Kundfakturor och andra mappar lämnas.
  - Bara PDF, JPG och PNG upp till 20 MB. Andra filer ligger kvar i Fortnox och listas under Underlag.
  - Varje fil hämtas en gång. Samma fil som redan kommit via e-post blir inget nytt underlag.
  - När Bok bokför kopplas filen som ligger i inkorgen, i stället för att en kopia laddas upp. Den lämnar då inkorgen, som när man kopplar i Fortnox.
  - Försvinner en fil ur inkorgen innan Bok bokfört den har någon kopplat den i Fortnox. Underlaget stoppas då i Bok (status Dubblett) och loggas som `handled_in_fortnox`.

Mejlen tas emot av `POST /inbound/email` som rått mejl (`message/rfc822`) med `Authorization: Bearer <INBOUND_EMAIL_SECRET>` och mottagaren i `x-bok-to`. `deploy/email-worker.js` är en färdig Cloudflare Email Worker som gör det; se DRIFT.md. Adressens slumpade del gör den svår att gissa, men den som har adressen kan skicka underlag, precis som till en vanlig fakturabrevlåda.

## Kort

Bankkortet dras från företagskontot och bokförs på dess konto (oftast 1930). Under **Inställningar → Kort** läggs fler kort till, framför allt kreditkort med eget skuldkonto (t.ex. 2890):

- Kvittot får kortet som kunden valde i kundappen eller konsulten valde vid godkännandet. Utan val gäller bolagets standardkort, t.ex. för kvitton som kommer via e-post. Köpet krediteras kortets konto.
- Kortets utdrag läses in under **Bank**, på kortets flik. Köpen kopplas till sina kvitton, och saknas ett kvitto får kunden en fråga som nämner kortet. Kvitton på kreditkortet kopplas aldrig till rader på företagskontot.
- Kortfakturans betalning känns igen på företagskontot av en text som anges för kortet (t.ex. `EUROCARD`). Den bokförs automatiskt som kortets konto mot banken, utan moms. Beloppsgränsen gäller inte, eftersom det är en flytt mellan egna konton och kortet är upplagt av en människa.
- Inbetalningen på kortets utdrag kopplas till betalningen från företagskontot (samma belopp, två dagar före till tio dagar efter) och bokförs inte en gång till. En återbetalning utan motsvarande betalning går till granskning.

## Utfall och fel efter automatik

Sidan **Utfall** per bolag visar för 7, 30 eller 90 dagar hur stor andel som gick automatiskt, hur ofta förslagen godkändes utan ändrat konto, hur många automatiska bokningar som blev fel och hur många bankrader som avgjordes utan en människa, vecka för vecka. Under **Nästa steg** står vad siffrorna betyder: att stoppa om en automatisk bokning blev fel, att se över regler där kontot ändrats, att en regel som stämt varje gång (minst tre) kan bli automatisk, och vilken gräns som hade låtit fler gå automatiskt om förslagen var rätt. Under tio avgjorda underlag dras inga slutsatser.

En automatiskt bokad faktura kan markeras **Bokades fel** med typ av fel och en kommentar. Rättelsen görs i Fortnox. Felet sparas, och leverantörens regel får en ny version som bara föreslår, så att nästa underlag från leverantören granskas.

## Regler som lär sig

När en konsult godkänner samma leverantör på samma konto för tredje gången, och leverantören saknar regel, föreslås en regel med det kontot, momssatsen och en gräns på det största beloppet hittills plus en fjärdedel. Förslaget bokför inget automatiskt förrän det godkänts.

## Kontoförslag för nya leverantörer

När en leverantör saknar regel föreslår LLM-steget kostnadskonto i BAS i samma anrop som läser underlaget, med kontonamn, en motivering och hur säkert förslaget är. Bolagets tidigare konton (historiken från Fortnox och det Bok bokfört) skickas med, så att liknande köp hamnar på samma konto. Förslaget fylls i konteringen och syns i granskningen. Det bokför aldrig något själv: utfallet är granskning tills leverantören har en godkänd regel. Osäkra förslag, och konton som inte är kostnader eller tillgångar (1100–1499, 4000–7999), fylls inte i. Är leverantören ny läggs den upp i samma steg som godkännandet, efter att uppgifterna och bankgirot kontrollerats.

## Kundfakturor

Under **Kundfakturor** läses obetalda och nyss betalda kundfakturor från Fortnox (behörigheten `invoice`): obetalt, förfallet, vad som förfaller inom en vecka, snittid från faktura till betalt och kunder som brukar betala sent. Startsidan visar förfallna fakturor. Svaret sparas i tio minuter så att Fortnox inte belastas; **Läs om** hämtar direkt. Inget skrivs: inbetalningar prickas av i Fortnox, oftast automatiskt via bankkopplingen och OCR.

## Moms

Under **Moms** visas bolagets perioder (månad, kvartal eller år, enligt Inställningar) med deadline enligt Skatteverket: den 12:e i andra månaden efter perioden, den 17:e i januari och augusti, och den 26 februari vid helårsredovisning. Startsidan påminner tre veckor före.

För varje period finns en kontrollista: underlag i Bok som inte är bokförda, dokument som inte tolkats, bankrader utan underlag och om perioden är låst i Fortnox. **Räkna fram ur Fortnox** läser periodens verifikationer och räknar momsdeklarationens rutor enligt BAS standardkonton (ruta 05–62 och 49). Bok varnar för vanliga fel, t.ex. moms på inköp från utlandet (ruta 30) utan inköp i ruta 20–24. Deklarationen lämnas från Fortnox momsrapport. Bok lämnar inte in och bokför inte momsomföringen.

Fortnox API har inga bankrader (bankkopplingens transaktioner). Bok ser dem först när de bokförts som verifikationer, eller när kontoutdraget läses in under **Bank**.

## Översikt

Varje bolag har en översikt (klientens namn i menyn) med allt som behöver göras, sena saker först och med sista dag: momsdeklarationen, arbetsgivardeklarationen och lönen, inbetalning till skattekontot, bankrader och kontoutdrag, saldoavstämningen, fel i avstämningen, förfallna kundfakturor, bokslutet, årsredovisningen (sju månader efter årets slut) och inkomstdeklaration 2. Varje rad leder till sidan där saken görs. En del som inte går att läsa (till exempel Fortnox utan behörighet) hoppas över.


**Påminnelser i kalendern.** Under Översikt skapas en hemlig länk som telefonens eller datorns kalender prenumererar på (`GET /cal/<nyckel>.ics`, iCalendar). Den innehåller momsens deadlines, betalningarna till skattekontot varje månad (med anställda: arbetsgivardeklarationen), årsstämman, årsredovisningen och inkomstdeklaration 2, ett år framåt, plus det på Översikt som har en sista dag. Försenat läggs på dagens datum. Varje händelse har en påminnelse kl 9 några dagar före och på dagen. Kalendern hämtar själv; svaret sparas en halvtimme. Bara nyckelns SHA-256 sparas, en ny länk gör den gamla ogiltig och länken kan stängas av. Google Kalender visar inte påminnelser från en prenumeration.
## Månadsstängning

Under **Månadsstängning** (och överst i **Att göra**, för den senast avslutade månaden) visar Bok om en månad är redo för stängning. Varje kontroll ger ett utfall med konto, belopp och underlag (verifikationer, bankrader, saldon), och data som saknas eller är för gammal ger aldrig godkänt:

- **Stoppar:** bokföringen är hämtad före månadens slut eller före Boks senaste bokning, bankens saldo den sista dagen saknas eller skiljer från bankkontot utan förklaring, bankrader som inte är avgjorda, Boks bokningar som inte är klara eller där det är osäkert om de finns i Fortnox, fakturor och underlag i månaden som inte är bokförda, verifikationer som inte går jämnt ut och ingående balanser som skiljer från förra årets utgående på konton som stäms av (1930, 1510, 2440, 1630, 2610–2650).
- **Behöver förklaring eller rättelse:** kvitto som saknas, ingående balanser som skiljer på övriga konton, tillgångar under noll (och leverantörsskulder över noll) med löpande saldo per verifikation, och moms kvar från ingående balans.

En skillnad mellan banken och bankkontot förklaras bara av obokade bankrader och Boks bokningar som inte syns i kopian. Resten stoppar alltid. Sidan läser bara och skriver ingenting till Fortnox. Förklaringar sparas inte än; se planen i `BOK-SAMMANFATTNING.md`.

**Kontoutdragets täckning (D2):** utdraget måste nå månadens sista dag, ha saldo, ha ett saldo före den 1:a (ur camt.053:s ingående saldo, eller räknat ur första radens saldo) och raderna måste gå ihop mellan saldona. Perioden läses ur camt.053 eller ur Swedbanks rubrikrad "Period ÅÅÅÅ-MM-DD – ÅÅÅÅ-MM-DD" och sparas på inläsningen.

**Bankrader som redan är bokförda i Fortnox** paras med verifikationerna på bankkontot i Boks kopia (samma belopp, högst 3 dagar isär, en till en, närmast i tid) och får statusen *Bokförd i Fortnox*. De skapar ingen bokning och ingen fråga. Detta sker först i varje bankmatchning.

**Facitkörning:** längst ner på sidan väljer man kontoutdraget för en månad som redan är bokförd. Bok visar per bankrad vad den hade gjort (motkonto, eller att den hade frågat) och vilken verifikation som faktiskt finns i Fortnox, med utfallet *samma konto*, *annat konto*, *hade frågat dig* eller *saknas i Fortnox*, och listar bokningar på bankkontot som saknas i utdraget. Kontrollerna körs med utdraget i stället för de inlästa bankraderna. Allt körs i en skrivskyddad transaktion: utdraget läses inte in och inget skrivs (`POST /clients/:id/close-dry-run`, testat med radräkning före och efter).

## Kom igång

Första sidan under bolaget visar stegen till att Bok har allt den behöver, med status för varje: Fortnox kopplat, bokföringen hämtad, inställningarna (moms, bankkonto, skrivspärren), balansräkningen per förra bokslutet, ingående balanser för i år, kontoutdrag från årets början till nu, skattekontot och att underlag kommer in. Överst står nästa steg.

**Balansräkningen per förra bokslutet** (t.ex. 2025-12-31) laddas upp som SIE 4 (`#UB 0`, bäst), som Fortnox balansrapport i PDF (sista beloppet på raden är utgående balans) eller som en lista där raderna börjar med kontonummer. En uppställd balansräkning med skulder och eget kapital som positiva tal känns igen och vänds. Bok visar vad den läste, om det går jämnt ut och jämförelsen innan något sparas. Sparad jämförs den varje gång med Boks kopia, konto för konto:

- *Fortnox skiljer:* årets bokföring i Fortnox stämmer inte med balansräkningen. Bokslutet är troligen inte helt bokfört i Fortnox.
- *Ingående balans fel:* året stämmer, men nästa års ingående balans gör det inte. Rättas genom att uppdatera de ingående balanserna från föregående år i Fortnox.

## Skrivspärren

Med **Godkänn varje skrivning till Fortnox** (Inställningar → Bolaget, på för bolag som fanns när funktionen kom) skrivs inget till Fortnox som inte en människa har godkänt:

- Skrivningar som Bok skapar av sig själv (betalningar och inbetalningar från banken, bankregler, kvitton och fakturor inom beloppsgränsen) hålls i tillståndet *väntar på godkännande* av en trigger i databasen, så ingen väg till utkorgen går förbi spärren. Det du själv har bokfört med en knapp går direkt.
- De visas överst i **Att göra** under *Skrivningar till Fortnox*, med kontering, datum och bankrad: **Godkänn och skicka** eller **Släng**.
- Ett osäkert utfall (timeout, och skrivningen hittas inte efter två sökningar) skickas aldrig igen av sig själv. Det blir *att kontrollera*: **Visa betalningarna i Fortnox** → **Den här är vår** (knyts och bokförs, ingen ny skrivning), **Finns inte i Fortnox, skicka** eller **Släng**.
- Innan en betalning registreras letar Bok efter en betalning med samma belopp på fakturan, högst 5 dagar isär (t.ex. Fortnox bankkoppling med valutadag). Finns en, eller återstår mindre än beloppet på fakturan, blir det *att kontrollera* i stället för en skrivning.
- Allt loggas med vem som godkände. Utan spärren fungerar utkorgen som förut.

Lön, skattekonto och bokslut skrivs bara när du trycker på knappen på respektive sida och berörs inte.

## Avstämning

Bok håller en egen kopia av huvudboken i Fortnox: räkenskapsåren, kontoplanen med ingående balanser och alla verifikationer för innevarande och två föregående räkenskapsår. Första hämtningen startas med **Hämta bokföringen** under **Avstämning** och tar några minuter, eftersom varje verifikation läses för sig. Sedan hämtas bara nya verifikationer, av sig själv var tolfte timme. Fortnox läses, inget skrivs.

På kopian gör Bok det en redovisningskonsult gör varje månad:

- Varje verifikation ska gå jämnt ut.
- De ingående balanserna ska finnas och gå jämnt ut. Gör de inte det är föregående år inte avslutat.
- Bankkontot får inte vara negativt.
- Efter varje avslutad momsperiod ska momskontona 2610–2649 vara omförda till 2650. Står moms kvar efter deadline är det fel, före deadline en påminnelse. Ett missat kvartal flaggas en gång, inte för varje kvartal efter.
- Kundfordringarna på 1510 ska stämma med obetalda kundfakturor, om kundreskontran går att läsa.
- Saldot på skattekontot 1630 visas, för att jämföras med Skatteverket.

Sidan visar också resultatet hittills, bolagsskatten om året slutade i dag (20,6 %, före bokslutsdispositioner), banken och momsen enligt bokföringen, och balansräkningen med årets resultat som skillnad mellan sidorna. Behörigheten `bookkeeping` räcker.

## Bokslut

Under **Bokslut** räknar Bok fram bokslutet för ett aktiebolag enligt K2 på kopian av huvudboken. Utan val visas det senaste avslutade året som saknar bokslut, annars innevarande år som förhandsvisning.

- **Avskrivningar enligt plan:** linjärt på fem år (20 % per år) för maskiner, inventarier, installationer, bilar och datorer (1210–1259). Ingående anskaffningsvärde skrivs av ett helt år, årets köp från köpmånaden. Det som redan bokats som avskrivning under året räknas bort.
- **Periodiseringar:** läggs in för hand (förutbetald eller upplupen kostnad eller intäkt) och bokförs mot 1790 och 2990.
- **Periodiseringsfond:** högst 25 % av överskottet. Fonder äldre än sex år återförs. Schablonintäkten räknas på fonderna vid årets ingång med statslåneräntan den 30 november året före, som du anger, lägst 0,5 %.
- **Bolagsskatt:** ej avdragsgilla kostnader (t.ex. 6072, 6992, 8423) läggs tillbaka, skattefria intäkter (8314) dras av, underskott från föregående år dras av, överskottet avrundas nedåt till hela hundratal kronor och beskattas med 20,6 %.
- **Årets resultat** förs till 2099.

**Bokför bokslutet i Fortnox** skapar verifikationerna, daterade sista dagen i räkenskapsåret, i samma serie som kvittona. Det går först när året är slut, kopian är hämtad de senaste två timmarna och perioden inte är låst. Förslaget fryses när bokföringen startar. Stoppas den halvvägs skickar ett nytt försök samma verifikationer, och det som redan skapats hittas via vårt id. Ett år där 8910 eller 8999 redan är bokförda räknas som avslutat.

Skatten räknas förenklat. Bok varnar för det som kräver mer, t.ex. resultat från värdepapper och höga räntekostnader.

## Årsredovisning och INK2

Under **Årsredovisning** gör Bok årsredovisningen enligt K2 (BFNAR 2016:10) för ett avslutat år: förvaltningsberättelse med flerårsöversikt, förändringar i eget kapital och resultatdisposition, kostnadsslagsindelad resultaträkning, balansräkning med jämförelseår, noter (redovisningsprinciper, medelantal anställda, maskiner och inventarier) och underskrifter. Raderna följer årsredovisningslagens uppställning med BAS-kontona. Är bokslutet inte bokfört än räknas det föreslagna bokslutet med, och dokumentet märks som utkast.

Det som inte finns i bokföringen fylls i under **Fyll i uppgifter**: verksamheten, säte, väsentliga händelser, medelantal anställda, utdelning och styrelsen. Bok kontrollerar att utdelningen ryms i det fria egna kapitalet och att balansräkningen går jämnt ut. **Skriv ut eller spara som PDF** ger ett A4-dokument med en del per sida, att skriva under och skicka till Bolagsverket. Digital inlämning till Bolagsverket finns inte än.

Bredvid visas underlaget till inkomstdeklarationen: INK2 sidan 1 (överskott eller underskott), INK2S med skattemässiga justeringar och INK2R summerat per SRU-kod i Fortnox kontoplan. Konton utan SRU-kod listas. Punktnumren i INK2S ska kontrolleras mot årets blankett. Bok skapar ingen SRU-fil än.

## Lön eller utdelning (3:12)

Under **Lön eller utdelning** räknar Bok enligt 3:12-reglerna från 2026:

- **Gränsbeloppet** för nästa utdelning: grundbelopp (4 inkomstbasbelopp för året före, efter ägarandel), lönebaserat utrymme (50 % av andelen av årets löner över 8 inkomstbasbelopp, högst 50 gånger egen lön) och sparat utdelningsutrymme från senaste K10, som inte längre räknas upp. Räntebaserat utrymme anges för hand.
- **Föreslagen utdelning:** gränsbeloppet, men inte mer än det fria egna kapitalet enligt årsredovisningen. Den kan föras in i årsredovisningens resultatdisposition med en knapp.
- **Lön i år:** jämförelse av lön 0 kr, vid brytpunkten, vid 8 inkomstbasbelopp och hela vinsten som lön, med utdelning nästa år, pengar till ägaren och hur många öre per krona av bolagets vinst som når ägaren. Anger ägaren vad hen behöver efter skatt räknar Bok fram den lägsta lön som räcker.

Lön räknas förenklat (kommunalskatt och statlig skatt över brytpunkten, utan grundavdrag och jobbskatteavdrag). Inkomstbasbeloppen och reglerna kommer från sekundära källor och står i en regeltabell i `src/domain/owner.ts`, markerad `VERIFIERA`. Det är beslutsunderlag, inte skatterådgivning.


**K10.** Sidan K10 räknar blanketten för inkomståret (från 2026, med de nya 3:12-reglerna): grundbelopp, lönebaserat utrymme på lönerna i räkenskapsåret som slutar året före, sparat och räntebaserat utrymme från uppgifterna ovan, och gränsbeloppet. Utdelningen läses ur utbetalningar från 2898 under året gånger ägarandelen, eller anges för hand. Den delas upp i det som beskattas med 20 %, det som blir inkomst av tjänst och det över 90 inkomstbasbelopp, och det som sparas till nästa år visas. Sidan kan skrivas ut. Sista dag för deklarationen (2 maj, markerat `VERIFIERA`) finns i kalendern. Försäljning av andelar ingår inte.
## Skattekonto

Skatteverket har inget öppet API för skattekontot. Därför klistrar man in transaktionerna från e-tjänsten (Skattekonto, markera tabellen och kopiera) på sidan **Skattekonto**. Bok läser datum, text, belopp och saldo, med tab mellan kolumnerna eller mellanslag. Rader som redan finns läses inte in igen.

- **Avstämning:** saldot hos Skatteverket jämförs med 1630 i Boks kopia av bokföringen samma dag. Rader som inte finns på 1630 (samma belopp, högst sju dagars skillnad) listas med förslag på konto: ränta 8314/8423, inbetalning och utbetalning mot bankkontot, moms 2650, arbetsgivaravgifter 2731, avdragen skatt 2710, preliminärskatt 2518. Den del av skillnaden som raderna inte förklarar visas för sig.
- **Bokföring:** valda rader bokförs som en verifikation var i Fortnox, med markör så att ett nytt försök inte skapar dubbletter. Låsta perioder hoppas över. Rader kan också ignoreras.
- **Härnäst:** moms för senast avslutade period, löneskatter och F-skatt, beräknat ur bokföringen. Räcker inte saldot visas vad som ska betalas in och när.
- **Preliminärskatt mot bolagsskatt:** debiterad preliminärskatt i år mot bolagsskatten i bokslutsförslaget, uppräknad till helår.

## Lön och arbetsgivardeklaration

Sidan **Lön** har de anställda (företagsledaren på 7220, övriga på 7210), med månadslön och skatteavdrag: ett belopp ur Skatteverkets skattetabell som gäller vid just månadslönen, annars en procentsats. Personnumret kontrolleras och visas maskerat.

- **Lönekörning:** varje månad föreslår Bok lönen. Beloppen kan ändras innan den bokförs som en verifikation på utbetalningsdagen: lön, 7510/2731 arbetsgivaravgifter, 2710 avdragen skatt och nettot från bankkontot. Raderna fryses när körningen startar. Ett nytt försök efter ett fel skapar ingen dubblett, och en misslyckad körning kan slängas bara om verifikationen inte finns i Fortnox.
- **Arbetsgivaravgifter:** 31,42 %, endast ålderspensionsavgift 10,21 % för den som fyllt 66 vid årets ingång, ingen avgift för den som är född 1937 eller tidigare. Unga anställda får en varning om tillfälligt nedsatt avgift.
- **Arbetsgivardeklaration:** för varje bokförd månad visas beloppen per person och ruta, vad som ska betalas till skattekontot och senaste dag (den 12:e månaden efter, den 17:e i januari och augusti). Deklarationen lämnas i Skatteverkets e-tjänst och markeras som lämnad här.
- Semester, förmåner, sjuklön och tabellskatt räknad av Bok ingår inte.

## Lär av Fortnox

Under **Leverantörer och regler** läser **Läs historiken** de bokförda leverantörsfakturorna från de senaste 24 månaderna i Fortnox. Inget bokförs. Leverantörerna läggs upp med sitt nummer i Fortnox. En leverantör med minst tre fakturor, där minst 80 % ligger på samma kostnadskonto och momssats, får en föreslagen regel. Gränsen sätts till det största beloppet plus en fjärdedel. Leverantörer med blandade konton, för få fakturor eller utan svenskt org.nr får ingen regel, och skälet visas.

Verifikationerna läses också: kortköp, autogiron och betalningar som bokförts utan leverantörsfaktura. Varje enkel kostnad (ett kostnadskonto 4000–7999 och ingående moms) sparas med sin text, t.ex. "Kortköp TELIA". När ett kvitto eller en faktura kommer från en leverantör vars namn känns igen i minst tre sådana verifikationer, och nästan alla ligger på samma konto och moms, läggs leverantören upp med en föreslagen regel och verifikationerna räknas som bokförda underlag. Omvänd skattskyldighet lärs inte.

**Godkänn N regler som automatiska** godkänner alla förslagen på en gång. I ensamläge räcker historiken som bevis: fakturorna i Fortnox räknas som bokförda underlag på kontot. Utan ensamläge krävs en kollega. Importen kan köras igen utan att något dubbleras, och den följer fortfarande bolagets gräns för automatik.

## Drift

`Dockerfile` och `docker-compose.yml` kör appen och Postgres. `npm run setup` lägger upp ett eget bolag. Hela vägen från server till automatisk bokföring står i [DRIFT.md](DRIFT.md).

## Inloggning

E-post och lösenord (scrypt). Sessionen är en slumpad token i en HttpOnly-kaka i 12 timmar; bara hashen sparas. Ändrande anrop kräver rubriken `x-bok: 1`, som en annan webbplats inte kan skicka. Högst fem felaktiga försök per e-post och kvart. `DEV_AUTH=1` godtar `x-user-id` för utveckling och används av testerna.

## Vad som finns

| Del | Fil | Vad den gör |
|---|---|---|
| Tolkning | `src/extraction/` | Textlager, svenska fältregler, LLM-steg, avstämning och worker. Se nedan. |
| Belopp | `src/domain/money.ts` | Allt i öre som heltal. Momsberäkning utan flyttal. |
| Beslutstabell | `src/domain/decision.ts` | Kontrollerna och utfallen auto, fråga kund, konsult och blockera. Strängaste utfallet vinner. AI-konfidens räcker aldrig ensam. |
| Verifikationer | `src/domain/voucher.ts` | Kontering för faktura, kreditfaktura och kvitto, balanskontroll, rättelse som ny verifikation. |
| Databas | `src/db/migrations/001_init.sql` | Klienter, underlag, fakturor, fält med källa, leverantörer, regler med versioner, förslag, utkorg och logg. RLS per klient. Loggen går inte att ändra. |
| Tjänster | `src/services/` | Ta emot underlag, registrera faktura, besluta, godkänna, bekräfta bankgiro, regler med fyraögonsprincipen. |
| Huvudboksport | `src/ledger/port.ts` | Gränssnittet mot huvudboken. Fortnox är första implementationen. |
| Fortnox | `src/fortnox/` | OAuth per klientbolag, krypterade token med säker förnyelse, rate limit 25 anrop per 5 s, felhantering, adapter. |
| Utkorg | `src/outbox/worker.ts` | `planned → sending → created → booked`, med `unknown` vid timeout. Söker i Fortnox efter vårt id innan något skickas igen. |
| API | `src/api/server.ts` | Kö, spårvy, uppladdning, beslut, godkännande, leverantörer, regler, Fortnox-koppling. |

## Tolkning av PDF:er och foton

Ett underlag som laddas upp tolkas av en worker, eller direkt med `POST /clients/:id/documents?extract=now`.

1. **Textlager** (`textlayer.ts`): pdfjs läser texten med position på sidan.
2. **Regler** (`rules.ts`, metod `textlager`): svenska etiketter som Fakturanummer, Fakturadatum, Förfallodatum, Summa exkl. moms, Moms 25 %, Att betala, Bankgiro, OCR, Org.nr och Momsreg.nr. Värdet läses bredvid eller under etiketten. Org.nr och bankgiro kontrolleras med kontrollsiffran. Dokumenttypen avgörs av rubriken, så att "Vid påminnelse…" i villkoren inte gör fakturan till en påminnelse.
3. **OCR** (`ocr.ts`, metod `ocr`): för foton och inskannade PDF:er. Fotot vänds och rätas upp (ImageMagick), Tesseract läser det med svenska, och orden blir ett textlager med positioner. Samma regler som i steg 2 körs på det. Ord som Tesseract är osäker på (under 85 %) sänker fältets säkerhet. Kräver `tesseract-ocr`, `tesseract-ocr-swe` och `poppler-utils` (finns i Docker-avbilden). `OCR=off` stänger av.
4. **LLM** (`llm.ts`, metod `llm`): modellen får filen, och för en PDF med text även textlagret, och svarar enligt ett schema. Varje värde ska komma med ett ordagrant citat. Citatet söks i textlagret, eller för foton i OCR-lagret: hittas det får fältet plats i dokumentet, annars ingen källa. LLM:en får aldrig OCR-texten, så att metoderna förblir oberoende.
5. **Avstämning** (`reconcile.ts`): ett fält per metod sparas med värde, sida, ruta, citat och säkerhet. Beslutstabellen kräver sedan att båda metoderna är överens och att fältet har källa.

| Läge | Resultat |
|---|---|
| Båda metoderna överens, källa i dokumentet | Kan gå automatiskt om regeln och övriga kontroller tillåter |
| Bara en metod hittade fältet (t.ex. utan LLM) | Säkerhet högst 0,85, så fakturan går till granskning |
| Metoderna oense | Granskning, båda värdena syns i spårvyn |
| Foto eller inskannad PDF, OCR och LLM överens | Kan gå automatiskt, precis som en PDF med textlager |
| Foto eller inskannad PDF, bara OCR eller bara LLM | Granskning. Ett foto som inte går att läsa blir en fråga till kunden |
| Foto i HEIC (iPhone) | OCR kan inte läsa formatet, bara LLM: granskning |
| Kreditfaktura | Negativa belopp, går till granskning (bokförs inte automatiskt ännu) |
| Påminnelse, kvitto, kundfaktura, kontoutdrag, avtal | Till en människa med orsak (`GET /queue` → `documents`) |
| Metoderna oense om dokumenttyp | Till en människa |
| Tillfälligt fel (t.ex. LLM överbelastad) | Nytt försök med väntan, efter 3 försök `failed` |

Övriga anrop: `POST /clients/:id/documents/:docId/extract` tolkar om, `GET /clients/:id/documents/:docId` visar tolkningen och `…/file` ger originalfilen för att markera var ett fält stod.

LLM-steget slås på med `LLM_PROVIDER=anthropic` och använder Claude Opus 5.5 med reservmodell om modellen avböjer. Det är inte testat mot det riktiga API:t (ingen nyckel i utvecklingsmiljön); testerna använder en simulerad modell. Innan riktiga underlag skickas behövs personuppgiftsbiträdesavtal och ett beslut om var data får behandlas.

OCR tar ungefär en sekund per kvitto. Den är prövad på syntetiska kvitton, även ett snett, suddigt och brusigt foto, men inte på riktiga mobilfoton. Rutan som markerar var ett fält stod i ett foto gäller den upprätade bilden och kan hamna några punkter fel om fotot var snett.

Inte gjort än: fakturor på flera sidor med radspecifikation, utländska format, kvitton och koppling av påminnelser till sin faktura. Reglerna är bara prövade på syntetiska fakturor. Nästa steg är att köra dem på ett hundratal riktiga, avidentifierade fakturor och mäta träffsäkerheten per fält.

## Hur dubbelbokning undviks

- Samma fil: unik nyckel på klient och SHA-256.
- Samma faktura i ny fil: unik nyckel på klient, leverantörens org.nr, typ och fakturanummer.
- Två konsulter samtidigt: versionskontroll på fakturan och unikt index som tillåter högst en aktiv bokning per faktura.
- Två workers samtidigt: radlås med tidsgräns (`lease_until`).
- Timeout efter att Fortnox kan ha skapat fakturan: vårt id (`BI-…`) skrivs i Fortnox. Raden blir `unknown` och söks upp. Ett nytt försök görs först efter två sökningar utan träff.
- Leverantörsfaktura som redan registrerats direkt i Fortnox: innan Bok skapar en faktura söks samma leverantör och fakturanummer. Samma belopp kopplas till den som finns, annat belopp stoppas för en människa.
- Kvitto från Fortnox inkorg som kopplats i Fortnox innan Bok hann: ingen verifikation skapas, och raden blir `failed` med förklaring.
- Worker som dör mitt i ett anrop: raden står kvar i `sending`, blir `unknown` när låset gått ut och stäms av på samma sätt.

Alla fall ovan har tester i `test/flow.test.ts` och `test/fortnox-inbox.test.ts`.

## Kontrollerat mot Fortnox dokumentation

Den 8 december 2026 kontrollerades kopplingen mot Fortnox OpenAPI-specifikation och guiderna om behörighet, scopes och rate limits. Sökvägar, fältnamn och scopenamn stämmer. Två saker rättades:

- **Betalning av leverantörsfaktura:** Fortnox har inget fält för bankkonto på betalningen. Kontot styrs av betalsättet, så Bok väljer det betalsätt i Fortnox som bokför på bankkontot (bankgiro först). Finns inget sådant stoppas betalningen med ett tydligt fel.
- **Kopplingen:** PKCE skickas alltid, eftersom Fortnox kräver det om det är påslaget för appen. Med `FORTNOX_SERVICE_ACCOUNT=1` kopplas bolaget som servicekonto. Det kräver att servicekonto är påslaget för appen och att en systemadministratör i bolaget godkänner.

Leverantörer söks nu med Fortnox filter på organisationsnummer.

Det som återstår går bara att se i ett riktigt bolag. Det är markerat `VERIFIERA` i `src/fortnox/`:

1. Om refresh-token roterar. Bok sparar alltid den nya, så det fungerar i båda fallen.
2. Om raderna för 2440 och 2641 ska skickas med när en leverantörsfaktura skapas.
3. Att vårt id i `Comments` och `Description` syns när posten läses tillbaka.
4. Att betalningens `InvoiceNumber` ska vara fakturans löpnummer (`GivenNumber`).

## Måste göras innan riktiga klientdata

- Tvåfaktorsinloggning eller SSO för byråns konsulter, och ett sätt att bjuda in användare (i dag via databasen).
- Spärren mot lösenordsgissning ligger i minnet och behöver delas om flera servrar körs.
- Objektlagring i EU med objektlås i stället för lokal disk.
- Nyckel i KMS i stället för `TOKEN_ENC_KEY`.
- Mätning av tolkningen på riktiga fakturor innan något går automatiskt.
- Avtal för LLM-leverantören.
