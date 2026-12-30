# Pénzügyi Követő – útmutató Claude-nak

Személyes pénzügyi követő webapp. A felhasználó magyar, mindig magyarul válaszolj.

## Legfontosabb szabályok

- **Ez a repó (`kosztelp/penzugy`) NYILVÁNOS.** Soha ne kerüljön ide pénzügyi adat: `financedata*.json`, `prices.json`, `history.json`, `*.db`, mentések, exportok, valódi számlanevek, összegek, tokenek. A `.gitignore` ezeket kizárja; ne kerüld meg.
- Az adatok a **privát** `kosztelp/data` repóban vannak. Onnan semmit ne másolj ide.
- Tokent soha ne kérj a chatben. A felhasználó csak az appba írja be.
- Commitolni és pusholni csak akkor szabad, ha a felhasználó kéri.
- Pontosság > gyorsaság. Ha valamit nem tudsz biztosan, mondd ki. Jelöld: „biztos”, „valószínű”, „bizonytalan”. Legfeljebb 1–3 célzott kérdést tegyél fel egyszerre.

## Felépítés

Statikus SPA GitHub Pages-en: https://kosztelp.github.io/penzugy/ – nincs szerver, nincs build lépés a futtatáshoz.

- `index.html` – a teljes UI (Tailwind osztályokkal), szigorú CSP metatag. Engedélyezett `connect-src`: `https://api.github.com`, `https://open.er-api.com`. Új külső kapcsolatnál a CSP-t is bővíteni kell.
- `store.js` – a `Store` IIFE. A böngészőben emulálja a korábbi Flask `/api/...` végpontokat (`Store.request(url, options)` router), és a GitHub Contents API-n át olvassa/írja a privát repót.
  - Írás: PUT `sha`-val. 409/422 = ütközés → a `mutate()` újratölt és újra alkalmazza a módosítást, legfeljebb 3-szor. Olvasás `cache: 'no-store'`.
  - localStorage kulcsok: `pk_token`, `pk_cfg` (owner `kosztelp`, repo `data`, path `financedata.json`, branch `main`), `pk_token_exp_auto` (a `github-authentication-token-expiration` válaszfejlécből, ha a böngésző látja), `pk_token_exp_manual`.
  - PIN-zár (opcionális, eszközönként): bekapcsolva a token `pk_token` helyett `pk_token_enc`-ben van (v2: egy véletlen adatkulcs (DEK) titkosítja a tokent; a DEK-et a PIN-ből származó kulcs nyitja: PBKDF2-SHA256 600k → AES-GCM; a régi v1 rekordot az első PIN-es feloldás alakítja át), feloldás után csak memóriában. Face ID / ujjlenyomat (opcionális, a PIN mellé): WebAuthn passkey PRF-kiegészítéssel; a PRF-kimenetből HKDF-fel készült kulcs a DEK-et titkosítja (`pk_token_bio`). PRF nélküli eszközön nem kapcsolható be (nincs titkosítás nélküli „kapu”). A PIN kikapcsolása a Face ID-t is törli. Egyéb kulcsok: `pk_lock_timeout` (mp, alap 60), `pk_lock_fails`, `pk_lock_until` (5 hiba után növekvő várakozás). Zároláskor az app újratölt (`lockNow`); háttérbe kerüléskor `pk-privacy` osztály rejti a tartalmat; 5 perc tétlenség után is zárol. Elfelejtett PIN → kijelentkezés.
  - Fontos függvények: `load`, `reloadPrices`, `triggerPriceUpdate`, `exportJson`, `exportCsv`, `connect` (hibánál visszaállítja a régi tokent/beállítást), `logout`, `tokenInfo`, `setManualExpiry`.
- `app.js` – UI-logika. Az `api()` a `Store.request`-et hívja, hitelesítési hibánál bejelentkező ablakot nyit. Nézetek, köztük a Beállítások (`view-settings`): token cseréje és lejárata (figyelmeztetés ≤14 napnál), exportok (CSV/JSON), adatrepó megnyitása, kijelentkezés. Mobilon a `switchTab` bezárja az oldalsávot. A „Tervezés” fül (`view-goals`) egy helyen mutatja a célokat (archívummal), a várható bevételeket és kiadásokat, a realizált eredményt, alatta a Bevételeket és a Kifizetett kiadásokat. A célokon kívül minden rész összecsukható; a várható bevétel/kiadás és a realizált eredmény alapból nyitva, az összecsukottakat a `pk_closed_sections` localStorage-kulcs jegyzi meg (`setupSections`).
- `css/tailwind.css` – lefordított Tailwind v3 (3.4.x). `css/style.css` – saját stílusok.
- `vendor/` – helyben tárolt Chart.js 4 és Font Awesome Free 6 (csak woff2). Nincs CDN.
- `manifest.webmanifest`, `icons/` – PWA (telefonon „hozzáadás a kezdőképernyőhöz”).

### Tailwind újrafordítása

Ha új Tailwind osztályt használsz az `index.html`-ben vagy az `app.js`-ben, fordítsd újra:

```
npx tailwindcss@3 -c tailwind.config.js -i src/tailwind.input.css -o css/tailwind.css --minify
```

## Az adatrepó (`kosztelp/data`, privát)

- `financedata.json` – a fő adatfájl:
  `{version, seq{}, institutions[{id,name}], accounts[...], goals[], income[], transfers[], expected[], expenses[], realized[]}`
  - Egy intézmény (bank, pl. Revolut) alatt több alszámla van (`institution_id`).
  - `accounts` mezők: `id, institution_id, type, description, kind (manual|stock|bond), balance (csak manual), currency, is_persely, is_befektetes, ticker, quantity, manual_price, principal, start_date, maturity_date, rates_text, interest_mode, exclude_total` (`exclude_total: true` = szemikonnal kihagyva az összesítésből; csak akkor van jelen, ha igaz).
  - `expected` (várható bevételek, nem számít az egyenlegbe): `{id, account_id, amount, date (következő alkalom), day, category, note, kind (income|expense), repeat (none|monthly), remaining (null = folyamatos)}`. Végpontok: `POST expected/:id/receive` (bevételnél bevétel lesz belőle, kiadásnál levonja a számláról és `expenses`-be naplózza; ismétlődőnél a következő hónapra lép, a napot megtartva, hónapvégre igazítva), `POST expected/:id/skip`.
  - `expenses` – kifizetett várható kiadások naplója (`DELETE expenses/:id` visszaírja az összeget a számlára). Kiadási kategóriák: `EXPENSE_CATEGORIES` a `store.js`-ben.
  - `realized` – realizált nyereség/veszteség naplója: `{id, name, amount (előjeles, veszteség < 0), currency, account_id|null, account_label, date, note}`. Csak napló: egyenleget és vagyont nem módosít. Éves és teljes nettó összesítés HUF-ban, mai árfolyamon.
  - `goals[].archived` ('YYYY-MM-DD') + `archived_amount`: kézzel archivált (teljesült vagy lejárt) cél, `PATCH goals/:id {archived}`; visszaállítható.
  - `goals[].stages` (opcionális): `[{name, amount, deadline?: 'YYYY-MM'}]` – halmozott mérföldkövek, mindegyik < `target_amount`, összeg szerint rendezve. A kártyán lecsukható lista; a nyitott célok azonosítói a `pk_open_stages` localStorage-kulcsban (alapból csukva).
  - A fejléc „Teljes vagyon” tooltipje (`renderWealthTooltip`): várható összeg a következő két hó 10-ére (vagyon + várható bevételek − várható kiadások), változás a `history` alapján, megoszlás, kihagyott alszámlák.
  - Kötvény (FixMÁP/Bónusz jellegű): napi időarányos kamat (tényleges napok / 365), kifizetés vagy tőkésítés (`interest_mode`); febr. 29. → 28-ként kezelve.
- `prices.json` – `{rates, quotes{ticker:{price,currency,name,updated_at}}, errors, updated_at}`.
- `history.json` – napi vagyon-pillanatképek (Europe/Budapest dátum): `{date, total_huf, befektetes_huf, persely_huf, folyopenz_huf, accounts?: {id: {huf, cat}}}`. Az összegek minden alszámlát tartalmaznak; ha van `accounts` bontás (2026-12-20-tól; a 2026-12-19-i pontba utólag beírva a babaszámla), a `GET history` az összegekből kivonja az `exclude_total` alszámlák értékét. A bontás lehet részleges is; a bontás nélküli pontok változatlanok.
- `scripts/update_prices.py` + `.github/workflows/arfolyam.yml` – GitHub Action, naponta (`cron: '47 21 * * *'`) és kézi indításra (`workflow_dispatch`). Árfolyamok: open.er-api; részvényárak: Yahoo chart végpont (GBp → GBP). `arfolyam-bot` néven commitol.
  - Az app frissítés gombja ezt a workflow-t indítja, ehhez a tokennek „Actions: Read and write” jog kell (a „Contents: Read and write” mellett).
- A `data` repóba egy másik projekt is ír (`workout-tracker/`, `strava.yml`, `scripts/strava_send.py`). Ezekhez ne nyúlj.

## Előzmények

- Korábban helyi Flask + SQLite app volt (`C:\Users\Asus\Documents\PenzugyiKoveto`). Az adatokat átvittük a `data` repóba; a helyi verziót már nem használjuk, mert nem szinkronizál.
- Tesztelés eddig: Playwright, mockolt GitHub API-val (bejelentkezés, mentés, ütközéskezelés, exportok, mobilnézet).
