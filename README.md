# Bok

Automatisk bokföring för momsregistrerade aktiebolag, byggd för en redovisningsbyrå. Kunden laddar upp underlag, systemet tolkar, beslutar och bokför i **Fortnox**. Det som inte är säkert går till granskning hos en konsult eller som fråga till kunden.

| Mapp | Innehåll |
|---|---|
| `prototyp/index.html` | Klickbar prototyp av gränssnittet: kö, frågor till kund, period, regler, logg och kundapp. Öppna filen i webbläsaren. All data är syntetisk. |
| `backend/` | Node 22 och TypeScript: PDF-tolkning, beslutsregler, Fortnox-koppling, utkorg utan dubbelbokning och API. Se `backend/README.md`. |

## Kom igång med backend

Kräver Node 22 och Postgres 16.

```bash
cd backend
npm install
cp .env.example .env
npm run migrate
npm test
```

## Status

- 68 tester, alla med syntetisk data.
- Fortnox-kopplingen är inte verifierad mot det riktiga API:t. Allt som behöver kontrolleras är markerat `VERIFIERA` i `backend/src/fortnox/endpoints.ts`.
- LLM-steget i tolkningen är inte testat mot det riktiga API:t.
- Tolkningen är bara prövad på syntetiska fakturor.
