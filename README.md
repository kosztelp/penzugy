# Pénzügyi Követő

Személyes pénzügyi követő webapp: számlák és befektetések intézményenként, átvezetések, bevételek, pénzügyi célok és vagyongrafikon.

**Az app:** https://kosztelp.github.io/penzugy/

## Hogyan működik

- A repó csak a kódot tartalmazza, adatot nem. Az oldalt a GitHub Pages szolgálja ki.
- Az adatok egy külön, **privát** repóban vannak (`financedata.json`). Az app a böngészőből, a GitHub API-n keresztül olvassa és írja őket. Minden mentés egy commit, így a korábbi állapotok visszaállíthatók.
- Belépéshez egy *fine-grained* GitHub-token kell, amely csak az adatrepóhoz fér hozzá. A token kizárólag a böngésző helyi tárolójában van, nem kerül sehova máshova.
- A részvény-, ETF- és devizaárfolyamokat az adatrepóban egy napi GitHub Actions feladat kéri le (`prices.json`), és rögzíti a napi vagyon-pillanatképet is (`history.json`).

## Token létrehozása

1. GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token
2. Repository access: **Only select repositories** → csak az adatrepó
3. Permissions → Repository:
   - **Contents: Read and write** (kötelező)
   - **Actions: Read and write** (opcionális, az árfolyam kézi frissítéséhez)
4. A tokent az app belépő ablakába kell bemásolni, eszközönként egyszer.

Ha egy eszköz elveszik, a tokent a GitHubon vissza lehet vonni.

## Tudnivalók

- A részvényárfolyamok a Yahoo Finance nem hivatalos végpontjáról jönnek, amely előzetes értesítés nélkül megszűnhet. Ilyenkor kézi árfolyam adható meg.
- Az állampapírok értéke napi arányos kamatozással (tényleges nap / 365) számolódik, ami kis mértékben eltérhet a kibocsátó saját elszámolásától.

## Fejlesztés

Statikus oldal, nincs build lépés, kivéve a Tailwind CSS újragenerálását, ha új osztályok kerülnek a kódba:

```
npx tailwindcss@3 -c tailwind.config.js -i src/tailwind.input.css -o css/tailwind.css --minify
```

Helyi kipróbálás: `python -m http.server` a repó gyökerében, majd http://localhost:8000

Felhasznált könyvtárak (a `vendor/` mappában, licenceikkel): [Chart.js](https://www.chartjs.org/) (MIT), [Font Awesome Free](https://fontawesome.com/) (ikonok: CC BY 4.0, betűk: SIL OFL 1.1, kód: MIT).
