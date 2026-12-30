// Adattárolás a privát GitHub repóban (financedata.json) + a korábbi Python-szerver logikája.
// Az app.js a megszokott '/api/...' hívásokat küldi; ezeket itt, a böngészőben szolgáljuk ki.
// Semmilyen adat vagy jelszó nem kerül ebbe a (nyilvános) kódba: a token csak a böngészőben tárolódik.
'use strict';

const Store = (() => {
    const DEFAULTS = { owner: 'kosztelp', repo: 'data', path: 'financedata.json', branch: 'main' };
    const PRICES_PATH = 'prices.json';
    const HISTORY_PATH = 'history.json';
    const WORKFLOW_FILE = 'arfolyam.yml';
    const ACCOUNT_TYPES = ['Bank', 'Bróker', 'Állampapír', 'Készpénz'];
    const ACCOUNT_KINDS = ['manual', 'stock', 'bond'];
    const CURRENCIES = ['HUF', 'EUR', 'USD', 'GBP', 'CHF'];
    const EXPENSE_CATEGORIES = ['Lakhatás', 'Rezsi', 'Előfizetés', 'Biztosítás', 'Tanulás', 'Utazás', 'Vásárlás', 'Egészség', 'Adó / illeték', 'Egyéb'];
    const INCOME_CATEGORIES = ['Fizetés', 'Ösztöndíj', 'Zsebpénz', 'Eladás', 'Kamat / osztalék', 'Ajándék', 'Visszatérítés', 'Egyéb'];
    const TICKER_RE = /^[A-Z0-9.\-=^]{1,20}$/;
    const STALE_RATES_MS = 2 * 24 * 3600 * 1000;

    const EMPTY_DATA = () => ({
        version: 1, seq: {}, institutions: [], accounts: [], goals: [], income: [], transfers: [], expected: [], expenses: [], realized: []
    });

    let data = null;       // financedata.json tartalma
    let sha = null;        // a GitHubon lévő változat azonosítója (ütközésfigyeléshez)
    let prices = { rates: {}, quotes: {}, errors: {}, updated_at: null };
    let history = [];
    let liveRates = null;  // ha a háttérfeladat árfolyama régi, közvetlen lekérés (ha a böngésző engedi)
    let loadedAt = 0;

    // ------------------------------------------------------------ Beállítások
    function storageGet(key) {
        try { return localStorage.getItem(key); } catch (e) { return null; }
    }
    function storageSet(key, value) {
        try {
            if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, value);
            return true;
        } catch (e) { return false; }
    }
    function config() {
        let c = {};
        try { c = JSON.parse(storageGet('pk_cfg') || '{}') || {}; } catch (e) { c = {}; }
        return { ...DEFAULTS, ...c };
    }
    function setConfig(c) {
        storageSet('pk_cfg', JSON.stringify({ owner: c.owner, repo: c.repo, path: c.path, branch: c.branch }));
    }

    // ------------------------------------------------------------ Képernyőzár (PIN, Face ID)
    // Ha be van kapcsolva, a token nem sima szövegként van a localStorage-ban: egy véletlen
    // adatkulcs (DEK) titkosítja ('pk_token_enc', v2). A DEK-et a PIN-ből származtatott kulcs
    // (PBKDF2-SHA256 → AES-GCM) nyitja, és opcionálisan egy passkey PRF-kimenete is
    // (Face ID / ujjlenyomat, 'pk_token_bio'). Feloldás után minden csak a memóriában van;
    // zároláskor az app újratölt. A v1 rekordot (a PIN-kulcs közvetlenül titkosította a
    // tokent) az első PIN-es feloldás v2-re alakítja.
    const PIN_ITER = 600000;
    const PIN_MIN = 6;
    let memToken = null;   // feloldott token
    let dekRaw = null;     // feloldott adatkulcs (32 bájt)
    const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
    const unb64 = str => Uint8Array.from(atob(str), ch => ch.charCodeAt(0));
    function readJson(k) {
        try { return JSON.parse(storageGet(k) || 'null'); } catch (e) { return null; }
    }
    const lockRecord = () => readJson('pk_token_enc');
    const bioRecord = () => readJson('pk_token_bio');
    const pinEnabled = () => !!lockRecord();
    const bioEnabled = () => pinEnabled() && !!bioRecord();
    const isLocked = () => pinEnabled() && memToken === null;
    const token = () => pinEnabled() ? memToken : storageGet('pk_token');

    function checkCrypto() {
        if (!(window.crypto && crypto.subtle)) fail('Ez a böngésző nem támogatja a titkosítást (csak HTTPS-en működik).', 400);
    }
    async function deriveKey(pin, salt, iter) {
        const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
            base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    }
    const aesKey = raw => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    async function seal(key, bytes) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
        return { iv: b64(iv), ct: b64(ct) };
    }
    async function unseal(key, box) {
        return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, key, unb64(box.ct)));
    }
    async function sealToken(t) {
        return seal(await aesKey(dekRaw), new TextEncoder().encode(t));
    }
    async function openToken(rec) {
        return new TextDecoder().decode(await unseal(await aesKey(dekRaw), rec));
    }
    // Új v2 rekord a PIN-hez (a meglévő DEK-et megtartja, így a Face ID érvényes marad)
    async function writePinRecord(pin, t) {
        if (!dekRaw) dekRaw = crypto.getRandomValues(new Uint8Array(32));
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const kp = await seal(await deriveKey(pin, salt, PIN_ITER), dekRaw);
        const tk = await sealToken(t);
        return storageSet('pk_token_enc', JSON.stringify({ v: 2, iter: PIN_ITER, salt: b64(salt), kp, iv: tk.iv, ct: tk.ct }));
    }
    // Token mentése: zár mellett titkosítva, egyébként a régi módon
    async function storeToken(t) {
        if (!pinEnabled()) return storageSet('pk_token', t);
        const rec = lockRecord();
        if (!dekRaw || rec.v !== 2) fail('Előbb oldd fel a zárat.', 401);
        const tk = await sealToken(t);
        if (!storageSet('pk_token_enc', JSON.stringify({ ...rec, iv: tk.iv, ct: tk.ct }))) return false;
        memToken = t;
        return true;
    }

    function lockWait() {
        const until = Number(storageGet('pk_lock_until') || 0);
        return Math.max(0, until - Date.now());
    }
    function countFail() {
        // 5 hibás próbálkozás után egyre hosszabb várakozás (30 mp, 1 perc, 2 perc … legfeljebb 1 óra)
        const fails = Number(storageGet('pk_lock_fails') || 0) + 1;
        storageSet('pk_lock_fails', String(fails));
        if (fails >= 5) storageSet('pk_lock_until', String(Date.now() + Math.min(3600, 30 * 2 ** (fails - 5)) * 1000));
    }
    function unlocked(t) {
        memToken = t;
        storageSet('pk_lock_fails', null);
        storageSet('pk_lock_until', null);
    }
    async function unlock(pin) {
        checkCrypto();
        const rec = lockRecord();
        if (!rec) return;
        const wait = lockWait();
        if (wait) fail(`Túl sok hibás próbálkozás. Várj még ${Math.ceil(wait / 1000)} másodpercet.`, 429);
        const key = await deriveKey(pin || '', unb64(rec.salt), rec.iter || PIN_ITER);
        let t;
        try {
            if (rec.v === 2) {
                dekRaw = await unseal(key, rec.kp);
                t = await openToken(rec);
            } else {
                t = new TextDecoder().decode(await unseal(key, rec));
            }
        } catch (e) {
            countFail();
            fail('Hibás PIN.', 400);
        }
        if (rec.v !== 2) {
            dekRaw = null;
            await writePinRecord(pin, t);
        }
        unlocked(t);
    }
    // PIN bekapcsolása vagy cseréje (csak feloldott állapotban)
    async function setPin(pin) {
        checkCrypto();
        if (!pin || pin.length < PIN_MIN) fail(`A PIN legalább ${PIN_MIN} karakter legyen.`, 400);
        const t = token();
        if (!t) fail('Nincs token ezen az eszközön.', 400);
        if (!(await writePinRecord(pin, t))) fail('A böngésző nem engedi az adatok tárolását.', 400);
        memToken = t;
        storageSet('pk_token', null);
    }
    async function verifyPin(pin) {
        const rec = lockRecord();
        if (!rec) return;
        const saved = memToken;
        await unlock(pin);   // hibánál kivételt dob, és számolja a hibás próbálkozást
        memToken = saved;
    }
    async function removePin(currentPin) {
        await verifyPin(currentPin);
        if (!memToken) fail('Nincs token ezen az eszközön.', 400);
        if (!storageSet('pk_token', memToken)) fail('A böngésző nem engedi az adatok tárolását.', 400);
        storageSet('pk_token_enc', null);
        storageSet('pk_token_bio', null);
        dekRaw = null; memToken = null;
    }
    async function changePin(currentPin, newPin) {
        await verifyPin(currentPin);
        await setPin(newPin);
    }

    // ---- Face ID / ujjlenyomat (WebAuthn passkey + PRF kiegészítés)
    // A passkey PRF-kimenete (32 bájt, csak biometrikus azonosítás után adja ki az eszköz)
    // HKDF-fel AES-kulccsá alakítva titkosítja a DEK-et. Nincs szerver, a challenge véletlen:
    // a védelem a PRF-titkon alapul, nem az aláírás ellenőrzésén.
    async function bioAvailable() {
        try {
            return !!(window.PublicKeyCredential && crypto.subtle &&
                await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
        } catch (e) { return false; }
    }
    async function prfKey(out) {
        const base = await crypto.subtle.importKey('raw', out, 'HKDF', false, ['deriveKey']);
        return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new TextEncoder().encode('pk-bio-v1') },
            base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    }
    function webauthnError(e) {
        if (e && e.name === 'NotAllowedError') fail('A Face ID-s azonosítás megszakadt vagy nem sikerült.', 400);
        if (e && e.status) throw e;
        fail('Face ID hiba: ' + ((e && e.message) || e), 400);
    }
    async function prfGet(credId, prfSalt) {
        let cred;
        try {
            cred = await navigator.credentials.get({ publicKey: {
                challenge: crypto.getRandomValues(new Uint8Array(32)),
                allowCredentials: [{ type: 'public-key', id: credId }],
                userVerification: 'required',
                timeout: 60000,
                extensions: { prf: { eval: { first: prfSalt } } },
            } });
        } catch (e) { webauthnError(e); }
        const r = cred && cred.getClientExtensionResults().prf;
        const out = r && r.results && r.results.first;
        if (!out) fail('Ez az eszköz vagy böngésző nem adja ki a Face ID-hez szükséges kulcsot (PRF). Használd a PIN-t.', 400);
        return out;
    }
    async function enableBio() {
        checkCrypto();
        if (!pinEnabled()) fail('Előbb kapcsold be a PIN-t.', 400);
        if (!dekRaw || lockRecord().v !== 2) fail('Előbb oldd fel a zárat.', 401);
        if (!(await bioAvailable())) fail('Ezen az eszközön nem érhető el Face ID / ujjlenyomat a böngészőben.', 400);
        const prfSalt = crypto.getRandomValues(new Uint8Array(32));
        let cred;
        try {
            cred = await navigator.credentials.create({ publicKey: {
                rp: { name: 'Pénzügyi Követő' },
                user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'Pénzügyi Követő', displayName: 'Pénzügyi Követő' },
                challenge: crypto.getRandomValues(new Uint8Array(32)),
                pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
                authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
                timeout: 60000,
                extensions: { prf: { eval: { first: prfSalt } } },
            } });
        } catch (e) { webauthnError(e); }
        const r = cred.getClientExtensionResults().prf;
        if (!r || r.enabled === false) fail('Ez az eszköz vagy böngésző nem támogatja a Face ID-s titkosítást (PRF). A PIN továbbra is működik.', 400);
        const credId = new Uint8Array(cred.rawId);
        // Létrehozáskor nem minden böngésző adja vissza a PRF-kimenetet: ilyenkor még egy azonosítás kell
        const out = (r.results && r.results.first) || await prfGet(credId, prfSalt);
        const box = await seal(await prfKey(out), dekRaw);
        if (!storageSet('pk_token_bio', JSON.stringify({ v: 1, cred: b64(credId), prf: b64(prfSalt), iv: box.iv, ct: box.ct }))) {
            fail('A böngésző nem engedi az adatok tárolását.', 400);
        }
    }
    async function unlockBio() {
        checkCrypto();
        const rec = lockRecord(), bio = bioRecord();
        if (!rec || !bio) fail('A Face ID nincs bekapcsolva.', 400);
        if (rec.v !== 2) fail('Először egyszer oldd fel PIN-nel.', 400);
        const out = await prfGet(unb64(bio.cred), unb64(bio.prf));
        let t;
        try {
            dekRaw = await unseal(await prfKey(out), bio);
            t = await openToken(rec);
        } catch (e) {
            dekRaw = null;
            fail('A Face ID-s kulcs nem nyitja a zárat. Oldd fel PIN-nel, és kapcsold be újra a Face ID-t.', 400);
        }
        unlocked(t);
    }
    function disableBio() { storageSet('pk_token_bio', null); }

    function lock() {
        memToken = null; dekRaw = null;
        data = null; sha = null;
    }
    // Hány másodperc háttérben töltött idő után zároljon (0 = azonnal)
    function lockTimeout() {
        const v = Number(storageGet('pk_lock_timeout'));
        return Number.isFinite(v) && storageGet('pk_lock_timeout') !== null ? v : 60;
    }
    function setLockTimeout(sec) { storageSet('pk_lock_timeout', String(sec)); }

    // ------------------------------------------------------------ Token lejárata
    // A GitHub a lejárati időt a 'GitHub-Authentication-Token-Expiration' fejlécben küldi.
    // Ha a böngésző ezt nem engedi kiolvasni, a lejárat kézzel is megadható a Beállításokban.
    function parseExpiry(raw) {
        if (!raw) return null;
        const norm = raw.trim().replace(' UTC', 'Z').replace(' ', 'T').replace(/ ?([+-]\d{2})(\d{2})$/, '$1:$2');
        const d = new Date(norm);
        return isNaN(d) ? null : d.toISOString().slice(0, 10);
    }
    function noteTokenExpiry(res) {
        const exp = parseExpiry(res.headers.get('github-authentication-token-expiration'));
        if (exp) storageSet('pk_token_exp_auto', exp);
    }
    function tokenInfo() {
        const auto = storageGet('pk_token_exp_auto');
        const manual = storageGet('pk_token_exp_manual');
        const expires = auto || manual || null;
        let daysLeft = null;
        if (expires) {
            const today = new Date(todayIso() + 'T00:00:00Z');
            daysLeft = Math.round((new Date(expires + 'T00:00:00Z') - today) / 86400000);
        }
        return { hasToken: !!token(), expires, source: auto ? 'github' : manual ? 'manual' : null, daysLeft };
    }
    function setManualExpiry(iso) {
        if (iso && !/^\d{4}-\d{2}-\d{2}$/.test(iso)) fail('Érvénytelen dátum');
        storageSet('pk_token_exp_manual', iso || null);
    }
    const hasToken = () => !!token();

    // ------------------------------------------------------------ Hibák
    class ApiError extends Error {
        constructor(message, status = 400, extra = {}) {
            super(message);
            this.status = status;
            Object.assign(this, extra);
        }
    }
    const fail = (msg, status = 400) => { throw new ApiError(msg, status); };

    // ------------------------------------------------------------ GitHub API
    async function gh(method, url, body) {
        const t = token();
        if (!t) throw new ApiError('Nincs megadva GitHub-token', 401, { auth: true });
        let res;
        try {
            res = await fetch('https://api.github.com' + url, {
                method,
                cache: 'no-store',
                headers: {
                    Authorization: `Bearer ${t}`,
                    Accept: 'application/vnd.github+json',
                    'X-GitHub-Api-Version': '2022-11-28',
                    ...(body ? { 'Content-Type': 'application/json' } : {})
                },
                body: body ? JSON.stringify(body) : undefined
            });
        } catch (e) {
            throw new ApiError('A GitHub nem érhető el. Van internetkapcsolat?', 0);
        }
        noteTokenExpiry(res);
        if (res.status === 401) {
            throw new ApiError('A GitHub-token érvénytelen vagy lejárt. Adj meg újat.', 401, { auth: true });
        }
        return res;
    }

    function b64encode(str) {
        const bytes = new TextEncoder().encode(str);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return btoa(bin);
    }
    function b64decode(b64) {
        const bin = atob(b64.replace(/\s/g, ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    }
    const repoUrl = (c = config()) => `/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}`;
    const contentsUrl = (path, c = config()) =>
        `${repoUrl(c)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;

    // Visszatér: {json, sha} vagy null, ha a fájl nem létezik
    async function readFile(path) {
        const c = config();
        const res = await gh('GET', `${contentsUrl(path, c)}?ref=${encodeURIComponent(c.branch)}`);
        if (res.status === 404) return null;
        if (res.status === 403) fail('A tokennek nincs olvasási joga a data repóhoz (Contents: Read).', 403);
        if (!res.ok) fail(`GitHub hiba (${res.status}) a(z) ${path} olvasásakor`, res.status);
        const body = await res.json();
        let text;
        if (body.content) {
            text = b64decode(body.content);
        } else if (body.download_url || body.git_url) {
            // 1 MB fölötti fájlnál a tartalom nem jön a válaszban
            const raw = await gh('GET', `${repoUrl(c)}/git/blobs/${body.sha}`);
            text = b64decode((await raw.json()).content);
        } else {
            text = '';
        }
        try {
            return { json: text.trim() ? JSON.parse(text) : null, sha: body.sha };
        } catch (e) {
            fail(`A(z) ${path} nem érvényes JSON. Nézd meg a data repóban.`, 500);
        }
    }

    async function writeFile(path, obj, prevSha, message) {
        const c = config();
        const res = await gh('PUT', contentsUrl(path, c), {
            message,
            content: b64encode(JSON.stringify(obj, null, 2) + '\n'),
            branch: c.branch,
            ...(prevSha ? { sha: prevSha } : {})
        });
        if (res.status === 409 || res.status === 422) {
            throw new ApiError('Ütközés', 409, { conflict: true });
        }
        if (res.status === 403 || res.status === 404) {
            fail('A tokennek nincs írási joga a data repóhoz (Contents: Read and write).', 403);
        }
        if (!res.ok) fail(`GitHub hiba (${res.status}) mentéskor`, res.status);
        return (await res.json()).content.sha;
    }

    // ------------------------------------------------------------ Betöltés
    async function loadData() {
        const f = await readFile(config().path);
        if (f && f.json) {
            data = { ...EMPTY_DATA(), ...f.json };
            sha = f.sha;
        } else if (f) {
            data = EMPTY_DATA();
            sha = f.sha;
        } else {
            // A fájl még nincs meg: ellenőrizzük, hogy a repó elérhető-e
            const r = await gh('GET', repoUrl());
            if (r.status === 404 || r.status === 403) {
                fail('A data repó nem érhető el ezzel a tokennel. Ellenőrizd a repó nevét és a token jogosultságait.', 404);
            }
            data = EMPTY_DATA();
            sha = null; // az első mentés létrehozza
        }
    }

    async function loadSide() {
        const [p, h] = await Promise.all([
            readFile(PRICES_PATH).catch(() => null),
            readFile(HISTORY_PATH).catch(() => null)
        ]);
        prices = { rates: {}, quotes: {}, errors: {}, updated_at: null, ...(p && p.json ? p.json : {}) };
        history = h && Array.isArray(h.json) ? h.json : [];
    }

    async function fetchLiveRates() {
        const age = prices.updated_at ? Date.now() - new Date(prices.updated_at).getTime() : Infinity;
        if (Object.keys(prices.rates || {}).length && age < STALE_RATES_MS) return;
        try {
            const res = await fetch('https://open.er-api.com/v6/latest/HUF', { cache: 'no-store' });
            const j = await res.json();
            if (j && j.rates && Object.keys(j.rates).length) {
                liveRates = { rates: j.rates, updated_at: new Date().toISOString().slice(0, 16) };
            }
        } catch (e) { /* a böngésző nem engedte, vagy nincs net: marad a mentett árfolyam */ }
    }

    async function load() {
        await loadData();
        await loadSide();
        await fetchLiveRates();
        loadedAt = Date.now();
    }

    async function reloadPrices() {
        await loadSide();
        loadedAt = Date.now();
        return prices.updated_at;
    }

    // Módosítás: a függvényt a friss adat másolatán futtatjuk, majd elmentjük.
    // Ha közben máshol (pl. telefonon) mentettek, újratöltjük és még egyszer lefuttatjuk.
    async function mutate(fn, message) {
        for (let attempt = 0; attempt < 3; attempt++) {
            const draft = structuredClone(data);
            const result = fn(draft);
            try {
                sha = await writeFile(config().path, draft, sha, message);
                data = draft;
                return result;
            } catch (e) {
                if (e.conflict && attempt < 2) {
                    await loadData();
                    continue;
                }
                if (e.conflict) fail('Közben máshol is módosultak az adatok. Frissítsd az oldalt, és próbáld újra.', 409);
                throw e;
            }
        }
    }

    function nextId(d, coll) {
        d.seq = d.seq || {};
        const maxExisting = (d[coll] || []).reduce((m, x) => Math.max(m, x.id || 0), 0);
        d.seq[coll] = Math.max(d.seq[coll] || 0, maxExisting) + 1;
        return d.seq[coll];
    }

    // ------------------------------------------------------------ Ellenőrzők
    function num(body, key, label, required = true, minimum = null) {
        const val = body[key];
        if (val === undefined || val === null || String(val).trim() === '') {
            if (required) fail(`Hiányzik: ${label}`);
            return null;
        }
        const n = Number(String(val).trim().replace(',', '.'));
        if (!Number.isFinite(n)) fail(`Érvénytelen szám: ${label}`);
        if (minimum !== null && n < minimum) fail(`${label} nem lehet kisebb, mint ${minimum}`);
        return n;
    }
    function int(body, key, label, lo, hi) {
        const n = num(body, key, label);
        if (!Number.isInteger(n) || n < lo || n > hi) fail(`${label} ${lo} és ${hi} közötti egész szám legyen`);
        return n;
    }
    function text(body, key, label, required = true, maxLen = 100) {
        const val = String(body[key] ?? '').trim();
        if (required && !val) fail(`Hiányzik: ${label}`);
        if (val.length > maxLen) fail(`${label} legfeljebb ${maxLen} karakter lehet`);
        return val;
    }
    function dateField(body, key, label, required = true) {
        const val = String(body[key] ?? '').trim();
        if (!val) {
            if (required) fail(`Hiányzik: ${label}`);
            return null;
        }
        const d = new Date(val + 'T00:00:00Z');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(val) || isNaN(d) || d.toISOString().slice(0, 10) !== val) {
            fail(`Érvénytelen dátum: ${label}`);
        }
        return val;
    }
    function currency(body) {
        if (!CURRENCIES.includes(body.currency)) fail('Ismeretlen deviza');
        return body.currency;
    }
    function currencyAny(body) {
        const c = String(body.currency || '').trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(c)) fail('Érvénytelen deviza');
        return c;
    }
    const flag = v => (v && v !== '0' ? 1 : 0);

    // ------------------------------------------------------------ Kötvény
    function parseRates(textValue) {
        const parts = String(textValue || '').trim().split(/[;\s/]+/).filter(Boolean);
        if (!parts.length) throw new Error('Adj meg legalább egy kamatlábat');
        return parts.map(p => {
            const r = Number(p.replace(',', '.'));
            if (!Number.isFinite(r)) throw new Error('Érvénytelen kamatláb');
            if (r < 0 || r > 100) throw new Error('A kamatláb 0 és 100% között legyen');
            return r;
        });
    }
    const D = iso => new Date(iso + 'T00:00:00Z');
    const isoOf = d => d.toISOString().slice(0, 10);
    function addYears(d, n) {
        const r = new Date(Date.UTC(d.getUTCFullYear() + n, d.getUTCMonth(), d.getUTCDate()));
        if (r.getUTCMonth() !== d.getUTCMonth()) return new Date(Date.UTC(d.getUTCFullYear() + n, d.getUTCMonth(), 28));
        return r;
    }
    function todayIso() {
        const d = new Date();
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }

    // Kötvény aktuális értéke (napi arányos kamat, tényleges nap / 365).
    // payout: évente kifizetett kamat; capitalize: évente tőkésítődik, lejáratkor fizetik.
    function bondInfo(principal, startIso, rates, mode = 'payout', maturityIso = null, today = todayIso()) {
        const start = D(startIso), t = D(today), maturity = maturityIso ? D(maturityIso) : null;
        const end = maturity && maturity < t ? maturity : t;
        const matured = !!(maturity && t >= maturity);
        if (end <= start) {
            return { value: principal, accrued: 0, next_coupon: isoOf(addYears(start, 1)), matured: false, current_rate: rates[0] };
        }
        let value = principal, year = 0, periodStart = start;
        for (;;) {
            const rate = rates[Math.min(year, rates.length - 1)];
            const periodEnd = addYears(start, year + 1);
            if (periodEnd > end) {
                const base = mode === 'capitalize' ? value : principal;
                const days = Math.round((end - periodStart) / 86400000);
                const accrued = base * rate / 100 * days / 365;
                return {
                    value: value + accrued,
                    accrued: accrued + (mode === 'capitalize' ? value - principal : 0),
                    next_coupon: matured ? null : isoOf(periodEnd),
                    matured,
                    current_rate: rate
                };
            }
            if (mode === 'capitalize') value *= 1 + rate / 100;
            periodStart = periodEnd;
            year++;
        }
    }
    const bondOf = a => bondInfo(a.principal, a.start_date, parseRates(a.rates_text), a.interest_mode || 'payout', a.maturity_date);

    // ------------------------------------------------------------ Árfolyamok
    function currentRates() {
        const saved = prices.rates || {};
        const age = prices.updated_at ? Date.now() - new Date(prices.updated_at).getTime() : Infinity;
        if (Object.keys(saved).length && age < STALE_RATES_MS) {
            return { rates: saved, updated_at: prices.updated_at, source: 'live' };
        }
        if (liveRates) return { rates: liveRates.rates, updated_at: liveRates.updated_at, source: 'live' };
        if (Object.keys(saved).length) return { rates: saved, updated_at: prices.updated_at, source: 'stale' };
        return { rates: {}, updated_at: null, source: 'none' };
    }
    function toHuf(amount, cur, rates) {
        if (cur === 'HUF') return amount;
        const r = rates[cur];
        return r ? amount / r : null;
    }

    // ------------------------------------------------------------ Számlák nézete
    const institutionName = (d, id) => (d.institutions.find(i => i.id === id) || {}).name || '?';
    const accLabel = (d, a) => institutionName(d, a.institution_id) + (a.description ? ` – ${a.description}` : '');

    function effectiveCurrency(a) {
        if (a.kind === 'stock') {
            const q = (prices.quotes || {})[a.ticker];
            if (q && q.currency) return q.currency;
        }
        return a.currency;
    }

    function viewAccount(a, d = data) {
        const v = { ...a, name: institutionName(d, a.institution_id) };
        if (a.kind === 'stock') {
            const q = (prices.quotes || {})[a.ticker];
            const err = (prices.errors || {})[a.ticker] || null;
            if (q) {
                Object.assign(v, { last_price: q.price, currency: q.currency, security_name: q.name,
                                   price_updated: q.updated_at || prices.updated_at, price_error: err });
            } else if (a.manual_price != null) {
                Object.assign(v, { last_price: a.manual_price, price_updated: 'kézi ár', price_error: err });
            } else {
                Object.assign(v, { last_price: 0, price_updated: null,
                                   price_error: err || 'Még nincs árfolyam. A háttérfeladat a következő futáskor lekéri.' });
            }
            v.balance = (a.quantity || 0) * (v.last_price || 0);
        } else if (a.kind === 'bond') {
            try {
                const info = bondOf(a);
                v.balance = info.value;
                v.bond = { accrued: info.accrued, next_coupon: info.next_coupon, matured: info.matured, current_rate: info.current_rate };
            } catch (e) {
                v.bond = null;
            }
        }
        return v;
    }

    function computeTotals(rates) {
        const totals = { total: 0, befektetes: 0, persely: 0, folyopenz: 0 };
        const missing = new Set();
        data.accounts.filter(a => !a.exclude_total).map(a => viewAccount(a)).forEach(a => {
            const huf = toHuf(a.balance || 0, a.currency, rates);
            if (huf === null) { missing.add(a.currency); return; }
            totals.total += huf;
            if (a.is_befektetes) totals.befektetes += huf;
            else if (a.is_persely) totals.persely += huf;
            else totals.folyopenz += huf;
        });
        return { totals, missing: [...missing] };
    }

    // ------------------------------------------------------------ Validálás: számla
    function resolveInstitution(d, body) {
        const iid = body.institution_id;
        if (iid !== undefined && iid !== null && iid !== '' && iid !== 'new') {
            const inst = d.institutions.find(i => i.id === Number(iid));
            if (!inst) fail('Nincs ilyen intézmény');
            return inst.id;
        }
        const name = String(body.institution_name || body.name || '').trim();
        if (!name) fail('Válassz intézményt, vagy add meg az új intézmény nevét');
        if (name.length > 60) fail('Az intézmény neve legfeljebb 60 karakter lehet');
        return getOrCreateInstitution(d, name).id;
    }

    function getOrCreateInstitution(d, name) {
        const existing = d.institutions.find(i => i.name.toLocaleLowerCase('hu') === name.toLocaleLowerCase('hu'));
        if (existing) return existing;
        const inst = { id: nextId(d, 'institutions'), name };
        d.institutions.push(inst);
        return inst;
    }

    function parseAccount(body, existing) {
        if (!body || typeof body !== 'object') fail('Hibás kérés');
        if (!ACCOUNT_TYPES.includes(body.type)) fail('Ismeretlen típus');
        const kind = body.kind || 'manual';
        if (!ACCOUNT_KINDS.includes(kind)) fail('Ismeretlen követési mód');

        const out = {
            type: body.type,
            description: text(body, 'description', 'Alszámla neve', true, 100),
            is_persely: flag(body.is_persely),
            is_befektetes: flag(body.is_befektetes),
            kind,
            balance: null, currency: null,
            ticker: null, quantity: null, manual_price: null,
            principal: null, start_date: null, maturity_date: null, rates_text: null, interest_mode: null
        };

        if (kind === 'manual') {
            out.balance = num(body, 'balance', 'Egyenleg');
            out.currency = currency(body);
        } else if (kind === 'stock') {
            const ticker = String(body.ticker || '').trim().toUpperCase();
            if (!TICKER_RE.test(ticker)) fail('Érvénytelen ticker (pl. VWCE.DE, AAPL, OTP.BD)');
            out.ticker = ticker;
            out.quantity = num(body, 'quantity', 'Darabszám', true, 0);
            const manual = num(body, 'manual_price', 'Árfolyam', false, 0);
            const q = (prices.quotes || {})[ticker];
            if (manual !== null) {
                out.manual_price = manual;
                out.currency = currencyAny(body);
            } else if (existing && existing.ticker === ticker && existing.manual_price != null) {
                out.manual_price = existing.manual_price;
                out.currency = existing.currency;
            } else {
                out.currency = q ? q.currency : (/^[A-Z]{3}$/.test(String(body.currency || '')) ? body.currency : 'USD');
            }
            if (q) out.currency = q.currency;
        } else {
            out.principal = num(body, 'principal', 'Befektetett tőke', true, 0.01);
            out.start_date = dateField(body, 'start_date', 'Vásárlás dátuma');
            out.maturity_date = dateField(body, 'maturity_date', 'Lejárat', false);
            if (out.maturity_date && out.maturity_date <= out.start_date) fail('A lejárat legyen későbbi, mint a vásárlás');
            try { parseRates(body.rates_text); } catch (e) { fail(e.message); }
            out.rates_text = String(body.rates_text).trim();
            out.interest_mode = body.interest_mode || 'payout';
            if (!['payout', 'capitalize'].includes(out.interest_mode)) fail('Ismeretlen kamatfizetési mód');
            out.currency = currency(body);
        }
        return out;
    }

    function parseGoal(body) {
        if (!body || typeof body !== 'object') fail('Hibás kérés');
        const track = flag(body.track_total_wealth);
        return {
            name: text(body, 'name', 'Cél neve'),
            target_amount: num(body, 'target_amount', 'Cél összeg', true, 0.01),
            current_amount: num(body, 'current_amount', 'Jelenlegi összeg', !track) || 0,
            currency: currency(body),
            deadline_year: int(body, 'deadline_year', 'Év', 2000, 2100),
            deadline_month: int(body, 'deadline_month', 'Hónap', 1, 12),
            track_total_wealth: track,
            stages: parseStages(body)
        };
    }

    // Cél szakaszai: halmozott mérföldkövek (az összeg = ennyinél kész a szakasz), a cél összegénél kisebbek
    function parseStages(body) {
        const raw = body.stages == null ? [] : body.stages;
        if (!Array.isArray(raw)) fail('Hibás szakaszlista');
        if (raw.length > 20) fail('Legfeljebb 20 szakasz lehet');
        const target = Number(String(body.target_amount).replace(',', '.'));
        const stages = raw.map((st, i) => {
            if (!st || typeof st !== 'object') fail('Hibás szakasz');
            const label = `${i + 1}. szakasz`;
            const name = text(st, 'name', `${label} neve`, true, 60);
            const amount = num(st, 'amount', `${label} összege`, true, 0.01);
            const dl = String(st.deadline || '').trim();
            if (dl && !/^\d{4}-(0[1-9]|1[0-2])$/.test(dl)) fail(`${label}: érvénytelen határidő`);
            if (Number.isFinite(target) && amount >= target) fail(`${label} összege kisebb legyen a cél összegénél (az utolsó szakasz maga a cél)`);
            return dl ? { name, amount, deadline: dl } : { name, amount };
        });
        stages.sort((a, b) => a.amount - b.amount);
        return stages;
    }

    // ------------------------------------------------------------ Várható bevételek
    const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();   // m: 1-12
    // Következő havi időpont, az eredeti napot megtartva (31. → hónap utolsó napja)
    function nextMonthly(iso, day) {
        let [y, m] = iso.split('-').map(Number);
        m += 1; if (m > 12) { m = 1; y += 1; }
        const dd = Math.min(day, daysInMonth(y, m));
        return `${y}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    }
    function parseExpected(body) {
        if (!body || typeof body !== 'object') fail('Hibás kérés');
        const accountId = Number(body.account_id);
        if (!Number.isInteger(accountId)) fail('Válassz számlát');
        const date = dateField(body, 'date', 'Dátum');
        const repeat = body.repeat === 'monthly' ? 'monthly' : 'none';
        const kind = body.kind === 'expense' ? 'expense' : 'income';
        const cats = kind === 'expense' ? EXPENSE_CATEGORIES : INCOME_CATEGORIES;
        let remaining = null;
        if (repeat === 'monthly' && body.remaining != null && String(body.remaining).trim() !== '') {
            remaining = int(body, 'remaining', 'Alkalmak száma', 1, 600);
        }
        return {
            account_id: accountId,
            amount: num(body, 'amount', 'Összeg', true, 0.01),
            date,
            day: Number(date.slice(8, 10)),
            category: cats.includes(body.category) ? body.category : 'Egyéb',
            note: text(body, 'note', 'Megjegyzés', false, 200),
            kind,
            repeat,
            remaining
        };
    }
    // Realizált nyereség / veszteség: csak napló, egyenleget nem módosít. Az amount előjeles.
    function parseRealized(body) {
        if (!body || typeof body !== 'object') fail('Hibás kérés');
        const amount = num(body, 'amount', 'Összeg', true, 0.01);
        const accountId = body.account_id ? Number(body.account_id) : null;
        if (accountId !== null && !Number.isInteger(accountId)) fail('Érvénytelen számla');
        return {
            name: text(body, 'name', 'Megnevezés', true, 100),
            amount: body.kind === 'gain' ? amount : -amount,
            currency: currency(body),
            account_id: accountId,
            date: dateField(body, 'date', 'Dátum'),
            note: text(body, 'note', 'Megjegyzés', false, 200)
        };
    }
    function realizedLabel(d, accountId) {
        if (accountId === null) return null;
        const acc = d.accounts.find(a => a.id === accountId);
        if (!acc) fail('Nincs ilyen számla');
        return accLabel(d, acc);
    }
    function manualAccountOf(d, accountId) {
        const acc = d.accounts.find(a => a.id === accountId);
        if (!acc) fail('Nincs ilyen számla');
        if ((acc.kind || 'manual') !== 'manual') fail('Bevételt csak kézi egyenlegű számlához (bank, készpénz) lehet adni');
        return acc;
    }
    function addIncome(d, accountId, amount, date, category, note) {
        const acc = manualAccountOf(d, accountId);
        acc.balance = (acc.balance || 0) + amount;
        const tx = { id: nextId(d, 'income'), account_id: accountId, account_label: accLabel(d, acc),
                     date, amount, currency: acc.currency, category, note };
        d.income.push(tx);
        return tx;
    }
    // Kifizetett kiadás: levonja a számláról és naplózza
    function addExpense(d, accountId, amount, date, category, note) {
        const acc = manualAccountOf(d, accountId);
        acc.balance = (acc.balance || 0) - amount;
        d.expenses = d.expenses || [];
        const tx = { id: nextId(d, 'expenses'), account_id: accountId, account_label: accLabel(d, acc),
                     date, amount, currency: acc.currency, category, note };
        d.expenses.push(tx);
        return tx;
    }
    // Ismétlődőnél a következő alkalomra lép, egyébként (vagy az utolsó alkalom után) törli
    function advanceExpected(d, e) {
        if (e.repeat === 'monthly' && (e.remaining == null || e.remaining > 1)) {
            e.date = nextMonthly(e.date, e.day || Number(e.date.slice(8, 10)));
            if (e.remaining != null) e.remaining -= 1;
            return false;
        }
        d.expected.splice(d.expected.indexOf(e), 1);
        return true;
    }

    // ------------------------------------------------------------ Átvezetés segéd
    function applySide(d, acc, money, qty, sign) {
        const kind = acc.kind || 'manual';
        if (kind === 'manual') {
            acc.balance = (acc.balance || 0) + sign * money;
        } else if (kind === 'stock') {
            const newQty = (acc.quantity || 0) + sign * (qty || 0);
            if (newQty < -1e-9) fail(`Nincs ennyi darab: ${accLabel(d, acc)} (${acc.quantity} db van)`);
            acc.quantity = Math.max(newQty, 0);
        }
    }

    const fmtAmount = (n, cur) => `${new Intl.NumberFormat('hu-HU', { maximumFractionDigits: 2 }).format(n)} ${cur}`;

    // ------------------------------------------------------------ Végpontok
    async function request(url, options = {}) {
        if (!data) await load();
        const method = (options.method || 'GET').toUpperCase();
        let body = null;
        if (options.body) {
            try { body = JSON.parse(options.body); } catch (e) { fail('Hibás kérés'); }
        }
        const u = new URL(url, 'https://local.invalid');
        const m = u.pathname.match(/^\/api\/([a-z]+)(?:\/(\d+)(?:\/([a-z]+))?)?$/);
        if (!m) fail('Ismeretlen művelet', 404);
        const [, res, idStr, action] = m;
        const id = idStr ? Number(idStr) : null;
        const route = `${method} ${res}${id !== null ? '/:id' : ''}${action ? '/' + action : ''}`;

        switch (route) {
            case 'GET config':
                return { types: ACCOUNT_TYPES, currencies: CURRENCIES, income_categories: INCOME_CATEGORIES, expense_categories: EXPENSE_CATEGORIES };

            case 'GET rates':
                return currentRates();

            case 'GET quote': {
                const ticker = String(u.searchParams.get('ticker') || '').trim().toUpperCase();
                if (!TICKER_RE.test(ticker)) fail('Érvénytelen ticker (pl. VWCE.DE, AAPL, OTP.BD)');
                const q = (prices.quotes || {})[ticker];
                if (!q) {
                    fail(prices.errors && prices.errors[ticker]
                        ? prices.errors[ticker]
                        : 'Ehhez a tickerhez még nincs árfolyam. Mentés után a háttérfeladat pár perc alatt lekéri; addig megadhatsz kézi árat.', 404);
                }
                return q;
            }

            // ---------------- Intézmények
            case 'GET institutions':
                return [...data.institutions]
                    .map(i => ({ ...i, account_count: data.accounts.filter(a => a.institution_id === i.id).length }))
                    .sort((a, b) => a.name.localeCompare(b.name, 'hu'));

            case 'POST institutions': {
                const name = text(body || {}, 'name', 'Intézmény neve', true, 60);
                return mutate(d => {
                    const inst = getOrCreateInstitution(d, name);
                    return { status: 'success', id: inst.id, name: inst.name };
                }, `Intézmény: ${name}`);
            }

            case 'PUT institutions/:id': {
                const name = text(body || {}, 'name', 'Intézmény neve', true, 60);
                return mutate(d => {
                    const inst = d.institutions.find(i => i.id === id);
                    if (!inst) fail('Nincs ilyen intézmény', 404);
                    if (d.institutions.some(i => i.id !== id && i.name.toLocaleLowerCase('hu') === name.toLocaleLowerCase('hu'))) {
                        fail('Már van ilyen nevű intézmény');
                    }
                    inst.name = name;
                    return { status: 'success' };
                }, `Intézmény átnevezése: ${name}`);
            }

            case 'DELETE institutions/:id':
                return mutate(d => {
                    const idx = d.institutions.findIndex(i => i.id === id);
                    if (idx < 0) fail('Nincs ilyen intézmény', 404);
                    const n = d.accounts.filter(a => a.institution_id === id).length;
                    if (n) fail(`Az intézményben még ${n} alszámla van. Előbb azokat töröld vagy helyezd át.`);
                    d.institutions.splice(idx, 1);
                    return { status: 'success' };
                }, 'Intézmény törlése');

            // ---------------- Számlák
            case 'GET accounts':
                return data.accounts.map(a => viewAccount(a));

            case 'POST accounts': {
                const values = parseAccount(body);
                return mutate(d => {
                    const acc = { id: nextId(d, 'accounts'), institution_id: resolveInstitution(d, body), ...values };
                    d.accounts.push(acc);
                    return { status: 'success', id: acc.id, needs_quote: acc.kind === 'stock' && !(prices.quotes || {})[acc.ticker] };
                }, `Új alszámla: ${values.description}`);
            }

            case 'PUT accounts/:id': {
                const existing = data.accounts.find(a => a.id === id);
                if (!existing) fail('Nincs ilyen tétel', 404);
                const values = parseAccount(body, existing);
                return mutate(d => {
                    const acc = d.accounts.find(a => a.id === id);
                    if (!acc) fail('Nincs ilyen tétel', 404);
                    Object.assign(acc, values, { institution_id: resolveInstitution(d, body) });
                    return { status: 'success', needs_quote: acc.kind === 'stock' && !(prices.quotes || {})[acc.ticker] };
                }, `Alszámla módosítása: ${values.description}`);
            }

            // Szemikon: alszámla kihagyása az összesítésből (minden eszközön érvényes)
            case 'PATCH accounts/:id': {
                if (!body || typeof body.exclude_total !== 'boolean') fail('Hibás kérés');
                return mutate(d => {
                    const acc = d.accounts.find(a => a.id === id);
                    if (!acc) fail('Nincs ilyen tétel', 404);
                    if (body.exclude_total) acc.exclude_total = true; else delete acc.exclude_total;
                    return { status: 'success' };
                }, `${body.exclude_total ? 'Kihagyva' : 'Visszavéve'} az összesítésbe: ${accLabel(data, data.accounts.find(a => a.id === id) || {})}`);
            }

            case 'DELETE accounts/:id':
                return mutate(d => {
                    const idx = d.accounts.findIndex(a => a.id === id);
                    if (idx < 0) fail('Nincs ilyen tétel', 404);
                    d.accounts.splice(idx, 1);
                    return { status: 'success' };
                }, 'Alszámla törlése');

            // ---------------- Bevételek
            case 'GET income':
                return [...data.income].sort((a, b) => (b.date.localeCompare(a.date)) || b.id - a.id);

            case 'POST income': {
                if (!body || typeof body !== 'object') fail('Hibás kérés');
                const accountId = Number(body.account_id);
                if (!Number.isInteger(accountId)) fail('Válassz számlát');
                const amount = num(body, 'amount', 'Összeg', true, 0.01);
                const date = dateField(body, 'date', 'Dátum');
                const category = INCOME_CATEGORIES.includes(body.category) ? body.category : 'Egyéb';
                const note = text(body, 'note', 'Megjegyzés', false, 200);
                return mutate(d => {
                    const tx = addIncome(d, accountId, amount, date, category, note);
                    return { status: 'success', id: tx.id };
                }, `Bevétel: +${fmtAmount(amount, '')}`.trim());
            }

            // ---------------- Várható bevételek
            case 'GET expected':
                return (data.expected || []).map(e => {
                    const acc = data.accounts.find(a => a.id === e.account_id);
                    return { ...e, kind: e.kind || 'income', currency: acc ? acc.currency : null, account_label: acc ? accLabel(data, acc) : '(törölt számla)' };
                }).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);

            case 'POST expected': {
                const values = parseExpected(body);
                return mutate(d => {
                    d.expected = d.expected || [];
                    manualAccountOf(d, values.account_id);
                    const e = { id: nextId(d, 'expected'), ...values };
                    d.expected.push(e);
                    return { status: 'success', id: e.id };
                }, `Várható bevétel: +${fmtAmount(values.amount, '')}`.trim());
            }

            case 'PUT expected/:id': {
                const values = parseExpected(body);
                return mutate(d => {
                    const e = (d.expected || []).find(x => x.id === id);
                    if (!e) fail('Nincs ilyen tétel', 404);
                    manualAccountOf(d, values.account_id);
                    Object.assign(e, values);
                    return { status: 'success' };
                }, 'Várható bevétel módosítása');
            }

            case 'DELETE expected/:id':
                return mutate(d => {
                    const e = (d.expected || []).find(x => x.id === id);
                    if (!e) fail('Nincs ilyen tétel', 404);
                    d.expected.splice(d.expected.indexOf(e), 1);
                    return { status: 'success' };
                }, 'Várható bevétel törlése');

            // Megérkezett: rendes bevétel lesz belőle (az összeg és a dátum felülírható)
            case 'POST expected/:id/receive': {
                const b = body || {};
                return mutate(d => {
                    const e = (d.expected || []).find(x => x.id === id);
                    if (!e) fail('Nincs ilyen tétel', 404);
                    const amount = b.amount != null && String(b.amount).trim() !== '' ? num(b, 'amount', 'Összeg', true, 0.01) : e.amount;
                    const date = b.date ? dateField(b, 'date', 'Dátum') : e.date;
                    const isExpense = e.kind === 'expense';
                    const tx = (isExpense ? addExpense : addIncome)(d, e.account_id, amount, date, e.category, e.note);
                    const done = advanceExpected(d, e);
                    return { status: 'success', id: tx.id, done, next: done ? null : e.date };
                }, 'Várható tétel teljesült');
            }

            // Ez az alkalom elmarad: ismétlődőnél a következőre lép
            case 'POST expected/:id/skip':
                return mutate(d => {
                    const e = (d.expected || []).find(x => x.id === id);
                    if (!e) fail('Nincs ilyen tétel', 404);
                    const done = advanceExpected(d, e);
                    return { status: 'success', done, next: done ? null : e.date };
                }, 'Várható bevétel kihagyva');

            case 'DELETE income/:id':
                return mutate(d => {
                    const idx = d.income.findIndex(t => t.id === id);
                    if (idx < 0) fail('Nincs ilyen bevétel', 404);
                    const tx = d.income[idx];
                    const acc = d.accounts.find(a => a.id === tx.account_id);
                    const reverted = !!(acc && acc.currency === tx.currency && (acc.kind || 'manual') === 'manual');
                    if (reverted) acc.balance = (acc.balance || 0) - tx.amount;
                    d.income.splice(idx, 1);
                    return { status: 'success', reverted };
                }, 'Bevétel törlése');

            // ---------------- Átvezetések
            case 'GET transfers':
                return [...data.transfers].sort((a, b) => (b.date.localeCompare(a.date)) || b.id - a.id);

            case 'POST transfers': {
                if (!body || typeof body !== 'object') fail('Hibás kérés');
                const fromId = Number(body.from_id), toId = Number(body.to_id);
                if (!Number.isInteger(fromId) || !Number.isInteger(toId)) fail('Válaszd ki mindkét számlát');
                if (fromId === toId) fail('A forrás és a cél nem lehet ugyanaz a számla');
                return mutate(d => {
                    const src = d.accounts.find(a => a.id === fromId);
                    const dst = d.accounts.find(a => a.id === toId);
                    if (!src || !dst) fail('Nincs ilyen számla');
                    if (src.kind === 'bond' || dst.kind === 'bond') {
                        fail('Állampapír / kötvény nem lehet átvezetés része. Új vásárlást új tételként vegyél fel.');
                    }
                    const srcCur = effectiveCurrency(src), dstCur = effectiveCurrency(dst);
                    const amount = num(body, 'amount', 'Összeg', true, 0.01);
                    let toAmount;
                    if (srcCur === dstCur || dst.kind === 'stock') {
                        toAmount = num(body, 'to_amount', 'Jóváírt összeg', false, 0.01) ?? amount;
                    } else {
                        toAmount = num(body, 'to_amount', 'Jóváírt összeg (más deviza)', true, 0.01);
                    }
                    const fromQty = src.kind === 'stock' ? num(body, 'from_qty', 'Eladott darab', true, 0.000001) : null;
                    const toQty = dst.kind === 'stock' ? num(body, 'to_qty', 'Vásárolt darab', true, 0.000001) : null;
                    const date = dateField(body, 'date', 'Dátum');
                    const note = text(body, 'note', 'Megjegyzés', false, 200);

                    applySide(d, src, amount, fromQty, -1);
                    applySide(d, dst, toAmount, toQty, +1);
                    const t = {
                        id: nextId(d, 'transfers'), date,
                        from_id: fromId, from_label: accLabel(d, src), from_amount: amount, from_currency: srcCur, from_qty: fromQty,
                        to_id: toId, to_label: accLabel(d, dst), to_amount: toAmount, to_currency: dstCur, to_qty: toQty,
                        note
                    };
                    d.transfers.push(t);
                    return { status: 'success', id: t.id };
                }, 'Átvezetés');
            }

            case 'DELETE transfers/:id':
                return mutate(d => {
                    const idx = d.transfers.findIndex(t => t.id === id);
                    if (idx < 0) fail('Nincs ilyen átvezetés', 404);
                    const t = d.transfers[idx];
                    const skipped = [];
                    [[t.to_id, t.to_amount, t.to_qty, -1, t.to_label], [t.from_id, t.from_amount, t.from_qty, +1, t.from_label]]
                        .forEach(([accId, money, qty, sign, label]) => {
                            const acc = d.accounts.find(a => a.id === accId);
                            if (!acc) { skipped.push(label); return; }
                            applySide(d, acc, money, qty || 0, sign);
                        });
                    d.transfers.splice(idx, 1);
                    return { status: 'success', skipped };
                }, 'Átvezetés törlése');

            // ---------------- Célok
            case 'GET goals':
                return data.goals;

            case 'POST goals': {
                const values = parseGoal(body);
                return mutate(d => {
                    const g = { id: nextId(d, 'goals'), ...values };
                    d.goals.push(g);
                    return { status: 'success', id: g.id };
                }, `Új cél: ${values.name}`);
            }

            case 'PUT goals/:id': {
                const existing = data.goals.find(g => g.id === id);
                if (!existing) fail('Nincs ilyen cél', 404);
                const values = parseGoal({ ...existing, ...(body || {}) });
                return mutate(d => {
                    const g = d.goals.find(x => x.id === id);
                    if (!g) fail('Nincs ilyen cél', 404);
                    Object.assign(g, values);
                    return { status: 'success' };
                }, `Cél módosítása: ${values.name}`);
            }

            // Archiválás / visszaállítás (az archiváláskori összeget is elmenti, hogy később visszanézhető legyen)
            case 'PATCH goals/:id': {
                if (!body || typeof body.archived !== 'boolean') fail('Hibás kérés');
                const amt = body.archived && body.archived_amount != null ? Number(body.archived_amount) : null;
                return mutate(d => {
                    const g = d.goals.find(x => x.id === id);
                    if (!g) fail('Nincs ilyen cél', 404);
                    if (body.archived) {
                        g.archived = todayIso();
                        if (Number.isFinite(amt)) g.archived_amount = amt;
                    } else {
                        delete g.archived; delete g.archived_amount;
                    }
                    return { status: 'success' };
                }, `${body.archived ? 'Cél archiválva' : 'Cél visszaállítva'}: ${(data.goals.find(x => x.id === id) || {}).name || ''}`);
            }

            // ---------------- Kifizetett kiadások
            case 'GET expenses':
                return [...(data.expenses || [])].sort((a, b) => (b.date.localeCompare(a.date)) || b.id - a.id);

            case 'DELETE expenses/:id':
                return mutate(d => {
                    const list = d.expenses || [];
                    const idx = list.findIndex(t => t.id === id);
                    if (idx < 0) fail('Nincs ilyen kiadás', 404);
                    const tx = list[idx];
                    const acc = d.accounts.find(a => a.id === tx.account_id);
                    const reverted = !!(acc && acc.currency === tx.currency && (acc.kind || 'manual') === 'manual');
                    if (reverted) acc.balance = (acc.balance || 0) + tx.amount;
                    list.splice(idx, 1);
                    return { status: 'success', reverted };
                }, 'Kiadás törlése');

            // ---------------- Realizált eredmény (napló, az egyenleget nem érinti)
            case 'GET realized':
                return [...(data.realized || [])].sort((a, b) => (b.date.localeCompare(a.date)) || b.id - a.id);

            case 'POST realized': {
                const values = parseRealized(body);
                return mutate(d => {
                    d.realized = d.realized || [];
                    const r = { id: nextId(d, 'realized'), ...values, account_label: realizedLabel(d, values.account_id) };
                    d.realized.push(r);
                    return { status: 'success', id: r.id };
                }, values.amount < 0 ? 'Realizált veszteség rögzítése' : 'Realizált nyereség rögzítése');
            }

            case 'PUT realized/:id': {
                const values = parseRealized(body);
                return mutate(d => {
                    const r = (d.realized || []).find(x => x.id === id);
                    if (!r) fail('Nincs ilyen tétel', 404);
                    // Ha az eredeti számlát azóta törölték, a neve megmarad a naplóban
                    const orphan = values.account_id === null && r.account_id !== null && !d.accounts.some(a => a.id === r.account_id);
                    if (orphan) Object.assign(r, values, { account_id: r.account_id });
                    else Object.assign(r, values, { account_label: realizedLabel(d, values.account_id) });
                    return { status: 'success' };
                }, 'Realizált eredmény módosítása');
            }

            case 'DELETE realized/:id':
                return mutate(d => {
                    const list = d.realized || [];
                    const idx = list.findIndex(x => x.id === id);
                    if (idx < 0) fail('Nincs ilyen tétel', 404);
                    list.splice(idx, 1);
                    return { status: 'success' };
                }, 'Realizált eredmény törlése');

            case 'DELETE goals/:id':
                return mutate(d => {
                    const idx = d.goals.findIndex(g => g.id === id);
                    if (idx < 0) fail('Nincs ilyen cél', 404);
                    d.goals.splice(idx, 1);
                    return { status: 'success' };
                }, 'Cél törlése');

            // ---------------- Vagyontörténet
            case 'GET history': {
                // A napi pont összegei minden alszámlát tartalmaznak. Ha a pontban van alszámlánkénti érték
                // ('accounts': {id: {huf, cat}}, teljes vagy részleges), a szemikonnal kihagyott alszámlákat
                // kivonjuk belőle, így a grafikon is követi a szemikont. Bontás nélküli pontok változatlanok.
                const hidden = new Set(data.accounts.filter(a => a.exclude_total).map(a => String(a.id)));
                const list = history.filter(h => h && h.date).map(h => {
                    if (!h.accounts || typeof h.accounts !== 'object' || !hidden.size) return h;
                    const t = { date: h.date, total_huf: h.total_huf, befektetes_huf: h.befektetes_huf,
                                persely_huf: h.persely_huf, folyopenz_huf: h.folyopenz_huf };
                    Object.entries(h.accounts).forEach(([id, v]) => {
                        if (!hidden.has(id) || !v || !Number.isFinite(v.huf)) return;
                        t.total_huf -= v.huf;
                        const key = `${v.cat}_huf`;
                        if (Number.isFinite(t[key])) t[key] -= v.huf;
                    });
                    return t;
                }).sort((a, b) => a.date.localeCompare(b.date));
                const { totals, missing } = computeTotals(currentRates().rates);
                if (!missing.length && data.accounts.length) {
                    const today = { date: todayIso(), total_huf: totals.total, befektetes_huf: totals.befektetes,
                                    persely_huf: totals.persely, folyopenz_huf: totals.folyopenz };
                    if (list.length && list[list.length - 1].date === today.date) list[list.length - 1] = today;
                    else list.push(today);
                }
                return list;
            }
        }
        fail('Ismeretlen művelet', 404);
    }

    // ------------------------------------------------------------ Árfolyam-frissítés indítása
    async function triggerPriceUpdate() {
        const c = config();
        const res = await gh('POST', `${repoUrl(c)}/actions/workflows/${WORKFLOW_FILE}/dispatches`, { ref: c.branch });
        if (res.status === 204) return true;
        if (res.status === 403 || res.status === 404) {
            fail('Az árfolyam-frissítés kézi indításához a tokennek "Actions: Read and write" jog kell. A napi automatikus frissítés enélkül is működik.', 403);
        }
        fail(`Nem sikerült elindítani az árfolyam-frissítést (${res.status})`, res.status);
    }

    // ------------------------------------------------------------ Export
    function exportJson() {
        const payload = { exported_at: new Date().toISOString().slice(0, 19), ...data, history };
        return new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    }

    function exportCsv() {
        const rates = currentRates().rates;
        const q = v => {
            const s = String(v ?? '');
            return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const dec = v => (v === null || v === undefined || v === '' ? '' : String(v).replace('.', ','));
        const rows = [['Intézmény', 'Típus', 'Alszámla', 'Egyenleg', 'Deviza', 'Érték HUF', 'Persely', 'Befektetés',
                       'Ticker', 'Darab', 'Árfolyam']];
        data.accounts.map(a => viewAccount(a))
            .sort((a, b) => a.name.localeCompare(b.name, 'hu') || (a.description || '').localeCompare(b.description || '', 'hu'))
            .forEach(a => {
                const huf = toHuf(a.balance || 0, a.currency, rates);
                rows.push([a.name, a.type, a.description || '', dec((a.balance || 0).toFixed(2)), a.currency,
                           huf === null ? '' : huf.toFixed(0), a.is_persely ? 'igen' : '', a.is_befektetes ? 'igen' : '',
                           a.ticker || '', dec(a.quantity), dec(a.last_price)]);
            });
        // BOM + pontosvessző: a magyar Excel így nyitja meg helyesen
        return new Blob(['\ufeff' + rows.map(r => r.map(q).join(';')).join('\r\n')], { type: 'text/csv' });
    }

    // ------------------------------------------------------------ Kapcsolat ellenőrzése (belépéskor)
    async function connect(newToken, newCfg, newExpiry) {
        const prevToken = storageGet('pk_token'), prevEnc = storageGet('pk_token_enc'), prevMem = memToken;
        const prevCfg = storageGet('pk_cfg');
        const prevAuto = storageGet('pk_token_exp_auto'), prevManual = storageGet('pk_token_exp_manual');
        if (!newToken) fail('Add meg a tokent');
        // Új token: a régi token lejárati adatai már nem érvényesek
        storageSet('pk_token_exp_auto', null);
        storageSet('pk_token_exp_manual', newExpiry || null);
        if (!(await storeToken(newToken))) {
            fail('A böngésző nem engedi az adatok tárolását (privát mód?).', 400);
        }
        setConfig({ ...config(), ...newCfg });
        try {
            data = null;
            await load();
            return { isNew: sha === null };
        } catch (e) {
            storageSet('pk_token', prevToken);
            storageSet('pk_token_enc', prevEnc);
            memToken = prevMem;
            storageSet('pk_cfg', prevCfg);
            storageSet('pk_token_exp_auto', prevAuto);
            storageSet('pk_token_exp_manual', prevManual);
            data = null;
            throw e;
        }
    }

    function logout() {
        storageSet('pk_token', null);
        storageSet('pk_token_exp_auto', null);
        storageSet('pk_token_exp_manual', null);
        ['pk_token_enc', 'pk_token_bio', 'pk_lock_fails', 'pk_lock_until', 'pk_lock_timeout'].forEach(k => storageSet(k, null));
        memToken = null; dekRaw = null;
        data = null; sha = null;
    }

    return {
        request, load, reloadPrices, triggerPriceUpdate, exportJson, exportCsv,
        connect, logout, hasToken, config, tokenInfo, setManualExpiry,
        pinEnabled, isLocked, unlock, setPin, changePin, removePin, lock, lockTimeout, setLockTimeout,
        bioAvailable, bioEnabled, enableBio, unlockBio, disableBio,
        pinMin: PIN_MIN,
        dataUrl: () => {
            const c = config();
            return `https://github.com/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}`;
        },
        age: () => Date.now() - loadedAt,
        pricesUpdatedAt: () => prices.updated_at,
        isNewFile: () => sha === null,
        historyUrl: () => {
            const c = config();
            return `https://github.com/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}/commits/${encodeURIComponent(c.branch)}`;
        },
        // teszteléshez
        _bondInfo: bondInfo
    };
})();
