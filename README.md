# Bok

Automatisk bokföring för momsregistrerade aktiebolag, byggd för en redovisningsbyrå. Underlag kommer in via uppladdning, dra och släpp, mobilkameran eller e-post. Systemet tolkar, beslutar och bokför i **Fortnox**. Det som inte är säkert går till granskning hos en konsult eller som fråga till kunden.

| Mapp | Innehåll |
|---|---|
| `prototyp/index.html` | Klickbar prototyp av gränssnittet: kö, frågor till kund, period, regler, logg och kundapp. Öppna filen i webbläsaren. All data är syntetisk. |
| `backend/` | Node 22 och TypeScript: arbetsytan för konsulter, kundappen, bankmatchning, inloggning, PDF-tolkning, beslutsregler, Fortnox-koppling, utkorg utan dubbelbokning och API. Se `backend/README.md`. |

## Prova med demodata

Se "Prova lokalt med demodata" i `backend/README.md`. Det startar arbetsytan med en syntetisk byrå och en huvudbok i minnet i stället för Fortnox.

## Kom igång med backend

Kräver Node 22 och Postgres 16.

```bash
cd backend
npm install
cp .env.example .env
npm run migrate
npm test
```

## Köra på riktigt

Se `backend/DRIFT.md`: Docker Compose, uppläggning av eget bolag, Fortnox-verifiering, LLM och vägen från skuggläge till automatik.

## Status

- 165 tester, alla med syntetisk data. Arbetsytan och kundappen är dessutom provkörda i webbläsare på dator och mobil.
- Fortnox-kopplingen är kontrollerad mot Fortnox API-dokumentation men inte provad mot ett riktigt bolag. Det som återstår är markerat `VERIFIERA` i `backend/src/fortnox/`.
- LLM-steget i tolkningen är inte testat mot det riktiga API:t.
- Tolkningen är bara prövad på syntetiska fakturor.
