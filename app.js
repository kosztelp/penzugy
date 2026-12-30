let rates = {};
let ratesMeta = { updated_at: null, source: 'none' };
let accounts = [];
let goals = [];
let history = [];
let incomes = [];
let institutions = [];
let transfersLog = [];
let expectedList = [];
let expensesLog = [];
let realizedLog = [];
let expenseCategories = ['Egyéb'];
let wealthParts = { befektetes: 0, persely: 0, folyopenz: 0 };
let incomeCategories = ['Fizetés', 'Egyéb'];
let currencies = ['HUF', 'EUR', 'USD'];
let missingRates = new Set();   // devizák, amikhez nincs árfolyam
let historyChartInstance = null;

const plainFormatter = new Intl.NumberFormat('hu-HU', { maximumFractionDigits: 0 });
const currencyFormatters = {};

const BADGE_PERSELY = '<span class="bg-pink-100 text-pink-600 text-[10px] font-bold px-2 py-0.5 rounded-full ml-2 uppercase tracking-wide">Persely</span>';
const BADGE_BEFEKTETES = '<span class="bg-amber-100 text-amber-600 text-[10px] font-bold px-2 py-0.5 rounded-full ml-2 uppercase tracking-wide">Befektetés</span>';

// ------------------------------------------------------------ Segédek

// Felhasználói szöveg biztonságos beillesztése HTML-be
function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    const colors = type === 'error'
        ? 'bg-red-600'
        : type === 'warning' ? 'bg-amber-500' : 'bg-emerald-600';
    el.className = `${colors} text-white px-4 py-3 rounded-xl shadow-lg text-sm max-w-xs transition-opacity duration-300`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; }, 3500);
    setTimeout(() => el.remove(), 4000);
}

// A korábbi szerverhívások helyett a Store (store.js) szolgálja ki a kéréseket,
// és a privát data repóba menti az adatokat.
async function api(url, options = {}) {
    try {
        return await Store.request(url, options);
    } catch (e) {
        if (e.auth) showLogin(e.message);
        throw e;
    }
}

// Helyi dátum ÉÉÉÉ-HH-NN formában (a toISOString UTC-t adna, éjfél körül rossz napot)
function localISODate(d = new Date()) {
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function jsonOptions(method, data) {
    return {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
    };
}

// HUF-ra váltás. null, ha nincs árfolyam (ilyenkor NEM számolunk 1:1-ben)
function convertToHUF(amount, currency) {
    if (currency === 'HUF') return amount;
    const rate = rates[currency];
    if (!rate) {
        missingRates.add(currency);
        return null;
    }
    return amount / rate;
}

function convertFromHUF(amountHuf, currency) {
    if (currency === 'HUF') return amountHuf;
    const rate = rates[currency];
    return rate ? amountHuf * rate : null;
}

function formatMoney(amount, currency) {
    if (amount === null || amount === undefined || isNaN(amount)) return '–';
    if (!currencyFormatters[currency]) {
        try {
            currencyFormatters[currency] = new Intl.NumberFormat('hu-HU', {
                style: 'currency',
                currency,
                maximumFractionDigits: currency === 'HUF' ? 0 : 2,
                minimumFractionDigits: 0
            });
        } catch (e) {
            currencyFormatters[currency] = { format: v => plainFormatter.format(v) + ' ' + currency };
        }
    }
    return currencyFormatters[currency].format(amount);
}

// ------------------------------------------------------------ Betöltés

async function init() {
    setupModalClosing();
    setupSections();
    if (Store.isLocked()) {
        showLock();
        return;
    }
    if (!Store.hasToken()) {
        showLogin();
        return;
    }
    setSyncStatus('Betöltés a GitHubról…');
    try {
        await Store.load();
    } catch (e) {
        setSyncStatus('');
        if (e.auth || e.status === 404 || e.status === 403) showLogin(e.message);
        else showToast(e.message, 'error');
        return;
    }
    setSyncStatus('');
    try {
        const cfg = await api('/api/config');
        currencies = cfg.currencies;
        if (cfg.income_categories) incomeCategories = cfg.income_categories;
        if (cfg.expense_categories) expenseCategories = cfg.expense_categories;
        fillCurrencySelects();
    } catch (e) {
        showToast(e.message, 'error');
    }
    await fetchRates();
    await fetchData();
    renderSettingsInfo();
}

// ------------------------------------------------------------ Képernyőzár (PIN)

let hiddenAt = 0;
let lastActivity = Date.now();
let locking = false;
const IDLE_LOCK_MS = 5 * 60 * 1000;

function showLock() {
    document.getElementById('lockModal').classList.remove('hidden');
    document.getElementById('unlock-error').classList.add('hidden');
    const input = document.getElementById('unlock-pin');
    input.value = '';
    const bio = Store.bioEnabled();
    document.getElementById('unlock-bio').classList.toggle('hidden', !bio);
    // Face ID-nél rögtön megpróbálja (ha a böngésző gombnyomás nélkül nem engedi, marad a gomb)
    if (bio) unlockWithBio(true);
    else setTimeout(() => input.focus(), 50);
}

let bioBusy = false;
async function unlockWithBio(silent) {
    if (bioBusy) return;
    bioBusy = true;
    const err = document.getElementById('unlock-error');
    err.classList.add('hidden');
    try {
        await Store.unlockBio();
        document.getElementById('lockModal').classList.add('hidden');
        lastActivity = Date.now();
        init();
    } catch (ex) {
        if (!silent) {
            err.textContent = ex.message;
            err.classList.remove('hidden');
        }
    } finally {
        bioBusy = false;
    }
}

async function submitUnlock(e) {
    e.preventDefault();
    const btn = document.getElementById('unlock-submit');
    const err = document.getElementById('unlock-error');
    const input = document.getElementById('unlock-pin');
    btn.disabled = true;
    btn.textContent = 'Feloldás…';
    err.classList.add('hidden');
    try {
        await Store.unlock(input.value);
        input.value = '';
        document.getElementById('lockModal').classList.add('hidden');
        lastActivity = Date.now();
        init();
    } catch (ex) {
        input.value = '';
        err.textContent = ex.message;
        err.classList.remove('hidden');
        input.focus();
    } finally {
        btn.disabled = false;
        btn.textContent = 'Feloldás';
    }
}

function forgotPin() {
    if (!confirm('Az elfelejtett PIN nem állítható vissza. Kijelentkezel ezen az eszközön, és újra meg kell adnod a GitHub-tokent (az adataid a GitHubon maradnak). Folytatod?')) return;
    Store.logout();
    location.reload();
}

// Zároláskor újratölt, így a képernyőn és a memóriában sem marad adat
function lockNow() {
    if (!Store.pinEnabled()) return;
    locking = true;
    Store.lock();
    document.body.classList.add('pk-privacy');
    location.reload();
}

// Háttérbe kerüléskor azonnal elrejti a tartalmat (pl. az alkalmazásváltó előnézete elől),
// visszatéréskor a beállított idő után zárol
document.addEventListener('visibilitychange', () => {
    if (!Store.pinEnabled() || Store.isLocked()) return;
    if (document.hidden) {
        hiddenAt = Date.now();
        document.body.classList.add('pk-privacy');
        if (Store.lockTimeout() === 0) lockNow();
    } else if (Date.now() - hiddenAt >= Store.lockTimeout() * 1000) {
        lockNow();
    } else {
        document.body.classList.remove('pk-privacy');
        lastActivity = Date.now();
    }
});
['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach(ev =>
    document.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true, capture: true }));
setInterval(() => {
    if (Store.pinEnabled() && !Store.isLocked() && !document.hidden && Date.now() - lastActivity > IDLE_LOCK_MS) lockNow();
}, 15 * 1000);

function renderLockSettings() {
    const on = Store.pinEnabled();
    document.getElementById('nav-lock').classList.toggle('hidden', !on);
    const status = document.getElementById('lock-status');
    if (!status) return;
    status.innerHTML = on
        ? '<span class="text-emerald-700 font-semibold"><i class="fa-solid fa-circle-check mr-1"></i>Bekapcsolva ezen az eszközön.</span>'
        : 'Kikapcsolva ezen az eszközön.';
    document.getElementById('lock-on').classList.toggle('hidden', !on);
    document.getElementById('lock-off').classList.toggle('hidden', on);
    document.getElementById('lock-timeout').value = String(Store.lockTimeout());
    if (on) renderBioSettings();
}

async function renderBioSettings() {
    const status = document.getElementById('bio-status');
    const enabled = Store.bioEnabled();
    const available = enabled || await Store.bioAvailable();
    status.innerHTML = enabled
        ? '<span class="text-emerald-700 font-semibold"><i class="fa-solid fa-circle-check mr-1"></i>Bekapcsolva ezen az eszközön.</span> A PIN tartalékként továbbra is működik.'
        : available
            ? 'PIN helyett Face ID-vel (vagy ujjlenyomattal) is feloldhatod az appot. A token titkosítva marad; a kulcsot csak sikeres azonosítás után adja ki az eszköz.'
            : 'Ezen az eszközön vagy böngészőben nem érhető el.';
    document.getElementById('bio-enable').classList.toggle('hidden', enabled || !available);
    document.getElementById('bio-disable').classList.toggle('hidden', !enabled);
}

async function enableBio() {
    pinError('');
    const btn = document.getElementById('bio-enable');
    btn.disabled = true;
    try {
        await Store.enableBio();
        showToast('Face ID bekapcsolva');
    } catch (ex) {
        pinError(ex.message);
    } finally {
        btn.disabled = false;
    }
    renderLockSettings();
}

function disableBio() {
    if (!confirm('Kikapcsolod a Face ID-s feloldást ezen az eszközön? A PIN továbbra is működik.')) return;
    Store.disableBio();
    showToast('Face ID kikapcsolva');
    renderLockSettings();
}

function pinError(message) {
    const err = document.getElementById('pin-error');
    err.textContent = message || '';
    err.classList.toggle('hidden', !message);
}

function clearPinInputs() {
    ['pin-new', 'pin-new2', 'pin-cur', 'pin-chg', 'pin-chg2'].forEach(id => { document.getElementById(id).value = ''; });
}

async function enablePin(e) {
    e.preventDefault();
    pinError('');
    const a = document.getElementById('pin-new').value, b = document.getElementById('pin-new2').value;
    if (a !== b) return pinError('A két PIN nem egyezik.');
    try {
        await Store.setPin(a);
        clearPinInputs();
        showToast('PIN bekapcsolva');
    } catch (ex) {
        pinError(ex.message);
    }
    renderLockSettings();
}

async function changePin(e) {
    e.preventDefault();
    pinError('');
    const cur = document.getElementById('pin-cur').value;
    const a = document.getElementById('pin-chg').value, b = document.getElementById('pin-chg2').value;
    if (!a) return pinError('Add meg az új PIN-t.');
    if (a !== b) return pinError('A két új PIN nem egyezik.');
    try {
        await Store.changePin(cur, a);
        clearPinInputs();
        showToast('PIN megváltoztatva');
    } catch (ex) {
        pinError(ex.message);
    }
    renderLockSettings();
}

async function disablePin() {
    pinError('');
    const cur = document.getElementById('pin-cur').value;
    if (!cur) return pinError('A kikapcsoláshoz add meg a jelenlegi PIN-t.');
    if (!confirm('Kikapcsolod a PIN-zárat? A token ezután titkosítás nélkül lesz tárolva ezen az eszközön, és a Face ID-s feloldás is kikapcsol.')) return;
    try {
        await Store.removePin(cur);
        clearPinInputs();
        showToast('PIN kikapcsolva');
    } catch (ex) {
        pinError(ex.message);
    }
    renderLockSettings();
}

function saveLockTimeout() {
    Store.setLockTimeout(Number(document.getElementById('lock-timeout').value));
    showToast('Mentve');
}

// Ha az app a háttérből visszajön (pl. telefonon közben máshol módosítottál), friss adatot tölt
async function reloadIfStale() {
    if (locking || !Store.hasToken() || Store.age() < 60 * 1000) return;
    const openModal = ['accountModal', 'goalModal', 'incomeModal', 'transferModal', 'expectedModal', 'realizedModal']
        .some(id => !document.getElementById(id).classList.contains('hidden'));
    if (openModal) return; // ne írjuk felül az épp kitöltött űrlap alatti adatokat
    try {
        await Store.load();
        await fetchRates();
        await fetchData();
    } catch (e) { /* csendben: a következő próbálkozásnál újra */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) reloadIfStale(); });
window.addEventListener('focus', reloadIfStale);

function fillCurrencySelects() {
    document.querySelectorAll('select.currency-select').forEach(select => {
        const existing = new Set(Array.from(select.options).map(o => o.value));
        currencies.forEach(cur => {
            if (!existing.has(cur)) {
                const opt = document.createElement('option');
                opt.value = cur;
                opt.textContent = cur;
                select.appendChild(opt);
            }
        });
    });
}

async function fetchRates(refresh = false) {
    try {
        const data = await api('/api/rates' + (refresh ? '?refresh=1' : ''));
        rates = data.rates || {};
        ratesMeta = { updated_at: data.updated_at, source: data.source };
    } catch (e) {
        console.error('Nem sikerült lekérni az árfolyamokat', e);
        ratesMeta = { updated_at: null, source: 'none' };
    }
}

// Árfolyam-frissítés: a data repó háttérfeladatát (GitHub Actions) indítja, majd megvárja az eredményt
let priceUpdateRunning = false;
async function refreshRates(silent = false) {
    if (priceUpdateRunning) return;
    const before = Store.pricesUpdatedAt();
    try {
        await Store.triggerPriceUpdate();
    } catch (e) {
        if (!silent) showToast(e.message, 'warning');
        return;
    }
    priceUpdateRunning = true;
    if (!silent) showToast('Árfolyam-frissítés elindítva, kb. 1-2 perc');
    setSyncStatus('Árfolyamok frissítése…');
    try {
        for (const wait of [40, 30, 30, 30, 45, 60]) {
            await new Promise(r => setTimeout(r, wait * 1000));
            const after = await Store.reloadPrices().catch(() => before);
            if (after && after !== before) {
                await fetchRates();
                await fetchData();
                showToast('Árfolyamok frissítve');
                return;
            }
        }
        showToast('Az árfolyam-frissítés még fut vagy hibára futott. Nézd meg a data repó Actions fülén.', 'warning');
    } finally {
        priceUpdateRunning = false;
        setSyncStatus('');
    }
}

async function fetchData(refreshPrices = false) {
    try {
        // A bevétel-lista nem kritikus: ha hibát ad, a számlák és célok akkor is megjelennek
        [accounts, goals, incomes, transfersLog, institutions] = await Promise.all([
            api('/api/accounts'),
            api('/api/goals'),
            api('/api/income').catch(e => {
                console.error('Bevételek betöltése sikertelen', e);
                showToast('A bevételek nem tölthetők be.', 'warning');
                return [];
            }),
            api('/api/transfers').catch(e => {
                console.error('Átvezetések betöltése sikertelen', e);
                return [];
            }),
            api('/api/institutions').catch(e => {
                console.error('Intézmények betöltése sikertelen', e);
                return [];
            })
        ]);
        [expectedList, expensesLog, realizedLog] = await Promise.all([
            api('/api/expected').catch(() => []),
            api('/api/expenses').catch(() => []),
            api('/api/realized').catch(() => [])
        ]);
    } catch (e) {
        showToast(e.message, 'error');
        return;
    }
    missingRates = new Set();
    updateDashboard();
    renderAccounts();
    renderGoals();
    renderIncome();
    renderExpected();
    renderExpenses();
    renderRealized();
    renderTransfers();
    renderRatesInfo();
    renderTokenWarning();
    fetchHistory();
}

async function fetchHistory() {
    try {
        history = await api('/api/history');
    } catch (e) {
        history = [];
    }
    renderHistoryChart();
    renderWealthTooltip();
}

// ------------------------------------------------------------ Árfolyam infó

function renderRatesInfo() {
    const info = document.getElementById('rates-info');
    const warn = document.getElementById('rates-warning');
    const parts = [];
    ['EUR', 'USD'].forEach(cur => {
        if (rates[cur]) parts.push(`1 ${cur} = ${plainFormatter.format(1 / rates[cur])} Ft`);
    });
    const when = ratesMeta.updated_at ? ratesMeta.updated_at.replace('T', ' ') : 'nincs adat';
    info.innerHTML = parts.length
        ? `${esc(parts.join(' · '))}<br>Árfolyam: ${esc(when)} <button onclick="refreshRates()" class="text-indigo-500 hover:underline ml-1" title="Deviza- és részvényárak frissítése"><i class="fa-solid fa-rotate"></i></button>`
        : '';

    const messages = [];
    if (missingRates.size > 0) {
        messages.push(`<b>Nincs árfolyam ehhez: ${esc([...missingRates].join(', '))}.</b> Ezek a tételek kimaradnak az összesítésből, ezért a teljes vagyon a valósnál kevesebbet mutat. Ellenőrizd az internetkapcsolatot, majd <button onclick="refreshRates()" class="underline font-semibold">próbáld újra</button>.`);
    } else if (ratesMeta.source === 'cache' || ratesMeta.source === 'stale') {
        messages.push(`Nem sikerült friss árfolyamot lekérni, a legutóbbi mentett árfolyammal számolok (${esc(when)}). <button onclick="refreshRates()" class="underline font-semibold">Újrapróbálás</button>`);
    }
    const stale = accounts.filter(a => a.kind === 'stock' && a.price_error);
    if (stale.length) {
        messages.push(`Nem sikerült friss árfolyamot lekérni: ${esc(stale.map(a => a.ticker).join(', '))} – a legutóbbi ismert árral számolok. (${esc(stale[0].price_error)})`);
    }
    if (messages.length) {
        warn.innerHTML = '<i class="fa-solid fa-triangle-exclamation mr-2"></i>' + messages.join('<br>');
        warn.classList.remove('hidden');
    } else {
        warn.classList.add('hidden');
    }
}

// ------------------------------------------------------------ Áttekintés

function updateDashboard() {
    let totalHUF = 0;
    let totalBefektetes = 0;
    let totalPersely = 0;
    let totalFolyopenz = 0;

    const bankTotals = {};
    const currencyAccordionData = {};

    accounts.forEach(acc => {
        const valInHuf = convertToHUF(acc.balance, acc.currency);
        const v = acc.exclude_total ? 0 : (valInHuf ?? 0);
        totalHUF += v;

        if (acc.is_befektetes) totalBefektetes += v;
        else if (acc.is_persely) totalPersely += v;
        else totalFolyopenz += v;

        const groupName = acc.name;  // az intézmény neve
        if (!bankTotals[groupName]) bankTotals[groupName] = { totalHUF: 0, accounts: [] };
        bankTotals[groupName].totalHUF += v;
        bankTotals[groupName].accounts.push(acc);

        if (!currencyAccordionData[acc.currency]) {
            currencyAccordionData[acc.currency] = { totalOriginal: 0, totalHUF: 0, hasRate: valInHuf !== null, accounts: [] };
        }
        if (!acc.exclude_total) currencyAccordionData[acc.currency].totalOriginal += acc.balance;
        currencyAccordionData[acc.currency].totalHUF += v;
        currencyAccordionData[acc.currency].accounts.push(acc);
    });

    const totalEl = document.getElementById('total-wealth');
    totalEl.innerText = formatMoney(totalHUF, 'HUF') + (missingRates.size ? ' *' : '');
    totalEl.title = missingRates.size ? 'Hiányos: egyes devizákhoz nincs árfolyam' : '';

    wealthParts = { befektetes: totalBefektetes, persely: totalPersely, folyopenz: totalFolyopenz };
    renderWealthTooltip();

    renderAccordion(bankTotals);
    renderCurrencyAccordion(currencyAccordionData);
}

function accordionShell(container, id, titleHtml, rightHtml) {
    const div = document.createElement('div');
    div.className = 'border border-slate-200 rounded-xl overflow-hidden';

    const header = document.createElement('div');
    header.className = 'bg-slate-50 p-4 flex justify-between items-center cursor-pointer hover:bg-slate-100 transition-colors';
    header.onclick = () => toggleAccordionContent(id, header);
    header.innerHTML = `
        <span class="font-bold text-slate-700">${titleHtml}</span>
        <div class="flex items-center gap-3">
            <div>${rightHtml}</div>
            <i class="fa-solid fa-chevron-down text-slate-400 text-xs transition-transform"></i>
        </div>
    `;

    const content = document.createElement('div');
    content.id = id;
    content.className = 'hidden bg-white p-4 border-t border-slate-100';

    div.appendChild(header);
    div.appendChild(content);
    container.appendChild(div);
    return content;
}

function accountRow(labelHtml, acc) {
    const row = document.createElement('div');
    row.className = 'flex justify-between items-center gap-2 py-2 text-sm' + (acc.exclude_total ? ' opacity-50' : '');
    row.innerHTML = `
        <span class="text-slate-600 flex-1">${labelHtml}</span>
        <span class="font-medium text-slate-800 ${acc.exclude_total ? 'line-through' : ''}">${formatMoney(acc.balance, acc.currency)}</span>
        ${eyeButton(acc)}
    `;
    return row;
}

// Szemikon: az alszámla benne van-e az összesítésben
function eyeButton(acc) {
    return acc.exclude_total
        ? `<button onclick="toggleExclude(${acc.id}, false)" class="text-slate-400 hover:text-indigo-500 transition-colors p-1" title="Kihagyva az összesítésből – kattints a visszavételhez"><i class="fa-solid fa-eye-slash"></i></button>`
        : `<button onclick="toggleExclude(${acc.id}, true)" class="text-slate-400 hover:text-indigo-500 transition-colors p-1" title="Benne van az összesítésben – kattints a kihagyáshoz"><i class="fa-solid fa-eye"></i></button>`;
}

async function toggleExclude(id, exclude) {
    try {
        await api(`/api/accounts/${id}`, jsonOptions('PATCH', { exclude_total: exclude }));
        showToast(exclude ? 'Kihagyva az összesítésből' : 'Újra benne van az összesítésben');
        await fetchData();
    } catch (e) {
        showToast(e.message, 'error');
    }
}

function badges(acc) {
    return (acc.is_persely ? ' ' + BADGE_PERSELY : '') + (acc.is_befektetes ? ' ' + BADGE_BEFEKTETES : '');
}

function renderAccordion(bankTotals) {
    const container = document.getElementById('institution-accordion');
    container.innerHTML = '';

    if (Object.keys(bankTotals).length === 0) {
        container.innerHTML = '<p class="text-slate-500 text-sm">Nincsenek még intézmények rögzítve.</p>';
        return;
    }

    Object.keys(bankTotals)
        .sort((a, b) => bankTotals[b].totalHUF - bankTotals[a].totalHUF)
        .forEach((name, index) => {
            const item = bankTotals[name];
            const content = accordionShell(
                container,
                `acc-content-${index}`,
                esc(name),
                `<span class="font-semibold text-indigo-600">${formatMoney(item.totalHUF, 'HUF')}</span>`
            );
            item.accounts.forEach(acc => {
                let label = esc(acc.description || acc.ticker || acc.type);
                content.appendChild(accountRow(label + badges(acc), acc));
            });
        });
}

function renderCurrencyAccordion(currencyData) {
    const container = document.getElementById('currency-accordion');
    container.innerHTML = '';

    if (Object.keys(currencyData).length === 0) {
        container.innerHTML = '<p class="text-slate-500 text-sm">Nincsenek még rögzített devizák.</p>';
        return;
    }

    Object.keys(currencyData)
        .sort((a, b) => currencyData[b].totalHUF - currencyData[a].totalHUF)
        .forEach((curr, index) => {
            const item = currencyData[curr];
            let right = `<span class="font-semibold text-emerald-600">${formatMoney(item.totalOriginal, curr)}</span>`;
            if (curr !== 'HUF') {
                right += item.hasRate
                    ? ` <span class="text-xs text-slate-400 ml-2">(${formatMoney(item.totalHUF, 'HUF')})</span>`
                    : ' <span class="text-xs text-amber-600 ml-2">(nincs árfolyam)</span>';
            }
            const content = accordionShell(container, `curr-content-${index}`, esc(curr), right);
            item.accounts.forEach(acc => {
                let label = esc(acc.name);
                if (acc.type === 'Készpénz' || acc.description) {
                    label += ` - ${esc(acc.description || acc.type)}`;
                }
                content.appendChild(accountRow(label + badges(acc), acc));
            });
        });
}

function toggleAccordionContent(id, header) {
    const el = document.getElementById(id);
    el.classList.toggle('hidden');
    const icon = header && header.querySelector('.fa-chevron-down');
    if (icon) icon.classList.toggle('rotate-180', !el.classList.contains('hidden'));
}

// ------------------------------------------------------------ Vagyon-grafikon

function renderHistoryChart() {
    const canvas = document.getElementById('history-chart');
    const empty = document.getElementById('history-empty');
    const changeEl = document.getElementById('history-change');

    if (typeof Chart === 'undefined') {
        empty.textContent = 'A grafikon könyvtár nem töltődött be (internetkapcsolat szükséges).';
        empty.classList.remove('hidden');
        return;
    }

    if (history.length < 2) {
        empty.classList.remove('hidden');
        canvas.classList.add('hidden');
        changeEl.textContent = '';
        if (historyChartInstance) { historyChartInstance.destroy(); historyChartInstance = null; }
        return;
    }
    empty.classList.add('hidden');
    canvas.classList.remove('hidden');

    const first = history[0].total_huf;
    const last = history[history.length - 1].total_huf;
    const diff = last - first;
    const pct = first ? (diff / first) * 100 : 0;
    changeEl.className = 'text-sm font-semibold ' + (diff >= 0 ? 'text-emerald-600' : 'text-red-500');
    changeEl.textContent = `${diff >= 0 ? '+' : ''}${formatMoney(diff, 'HUF')} (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%) az első rögzítés óta`;

    const labels = history.map(h => h.date);
    const ds = (label, key, color, extra = {}) => ({
        label, data: history.map(h => h[key]), borderColor: color, backgroundColor: color,
        tension: 0.25, pointRadius: history.length > 60 ? 0 : 3, borderWidth: 2, ...extra
    });
    const data = {
        labels,
        datasets: [
            ds('Teljes vagyon', 'total_huf', '#4f46e5', { borderWidth: 3 }),
            ds('Befektetés', 'befektetes_huf', '#f59e0b'),
            ds('Persely', 'persely_huf', '#ec4899'),
            ds('Folyópénz', 'folyopenz_huf', '#94a3b8')
        ]
    };

    if (historyChartInstance) {
        historyChartInstance.data = data;
        historyChartInstance.update();
        return;
    }
    historyChartInstance = new Chart(canvas, {
        type: 'line',
        data,
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { position: 'bottom' },
                tooltip: { callbacks: { label: c => `${c.dataset.label}: ${formatMoney(c.parsed.y, 'HUF')}` } }
            },
            scales: {
                y: { ticks: { callback: v => plainFormatter.format(v) + ' Ft' } }
            }
        }
    });
}

// ------------------------------------------------------------ Számlák táblázat

function renderAccounts() {
    const list = document.getElementById('accounts-list');
    list.innerHTML = '';

    const textFilter = document.getElementById('filter-text').value.toLowerCase();
    const typeFilter = document.getElementById('filter-type').value;
    const currFilter = document.getElementById('filter-currency').value;
    const tagFilter = document.getElementById('filter-tag').value;
    const sortBy = document.getElementById('sort-by').value;
    const anyFilter = textFilter || typeFilter !== 'all' || currFilter !== 'all' || tagFilter !== 'all';

    const filtered = accounts.filter(acc => {
        if (textFilter) {
            const searchStr = `${acc.name} ${acc.description || ''} ${acc.type} ${acc.ticker || ''}`.toLowerCase();
            if (!searchStr.includes(textFilter)) return false;
        }
        if (typeFilter !== 'all' && acc.type !== typeFilter) return false;
        if (currFilter !== 'all' && acc.currency !== currFilter) return false;
        if (tagFilter === 'befektetes' && !acc.is_befektetes) return false;
        if (tagFilter === 'persely' && !acc.is_persely) return false;
        if (tagFilter === 'none' && (acc.is_befektetes || acc.is_persely)) return false;
        return true;
    });

    // Csoportosítás intézményenként (az üres intézmények is látszanak, ha nincs szűrés)
    const groups = new Map();
    institutions.forEach(i => groups.set(i.id, { inst: i, accounts: [], totalHUF: 0 }));
    filtered.forEach(acc => {
        if (!groups.has(acc.institution_id)) {
            groups.set(acc.institution_id, { inst: { id: acc.institution_id, name: acc.name }, accounts: [], totalHUF: 0 });
        }
        const g = groups.get(acc.institution_id);
        g.accounts.push(acc);
        if (!acc.exclude_total) g.totalHUF += convertToHUF(acc.balance, acc.currency) ?? 0;
    });

    const huf = a => convertToHUF(a.balance, a.currency) ?? 0;
    const bySort = sortBy === 'name-asc'
        ? (a, b) => (a.description || '').localeCompare(b.description || '', 'hu')
        : sortBy === 'value-asc' ? (a, b) => huf(a) - huf(b) : (a, b) => huf(b) - huf(a);
    const groupList = [...groups.values()]
        .filter(g => g.accounts.length || !anyFilter)
        .sort(sortBy === 'name-asc'
            ? (a, b) => a.inst.name.localeCompare(b.inst.name, 'hu')
            : sortBy === 'value-asc' ? (a, b) => a.totalHUF - b.totalHUF : (a, b) => b.totalHUF - a.totalHUF);

    if (groupList.length === 0) {
        list.innerHTML = '<tr><td colspan="4" class="text-center py-6 text-slate-500">Nincs találat a megadott szűrők alapján.</td></tr>';
        return;
    }

    groupList.forEach(g => {
        const head = document.createElement('tr');
        head.className = 'bg-slate-50 border-y border-slate-100';
        head.innerHTML = `
            <td class="py-3 px-3 font-bold text-slate-800" colspan="2"><i class="fa-solid fa-building-columns text-indigo-400 mr-2"></i>${esc(g.inst.name)}
                <span class="text-xs font-normal text-slate-400 ml-2">${g.accounts.length} alszámla</span></td>
            <td class="py-3 px-3 text-right font-bold text-indigo-600">${formatMoney(g.totalHUF, 'HUF')}</td>
            <td class="py-3 px-3 text-center">
                <div class="flex justify-center gap-2">
                    <button onclick="openAccountModal(null, ${g.inst.id})" class="text-slate-400 hover:text-emerald-600 transition-colors p-1" title="Új alszámla ebben az intézményben"><i class="fa-solid fa-plus"></i></button>
                    <button onclick="renameInstitution(${g.inst.id})" class="text-slate-400 hover:text-indigo-500 transition-colors p-1" title="Intézmény átnevezése"><i class="fa-solid fa-pen"></i></button>
                    ${g.accounts.length === 0 && !anyFilter ? `<button onclick="deleteInstitution(${g.inst.id})" class="text-slate-400 hover:text-red-500 transition-colors p-1" title="Üres intézmény törlése"><i class="fa-solid fa-trash"></i></button>` : ''}
                </div>
            </td>`;
        list.appendChild(head);

        g.accounts.sort(bySort).forEach(acc => {
            let nameDisplay = `<span class="text-slate-300 mr-1">└</span>${esc(acc.description || acc.type)}` + badges(acc)
                + (acc.exclude_total ? ' <span class="text-xs text-slate-400 whitespace-nowrap"><i class="fa-solid fa-eye-slash mr-1"></i>kihagyva</span>' : '');
            nameDisplay += autoDetails(acc);
            let balance = formatMoney(acc.balance, acc.currency);
            if (acc.currency !== 'HUF') {
                const h = convertToHUF(acc.balance, acc.currency);
                balance += `<br><span class="text-xs text-slate-400 font-normal">${h === null ? 'nincs árfolyam' : '≈ ' + formatMoney(h, 'HUF')}</span>`;
            }
            const tr = document.createElement('tr');
            tr.className = 'border-b border-slate-50 hover:bg-slate-50/50 transition-colors' + (acc.exclude_total ? ' opacity-50' : '');
            tr.innerHTML = `
                <td class="py-3 px-3 pl-8 font-medium text-slate-700">${nameDisplay}</td>
                <td class="py-3 px-3 text-slate-500 text-sm"><span class="bg-slate-100 px-2 py-1 rounded-md">${esc(acc.type)}</span></td>
                <td class="py-3 px-3 text-right font-semibold text-emerald-600">${balance}</td>
                <td class="py-3 px-3 text-center">
                    <div class="flex justify-center gap-2">
                        ${eyeButton(acc)}
                        ${acc.kind === 'bond' ? '' : `<button onclick="openTransferModal(${acc.id})" class="text-slate-400 hover:text-indigo-500 transition-colors p-1" title="Átvezetés innen"><i class="fa-solid fa-right-left"></i></button>`}
                        <button onclick="editAccount(${acc.id})" class="text-slate-400 hover:text-indigo-500 transition-colors p-1" title="Szerkesztés"><i class="fa-solid fa-pen"></i></button>
                        <button onclick="deleteAccount(${acc.id})" class="text-slate-400 hover:text-red-500 transition-colors p-1" title="Törlés"><i class="fa-solid fa-trash"></i></button>
                    </div>
                </td>
            `;
            list.appendChild(tr);
        });
    });
}

// ------------------------------------------------------------ Intézmények

function fillInstitutionSelect(selectedId) {
    const sel = document.getElementById('acc-institution');
    sel.innerHTML = '';
    [...institutions].sort((a, b) => a.name.localeCompare(b.name, 'hu')).forEach(i => {
        const opt = document.createElement('option');
        opt.value = i.id;
        opt.textContent = i.name;
        sel.appendChild(opt);
    });
    const opt = document.createElement('option');
    opt.value = 'new';
    opt.textContent = '+ Új intézmény…';
    sel.appendChild(opt);
    sel.value = selectedId != null && institutions.some(i => i.id === selectedId) ? selectedId
        : (institutions.length ? sel.options[0].value : 'new');
    checkNewInstitution();
}

function checkNewInstitution() {
    const isNew = document.getElementById('acc-institution').value === 'new';
    const input = document.getElementById('acc-institution-new');
    input.classList.toggle('hidden', !isNew);
    input.required = isNew;
    if (isNew) setTimeout(() => input.focus(), 30);
}

async function createInstitution() {
    const name = (prompt('Új intézmény neve (pl. Erste, Wise, Készpénz (otthon)):') || '').trim();
    if (!name) return;
    try {
        const res = await api('/api/institutions', jsonOptions('POST', { name }));
        showToast(`Intézmény kész: ${res.name}. Most vegyél fel alá egy alszámlát.`);
        await fetchData();
        openAccountModal(null, res.id);
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function renameInstitution(id) {
    const inst = institutions.find(i => i.id === id);
    const name = (prompt('Intézmény új neve:', inst ? inst.name : '') || '').trim();
    if (!name || (inst && name === inst.name)) return;
    try {
        await api('/api/institutions/' + id, jsonOptions('PUT', { name }));
        showToast('Intézmény átnevezve');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

async function deleteInstitution(id) {
    const inst = institutions.find(i => i.id === id);
    if (!confirm(`Biztosan törlöd az üres intézményt: ${inst ? inst.name : ''}?`)) return;
    try {
        await api('/api/institutions/' + id, { method: 'DELETE' });
        showToast('Intézmény törölve');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

// Választólista intézményenként csoportosítva (átvezetés, bevétel)
function fillGroupedAccountSelect(select, list, labelFn) {
    select.innerHTML = '';
    const groups = {};
    list.forEach(a => { (groups[a.name] = groups[a.name] || []).push(a); });
    Object.keys(groups).sort((a, b) => a.localeCompare(b, 'hu')).forEach(name => {
        const og = document.createElement('optgroup');
        og.label = name;
        groups[name].sort((a, b) => (a.description || '').localeCompare(b.description || '', 'hu')).forEach(a => {
            const opt = document.createElement('option');
            opt.value = a.id;
            opt.textContent = labelFn(a);
            og.appendChild(opt);
        });
        select.appendChild(og);
    });
}

// Részvény / kötvény részletei a táblázatban
function autoDetails(acc) {
    const small = t => `<br><span class="text-xs text-slate-500 font-normal">${t}</span>`;
    if (acc.kind === 'stock') {
        const qty = new Intl.NumberFormat('hu-HU', { maximumFractionDigits: 6 }).format(acc.quantity || 0);
        let t = `<i class="fa-solid fa-chart-line text-indigo-400 mr-1"></i>${esc(acc.ticker)}: ${qty} db × ${formatMoney(acc.last_price, acc.currency)}`;
        if (acc.price_updated) t += ` · ${esc(acc.price_updated.replace('T', ' '))}`;
        if (acc.price_error) t += ' <span class="text-amber-600" title="' + esc(acc.price_error) + '"><i class="fa-solid fa-triangle-exclamation"></i></span>';
        return small(t);
    }
    if (acc.kind === 'bond') {
        let t = `<i class="fa-solid fa-landmark text-amber-500 mr-1"></i>Tőke ${formatMoney(acc.principal, acc.currency)}`;
        if (acc.bond) {
            t += ` · ${String(acc.bond.current_rate).replace('.', ',')}% · kamat eddig: ${formatMoney(acc.bond.accrued, acc.currency)}`;
            if (acc.bond.matured) t += ' · <span class="text-emerald-600 font-semibold">lejárt</span>';
            else if (acc.bond.next_coupon && acc.interest_mode === 'payout') t += ` · következő kamatfizetés: ${esc(acc.bond.next_coupon)}`;
        }
        if (acc.maturity_date) t += ` · lejárat: ${esc(acc.maturity_date)}`;
        return small(t);
    }
    return '';
}

// ------------------------------------------------------------ Célok

function totalWealthHUF() {
    return accounts.filter(acc => !acc.exclude_total).reduce((sum, acc) => sum + (convertToHUF(acc.balance, acc.currency) ?? 0), 0);
}

function goalCurrentAmount(goal) {
    if (!goal.track_total_wealth) return goal.current_amount;
    return convertFromHUF(totalWealthHUF(), goal.currency);
}

function monthsLeft(goal) {
    if (!goal.deadline_year || !goal.deadline_month) return null;
    const now = new Date();
    return (goal.deadline_year * 12 + goal.deadline_month) - (now.getFullYear() * 12 + now.getMonth() + 1);
}

// ------------------------------------------------------------ Cél szakaszai

function stageMarkers(goal) {
    return (goal.stages || []).map(st => {
        const pos = Math.min(100, st.amount / goal.target_amount * 100).toFixed(2);
        return `<div class="absolute top-0 h-3 w-0.5 bg-white" style="left:${pos}%" title="${esc(st.name)}: ${esc(formatMoney(st.amount, goal.currency))}"></div>`;
    }).join('');
}

const fmtYm = ym => ym ? ym.replace('-', '. ') + '.' : '';
function monthsUntil(ym) {
    const [y, m] = ym.split('-').map(Number);
    const now = new Date();
    return (y * 12 + m) - (now.getFullYear() * 12 + now.getMonth() + 1);
}

// Szakaszlista: kész ✓, aktuális (mennyi hiányzik, havi tempó), későbbi
function stagesHtml(goal, current) {
    const stages = goal.stages || [];
    if (!stages.length) return '';
    const all = [...stages, { name: 'Cél', amount: goal.target_amount, final: true,
        deadline: goal.deadline_year ? `${goal.deadline_year}-${String(goal.deadline_month).padStart(2, '0')}` : '' }];
    let prev = 0, currentShown = false;
    const rows = all.map((st, i) => {
        const done = current >= st.amount;
        const isCurrent = !done && !currentShown;
        if (isCurrent) currentShown = true;
        const stagePct = Math.max(0, Math.min(100, Math.round((current - prev) / (st.amount - prev) * 100)));
        prev = st.amount;
        const icon = done ? '<i class="fa-solid fa-circle-check text-emerald-500"></i>'
            : isCurrent ? '<i class="fa-solid fa-circle-half-stroke text-indigo-500"></i>'
            : '<i class="fa-regular fa-circle text-slate-300"></i>';
        let extra = '';
        if (isCurrent) {
            const missing = st.amount - current;
            extra = `<div class="text-xs text-slate-500 mt-0.5">Hiányzik: <b>${formatMoney(missing, goal.currency)}</b> (${stagePct}% kész)`;
            if (st.deadline) {
                const ml = monthsUntil(st.deadline);
                extra += ml > 0 ? ` · havonta kb. <b>${formatMoney(missing / ml, goal.currency)}</b>` : ' · <span class="text-red-500">határidő lejárt</span>';
            }
            extra += '</div>';
        }
        return `<li class="flex gap-3 items-start py-1.5 ${done ? 'text-slate-400' : ''}">
            <span class="mt-0.5">${icon}</span>
            <div class="flex-1">
                <div class="flex justify-between gap-2">
                    <span class="${isCurrent ? 'font-semibold text-slate-800' : ''}">${i + 1}. ${esc(st.final ? goal.name : st.name)}</span>
                    <span class="whitespace-nowrap ${isCurrent ? 'font-semibold text-slate-800' : ''}">${formatMoney(st.amount, goal.currency)}</span>
                </div>
                ${st.deadline ? `<div class="text-xs text-slate-400">határidő: ${esc(fmtYm(st.deadline))}</div>` : ''}
                ${extra}
            </div>
        </li>`;
    }).join('');
    // Lecsukható; csukva is látszik, hány szakasz kész és melyik az aktuális. A nyitott állapotot megjegyzi.
    const doneCount = all.filter(st => current >= st.amount).length;
    const cur = all.find(st => current < st.amount);
    const curName = cur ? (cur.final ? goal.name : cur.name) : null;
    const open = openStageGoals().includes(goal.id);
    return `<details class="group mt-4 pt-4 border-t border-slate-100" ${open ? 'open' : ''}>
        <summary onclick="rememberStageToggle(${goal.id}, !this.parentElement.open)" class="cursor-pointer list-none flex items-center justify-between gap-2">
            <span class="text-xs font-semibold text-slate-400 uppercase tracking-wide">Szakaszok <span class="normal-case font-normal">(${doneCount}/${all.length} kész)</span></span>
            <span class="flex items-center gap-2 text-xs text-slate-500 min-w-0">
                ${curName ? `<span class="truncate group-open:hidden">most: <b>${esc(curName)}</b></span>` : ''}
                <i class="fa-solid fa-chevron-down text-slate-400 transition-transform group-open:rotate-180"></i>
            </span>
        </summary>
        <ul class="text-sm mt-1">${rows}</ul>
    </details>`;
}

function openStageGoals() {
    try { return JSON.parse(localStorage.getItem('pk_open_stages') || '[]'); } catch (e) { return []; }
}
function rememberStageToggle(id, open) {
    const set = new Set(openStageGoals());
    if (open) set.add(id); else set.delete(id);
    try { localStorage.setItem('pk_open_stages', JSON.stringify([...set])); } catch (e) { /* nem baj */ }
}

function addStageRow(st = {}) {
    const wrap = document.getElementById('goal-stages');
    const row = document.createElement('div');
    row.className = 'stage-row flex gap-2 items-center';
    row.innerHTML = `
        <input type="text" maxlength="60" placeholder="Név" class="stage-name flex-1 min-w-0 bg-slate-50 border border-slate-200 rounded-xl p-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
        <input type="number" step="0.01" min="0.01" placeholder="Összeg" class="stage-amount w-28 bg-slate-50 border border-slate-200 rounded-xl p-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
        <input type="month" title="Határidő (opcionális)" class="stage-deadline w-36 bg-slate-50 border border-slate-200 rounded-xl p-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
        <button type="button" class="text-slate-400 hover:text-red-500 p-1" title="Szakasz törlése"><i class="fa-solid fa-xmark"></i></button>`;
    row.querySelector('.stage-name').value = st.name || '';
    row.querySelector('.stage-amount').value = st.amount ?? '';
    row.querySelector('.stage-deadline').value = st.deadline || '';
    row.querySelector('button').onclick = () => row.remove();
    wrap.appendChild(row);
}

function readStages() {
    return [...document.querySelectorAll('#goal-stages .stage-row')].map(r => ({
        name: r.querySelector('.stage-name').value.trim(),
        amount: r.querySelector('.stage-amount').value,
        deadline: r.querySelector('.stage-deadline').value
    })).filter(st => st.name || st.amount);
}

function renderGoalArchive() {
    const wrap = document.getElementById('goals-archive-wrap');
    const el = document.getElementById('goals-archive');
    const arch = goals.filter(g => g.archived).sort((a, b) => b.archived.localeCompare(a.archived));
    wrap.classList.toggle('hidden', !arch.length);
    document.getElementById('goals-archive-count').textContent = arch.length;
    el.innerHTML = arch.map(g => {
        const amt = g.archived_amount;
        const pct = amt != null && g.target_amount > 0 ? Math.round(amt / g.target_amount * 100) : null;
        const reached = pct !== null && pct >= 100;
        // Név és gombok egy sorban, alatta az összeg, majd a dátum: keskeny kijelzőn sem csúszik egymásra
        return `<div class="border border-slate-100 rounded-xl p-3 text-sm">
            <div class="flex items-center gap-2">
                ${reached ? '<i class="fa-solid fa-circle-check text-emerald-500"></i>' : '<i class="fa-solid fa-hourglass-end text-slate-400"></i>'}
                <div class="flex-1 min-w-0 break-words font-semibold text-slate-700">${esc(g.name)}</div>
                <div class="flex gap-1 whitespace-nowrap">
                    <button onclick="unarchiveGoal(${g.id})" class="text-slate-400 hover:text-indigo-600 p-1" title="Visszaállítás az aktív célok közé"><i class="fa-solid fa-rotate-left"></i></button>
                    <button onclick="deleteGoal(${g.id})" class="text-slate-400 hover:text-red-500 p-1" title="Végleges törlés"><i class="fa-solid fa-trash"></i></button>
                </div>
            </div>
            <div class="mt-1 flex flex-wrap items-center justify-between gap-x-3">
                <span class="font-semibold text-slate-700">${amt != null ? formatMoney(amt, g.currency) : '–'} / ${formatMoney(g.target_amount, g.currency)}</span>
                ${pct !== null ? `<span class="text-xs text-slate-400">${pct}%</span>` : ''}
            </div>
            <div class="text-xs text-slate-400 mt-1">Archiválva: ${esc(fmtDateHu(g.archived))} · ${reached ? 'teljesült' : 'nem teljesült'}${(g.stages || []).length ? ` · ${g.stages.length} szakasz` : ''}</div>
        </div>`;
    }).join('');
}

async function archiveGoal(id) {
    const g = goals.find(x => x.id === id);
    if (!g || !confirm(`Archiválod ezt a célt: ${g.name}? Később az „Archivált célok” között visszanézheted vagy visszaállíthatod.`)) return;
    try {
        await api('/api/goals/' + id, jsonOptions('PATCH', { archived: true, archived_amount: goalCurrentAmount(g) }));
        showToast('Cél archiválva');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

async function unarchiveGoal(id) {
    try {
        await api('/api/goals/' + id, jsonOptions('PATCH', { archived: false }));
        showToast('Cél visszaállítva');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

function renderGoals() {
    const list = document.getElementById('goals-list');
    list.innerHTML = '';

    renderGoalArchive();
    if (goals.length === 0) {
        list.innerHTML = '<p class="text-center text-slate-500 col-span-full py-8">Még nincsenek kitűzött célok.</p>';
        return;
    }
    const active = goals.filter(g => !g.archived);
    if (active.length === 0) {
        list.innerHTML = '<p class="text-center text-slate-500 col-span-full py-8">Nincs aktív cél.</p>';
        return;
    }
    active.forEach(goal => {
        const currentAmt = goalCurrentAmount(goal);
        const known = currentAmt !== null;
        const percent = known && goal.target_amount > 0
            ? Math.min(100, Math.max(0, Math.round((currentAmt / goal.target_amount) * 100)))
            : 0;

        const deadline = goal.deadline_year
            ? `${goal.deadline_year}. ${String(goal.deadline_month ?? '').padStart(2, '0')}.`
            : 'nincs megadva';

        // Mennyit kell havonta félretenni?
        let paceHtml = '';
        const left = monthsLeft(goal);
        if (known && currentAmt >= goal.target_amount) {
            paceHtml = '<p class="text-sm text-emerald-600 font-semibold mt-3"><i class="fa-solid fa-circle-check mr-1"></i> Cél elérve!</p>';
        } else if (known && left !== null) {
            const remaining = goal.target_amount - currentAmt;
            if (left > 0) {
                paceHtml = `<p class="text-sm text-slate-500 mt-3">Hiányzik: <b>${formatMoney(remaining, goal.currency)}</b> · még ${left} hónap · havonta kb. <b>${formatMoney(remaining / left, goal.currency)}</b></p>`;
            } else {
                paceHtml = `<p class="text-sm text-red-500 mt-3">A határidő lejárt, hiányzik: <b>${formatMoney(remaining, goal.currency)}</b></p>`;
            }
        }

        const div = document.createElement('div');
        div.className = 'bg-white border border-slate-100 rounded-2xl p-6 shadow-sm hover:shadow-md transition-shadow relative overflow-hidden';
        div.innerHTML = `
            <div class="absolute top-0 left-0 w-full h-1 bg-indigo-500"></div>
            <div class="flex justify-between items-start mb-4">
                <div>
                    <h4 class="font-bold text-xl text-slate-800">${esc(goal.name)}</h4>
                    <p class="text-sm text-slate-500 mt-1"><i class="fa-regular fa-calendar mr-1"></i> Határidő: ${esc(deadline)}</p>
                    ${goal.track_total_wealth ? '<span class="inline-block mt-2 bg-indigo-50 text-indigo-600 text-xs font-bold px-2 py-1 rounded">Teljes Vagyon követése</span>' : ''}
                </div>
                <div class="flex gap-2">
                    ${(known && currentAmt >= goal.target_amount) || (left !== null && left <= 0)
                        ? `<button onclick="archiveGoal(${goal.id})" class="text-slate-400 hover:text-indigo-600 transition-colors p-2" title="Archiválás (teljesült vagy lejárt)"><i class="fa-solid fa-box-archive"></i></button>` : ''}
                    <button onclick="openGoalModal(${goal.id})" class="text-slate-400 hover:text-indigo-600 transition-colors p-2" title="Szerkesztés"><i class="fa-solid fa-pen"></i></button>
                    <button onclick="deleteGoal(${goal.id})" class="text-slate-400 hover:text-red-500 transition-colors p-2" title="Törlés"><i class="fa-solid fa-trash"></i></button>
                </div>
            </div>
            <div class="flex justify-between text-sm mb-2 mt-6">
                <span class="font-bold text-emerald-600 text-base">${known ? formatMoney(currentAmt, goal.currency) : 'nincs árfolyam'}</span>
                <span class="text-slate-500 font-medium">Cél: ${formatMoney(goal.target_amount, goal.currency)}</span>
            </div>
            <div class="relative w-full bg-slate-100 rounded-full h-3">
                <div class="bg-indigo-500 h-3 rounded-full transition-all duration-500" style="width: ${percent}%"></div>
                ${stageMarkers(goal)}
            </div>
            <div class="text-right text-sm font-bold text-indigo-600 mt-2">${percent}% teljesítve</div>
            ${paceHtml}
            ${known ? stagesHtml(goal, currentAmt) : ''}
        `;
        list.appendChild(div);
    });
}

// ------------------------------------------------------------ Navigáció

function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebar-overlay');
    const opening = sidebar.classList.contains('-translate-x-full');
    sidebar.classList.toggle('-translate-x-full', !opening);
    overlay.classList.toggle('hidden', !opening);
}

function switchTab(tab) {
    ['dashboard', 'accounts', 'goals', 'settings'].forEach(t => {
        document.getElementById(`view-${t}`).classList.toggle('hidden', t !== tab);
        const nav = document.getElementById(`nav-${t}`);
        nav.classList.toggle('bg-indigo-600', t === tab);
        nav.classList.toggle('text-white', t === tab);
        nav.classList.toggle('hover:bg-slate-800', t !== tab);
    });
    if (tab === 'settings') renderSettingsInfo();
    // Telefonon a menüválasztás után zárjuk be az oldalsávot
    if (window.innerWidth < 768) {
        document.getElementById('sidebar').classList.add('-translate-x-full');
        document.getElementById('sidebar-overlay').classList.add('hidden');
    }
}

// ------------------------------------------------------------ Modalok

function toggleModal(id) {
    document.getElementById(id).classList.toggle('hidden');
}

// A Tervezés fül összecsukható részei: alapból nyitva, az összecsukottakat az eszköz megjegyzi
function setupSections() {
    const key = 'pk_closed_sections';
    const sections = [...document.querySelectorAll('details[data-section]')];
    let closed = [];
    try { closed = JSON.parse(localStorage.getItem(key)) || []; } catch (e) { /* alapállapot */ }
    sections.forEach(d => {
        d.open = !closed.includes(d.dataset.section);
        d.addEventListener('toggle', () => {
            try {
                localStorage.setItem(key, JSON.stringify(sections.filter(x => !x.open).map(x => x.dataset.section)));
            } catch (e) { /* tárolás nélkül is működik */ }
        });
    });
}

function setupModalClosing() {
    const modalIds = ['accountModal', 'goalModal', 'incomeModal', 'transferModal', 'expectedModal', 'realizedModal'];
    // Kattintás a sötét háttérre bezárja
    modalIds.forEach(id => {
        const modal = document.getElementById(id);
        modal.addEventListener('mousedown', e => {
            if (e.target === modal) modal.classList.add('hidden');
        });
    });
    // Esc billentyű bezárja
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') modalIds.forEach(id => document.getElementById(id).classList.add('hidden'));
    });
}

// ------------------------------------------------------------ Számla modal

function openAccountModal(acc = null, institutionId = null) {
    const form = document.getElementById('account-form');
    form.reset();
    document.getElementById('ticker-result').textContent = '';

    const idField = document.getElementById('acc-id');
    const typeField = document.getElementById('acc-type');
    const kindField = document.getElementById('acc-kind');
    const set = (id, v) => { document.getElementById(id).value = v ?? ''; };

    if (acc) {
        document.getElementById('account-modal-title').innerText = 'Alszámla szerkesztése';
        fillInstitutionSelect(acc.institution_id);
        idField.value = acc.id;
        typeField.value = acc.type;
        kindField.value = acc.kind || 'manual';
        set('acc-balance', acc.balance);
        set('acc-currency', acc.currency);
        set('acc-description', acc.description);
        document.getElementById('acc-is-persely').checked = !!acc.is_persely;
        document.getElementById('acc-is-befektetes').checked = !!acc.is_befektetes;
        set('acc-ticker', acc.ticker);
        set('acc-quantity', acc.quantity);
        set('acc-principal', acc.principal);
        set('acc-start-date', acc.start_date);
        set('acc-maturity-date', acc.maturity_date);
        set('acc-rates', acc.rates_text);
        set('acc-interest-mode', acc.interest_mode || 'payout');

        if (acc.kind === 'stock' && acc.last_price) {
            document.getElementById('ticker-result').textContent =
                `${acc.security_name || acc.ticker}: ${formatMoney(acc.last_price, acc.currency)}`;
        }
    } else {
        document.getElementById('account-modal-title').innerText = 'Új alszámla';
        idField.value = '';
        fillInstitutionSelect(institutionId);
        // Az intézmény meglévő alszámláinak leggyakoribb típusa legyen az alapértelmezett
        const siblings = accounts.filter(a => a.institution_id === institutionId);
        if (siblings.length) typeField.value = siblings[0].type;
        set('acc-start-date', localISODate());
        updateNameOptions();
        setTimeout(() => document.getElementById(institutionId ? 'acc-description' : 'acc-institution').focus(), 50);
    }

    updateKindFields();
    toggleModal('accountModal');
}

function closeAccountModal() {
    document.getElementById('accountModal').classList.add('hidden');
}

// Típusváltáskor új tételnél ésszerű alapértelmezett követési mód
function updateNameOptions() {
    if (document.getElementById('acc-id').value) return;
    const type = document.getElementById('acc-type').value;
    const kind = document.getElementById('acc-kind');
    if (type === 'Állampapír') kind.value = 'bond';
    else if (type === 'Bróker') kind.value = 'stock';
    else kind.value = 'manual';
    updateKindFields();
}

function updateKindFields() {
    const kind = document.getElementById('acc-kind').value;
    document.getElementById('stock-fields').classList.toggle('hidden', kind !== 'stock');
    document.getElementById('bond-fields').classList.toggle('hidden', kind !== 'bond');
    document.getElementById('acc-balance-wrap').classList.toggle('hidden', kind !== 'manual');
    document.getElementById('acc-balance').required = kind === 'manual';
    document.getElementById('acc-ticker').required = kind === 'stock';
    document.getElementById('acc-quantity').required = kind === 'stock';
    ['acc-principal', 'acc-start-date', 'acc-rates'].forEach(id => {
        document.getElementById(id).required = kind === 'bond';
    });
    document.getElementById('acc-currency-label').textContent =
        kind === 'stock' ? 'Deviza (csak kézi árfolyamnál)' : 'Deviza';
    if (kind === 'bond') updateBondPreview();
    if (kind === 'stock') updateStockPreview();
}

let lastQuote = null;

async function checkTicker() {
    const input = document.getElementById('acc-ticker');
    const out = document.getElementById('ticker-result');
    const ticker = input.value.trim().toUpperCase();
    input.value = ticker;
    lastQuote = null;
    if (!ticker) { out.textContent = ''; return; }
    out.className = 'text-sm mt-2 text-slate-500';
    out.textContent = 'Keresés…';
    try {
        const q = await api('/api/quote?ticker=' + encodeURIComponent(ticker));
        lastQuote = q;
        document.getElementById('acc-currency').value = q.currency;
        out.className = 'text-sm mt-2 text-emerald-700';
        updateStockPreview();
    } catch (e) {
        out.className = 'text-sm mt-2 text-red-600';
        out.textContent = e.message;
    }
}

function updateStockPreview() {
    const out = document.getElementById('ticker-result');
    if (!lastQuote) return;
    const qty = parseFloat(document.getElementById('acc-quantity').value) || 0;
    out.innerHTML = `<b>${esc(lastQuote.name)}</b>: ${formatMoney(lastQuote.price, lastQuote.currency)}` +
        (qty ? ` → ${formatMoney(qty * lastQuote.price, lastQuote.currency)}` : '');
}

// Ugyanaz a számítás, mint a szerveren (investments.bond_info) – csak az előnézethez
function parseRatesText(text) {
    const parts = (text || '').trim().split(/[;\s/]+/).filter(Boolean);
    const rates = parts.map(p => parseFloat(p.replace(',', '.')));
    return rates.length && rates.every(r => !isNaN(r) && r >= 0 && r <= 100) ? rates : null;
}

function addYears(d, n) {
    const r = new Date(d);
    r.setFullYear(d.getFullYear() + n);
    if (r.getMonth() !== d.getMonth()) r.setDate(0); // február 29.
    return r;
}

function bondValue(principal, start, rates, mode, maturity) {
    const today = new Date(localISODate());
    const end = maturity && maturity < today ? maturity : today;
    if (end <= start) return principal;
    let value = principal, year = 0, periodStart = start;
    while (true) {
        const rate = rates[Math.min(year, rates.length - 1)] / 100;
        const periodEnd = addYears(start, year + 1);
        if (periodEnd > end) {
            const base = mode === 'capitalize' ? value : principal;
            return value + base * rate * Math.round((end - periodStart) / 86400000) / 365;
        }
        if (mode === 'capitalize') value *= 1 + rate;
        periodStart = periodEnd;
        year++;
    }
}

function updateBondPreview() {
    const out = document.getElementById('bond-preview');
    const principal = parseFloat(document.getElementById('acc-principal').value);
    const startStr = document.getElementById('acc-start-date').value;
    const matStr = document.getElementById('acc-maturity-date').value;
    const rates = parseRatesText(document.getElementById('acc-rates').value);
    const currency = document.getElementById('acc-currency').value;
    if (!principal || !startStr || !rates) { out.textContent = ''; return; }
    const value = bondValue(principal, new Date(startStr), rates,
        document.getElementById('acc-interest-mode').value, matStr ? new Date(matStr) : null);
    out.innerHTML = `Mai érték: <b>${formatMoney(value, currency)}</b> (ebből kamat: ${formatMoney(value - principal, currency)})`;
}

async function saveAccount(e) {
    e.preventDefault();

    const id = document.getElementById('acc-id').value;
    const type = document.getElementById('acc-type').value;
    const kind = document.getElementById('acc-kind').value;
    const val = id => document.getElementById(id).value;
    const institutionId = val('acc-institution');

    const data = {
        institution_id: institutionId,
        institution_name: institutionId === 'new' ? val('acc-institution-new').trim() : undefined,
        type,
        kind,
        balance: val('acc-balance'),
        currency: val('acc-currency'),
        description: val('acc-description').trim(),
        is_persely: document.getElementById('acc-is-persely').checked ? 1 : 0,
        is_befektetes: document.getElementById('acc-is-befektetes').checked ? 1 : 0
    };
    if (kind === 'stock') {
        Object.assign(data, {
            ticker: val('acc-ticker').trim().toUpperCase(),
            quantity: val('acc-quantity'),
            manual_price: val('acc-manual-price')
        });
    } else if (kind === 'bond') {
        Object.assign(data, {
            principal: val('acc-principal'),
            start_date: val('acc-start-date'),
            maturity_date: val('acc-maturity-date'),
            rates_text: val('acc-rates'),
            interest_mode: val('acc-interest-mode')
        });
    }
    // Befektetésnek jelöljük az automatikusan követett tételeket, ha a felhasználó nem jelölt semmit
    if (kind !== 'manual' && !data.is_persely) data.is_befektetes = 1;

    let res;
    try {
        if (id) res = await api('/api/accounts/' + id, jsonOptions('PUT', data));
        else res = await api('/api/accounts', jsonOptions('POST', data));
    } catch (err) {
        showToast(err.message, 'error');
        return; // a modal nyitva marad, nem vész el a beírt adat
    }

    closeAccountModal();
    showToast(id ? 'Tétel frissítve' : 'Tétel hozzáadva');
    fetchData();
    // Új ticker: kérjük le az árfolyamát a háttérfeladattal
    if (res && res.needs_quote) refreshRates(true);
}

function editAccount(id) {
    const acc = accounts.find(a => a.id === id);
    if (acc) openAccountModal(acc);
}

async function deleteAccount(id) {
    const acc = accounts.find(a => a.id === id);
    const label = acc ? `${acc.name}${acc.description ? ' – ' + acc.description : ''}` : 'ezt a tételt';
    if (!confirm(`Biztosan törlöd: ${label}?`)) return;
    try {
        await api('/api/accounts/' + id, { method: 'DELETE' });
        showToast('Tétel törölve');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

// ------------------------------------------------------------ Cél modal

function toggleGoalCurrentInput() {
    const cb = document.getElementById('goal-track-wealth');
    const input = document.getElementById('goal-current');
    input.disabled = cb.checked;
    input.required = !cb.checked;
    if (cb.checked) input.value = '0';
}

function openGoalModal(id = null) {
    const form = document.getElementById('goal-form');
    form.reset();
    const goal = id ? goals.find(g => g.id === id) : null;

    document.getElementById('goal-modal-title').innerText = goal ? 'Cél Szerkesztése' : 'Új Cél';
    document.getElementById('goal-id').value = goal ? goal.id : '';

    if (goal) {
        document.getElementById('goal-name').value = goal.name;
        document.getElementById('goal-target').value = goal.target_amount;
        document.getElementById('goal-current').value = goal.current_amount;
        document.getElementById('goal-currency').value = goal.currency;
        document.getElementById('goal-year').value = goal.deadline_year ?? '';
        document.getElementById('goal-month').value = goal.deadline_month ?? '';
        document.getElementById('goal-track-wealth').checked = !!goal.track_total_wealth;
    } else {
        const now = new Date();
        document.getElementById('goal-year').value = now.getFullYear();
        document.getElementById('goal-month').value = 12;
        document.getElementById('goal-track-wealth').checked = false;
    }
    document.getElementById('goal-stages').innerHTML = '';
    ((goal && goal.stages) || []).forEach(st => addStageRow(st));
    toggleGoalCurrentInput();
    if (goal && !goal.track_total_wealth) {
        document.getElementById('goal-current').value = goal.current_amount;
    }
    toggleModal('goalModal');
}

async function saveGoal(e) {
    e.preventDefault();
    const id = document.getElementById('goal-id').value;
    const data = {
        name: document.getElementById('goal-name').value.trim(),
        target_amount: document.getElementById('goal-target').value,
        current_amount: document.getElementById('goal-current').value || 0,
        currency: document.getElementById('goal-currency').value,
        deadline_year: document.getElementById('goal-year').value,
        deadline_month: document.getElementById('goal-month').value,
        track_total_wealth: document.getElementById('goal-track-wealth').checked ? 1 : 0,
        stages: readStages()
    };

    try {
        if (id) await api('/api/goals/' + id, jsonOptions('PUT', data));
        else await api('/api/goals', jsonOptions('POST', data));
    } catch (err) {
        showToast(err.message, 'error');
        return;
    }

    toggleModal('goalModal');
    showToast(id ? 'Cél frissítve' : 'Cél hozzáadva');
    fetchData();
}

async function deleteGoal(id) {
    const goal = goals.find(g => g.id === id);
    if (!confirm(`Biztosan törlöd ezt a célt${goal ? ': ' + goal.name : ''}?`)) return;
    try {
        await api('/api/goals/' + id, { method: 'DELETE' });
        showToast('Cél törölve');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}


// ------------------------------------------------------------ Bevételek

function manualAccounts() {
    return accounts.filter(a => (a.kind || 'manual') === 'manual');
}

function accountLabel(a) {
    return a.name + (a.description ? ' – ' + a.description : '') + ` (${a.currency})`;
}

function openIncomeModal() {
    const list = manualAccounts();
    if (list.length === 0) {
        showToast('Előbb vegyél fel egy bankszámlát vagy készpénz tételt', 'warning');
        return;
    }
    document.getElementById('income-form').reset();
    const select = document.getElementById('income-account');
    fillGroupedAccountSelect(select, list, a => `${a.description || a.type} (${a.currency})`);
    // A legutóbb használt számla legyen kiválasztva
    const lastId = incomes.length ? incomes[0].account_id : null;
    if (lastId && list.some(a => a.id === lastId)) select.value = lastId;
    const cat = document.getElementById('income-category');
    cat.innerHTML = '';
    incomeCategories.forEach(c => {
        const opt = document.createElement('option');
        opt.value = c;
        opt.textContent = c;
        cat.appendChild(opt);
    });
    document.getElementById('income-date').value = localISODate();
    updateIncomeCurrency();
    toggleModal('incomeModal');
    setTimeout(() => document.getElementById('income-amount').focus(), 50);
}

function updateIncomeCurrency() {
    const id = parseInt(document.getElementById('income-account').value, 10);
    const acc = accounts.find(a => a.id === id);
    document.getElementById('income-currency').textContent = acc ? acc.currency : '';
}

async function saveIncome(e) {
    e.preventDefault();
    const data = {
        account_id: document.getElementById('income-account').value,
        amount: document.getElementById('income-amount').value,
        date: document.getElementById('income-date').value,
        category: document.getElementById('income-category').value,
        note: document.getElementById('income-note').value.trim()
    };
    try {
        await api('/api/income', jsonOptions('POST', data));
    } catch (err) {
        showToast(err.message, 'error');
        return;
    }
    toggleModal('incomeModal');
    const acc = accounts.find(a => a.id === parseInt(data.account_id, 10));
    showToast(`Bevétel rögzítve: +${formatMoney(parseFloat(data.amount), acc ? acc.currency : 'HUF')}`);
    fetchData();
}

async function deleteIncome(id) {
    const tx = incomes.find(t => t.id === id);
    if (!confirm(`Biztosan törlöd ezt a bevételt${tx ? ` (${formatMoney(tx.amount, tx.currency)})` : ''}? Az összeg levonódik a számla egyenlegéből.`)) return;
    try {
        const res = await api('/api/income/' + id, { method: 'DELETE' });
        showToast(res.reverted ? 'Bevétel törölve, egyenleg visszaállítva' : 'Bevétel törölve (a számla már nem létezik)');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

function renderIncome() {
    const list = document.getElementById('income-list');
    const summary = document.getElementById('income-summary');
    const monthsEl = document.getElementById('income-months');
    list.innerHTML = '';

    // HUF-ban összesítünk
    const huf = t => convertToHUF(t.amount, t.currency) ?? 0;
    const now = new Date();
    const thisMonth = localISODate(now).slice(0, 7);
    const prev = localISODate(new Date(now.getFullYear(), now.getMonth() - 1, 15)).slice(0, 7);
    const thisYear = String(now.getFullYear());
    const sumWhere = pred => incomes.filter(pred).reduce((s, t) => s + huf(t), 0);

    const card = (title, value, color) => `
        <div class="bg-white p-6 rounded-2xl shadow-sm border border-slate-100">
            <p class="text-xs font-semibold text-slate-400 uppercase tracking-wide">${title}</p>
            <p class="text-2xl font-bold ${color} mt-1">${formatMoney(value, 'HUF')}</p>
        </div>`;
    summary.innerHTML =
        card('Ebben a hónapban', sumWhere(t => t.date.startsWith(thisMonth)), 'text-emerald-600') +
        card('Előző hónap', sumWhere(t => t.date.startsWith(prev)), 'text-slate-700') +
        card(`${thisYear} összesen`, sumWhere(t => t.date.startsWith(thisYear)), 'text-indigo-600');

    // Havi bontás kategóriánként
    const months = {};
    incomes.forEach(t => {
        const m = t.date.slice(0, 7);
        months[m] = months[m] || { total: 0, cats: {} };
        months[m].total += huf(t);
        months[m].cats[t.category] = (months[m].cats[t.category] || 0) + huf(t);
    });
    const keys = Object.keys(months).sort().reverse().slice(0, 12);
    const max = Math.max(1, ...keys.map(k => months[k].total));
    monthsEl.innerHTML = keys.length ? keys.map(k => `
        <div class="py-2 border-b border-slate-50">
            <div class="flex justify-between mb-1">
                <span class="font-semibold text-slate-700">${k.replace('-', '. ')}.</span>
                <span class="font-bold text-emerald-600">${formatMoney(months[k].total, 'HUF')}</span>
            </div>
            <div class="w-full bg-slate-100 rounded-full h-2"><div class="bg-emerald-400 h-2 rounded-full" style="width:${(months[k].total / max * 100).toFixed(1)}%"></div></div>
            <p class="text-xs text-slate-400 mt-1">${Object.entries(months[k].cats).map(([c, v]) => `${esc(c)}: ${formatMoney(v, 'HUF')}`).join(' · ')}</p>
        </div>`).join('')
        : '<p class="text-slate-500">Még nincs rögzített bevétel.</p>';

    if (incomes.length === 0) {
        list.innerHTML = '<tr><td colspan="6" class="text-center py-6 text-slate-500">Még nincs rögzített bevétel. Használd a zöld „Bevétel” gombot fent.</td></tr>';
        return;
    }
    incomes.forEach(t => {
        const tr = document.createElement('tr');
        tr.className = 'border-b border-slate-50 hover:bg-slate-50/50 transition-colors text-sm';
        tr.innerHTML = `
            <td class="py-3 px-3 text-slate-600 whitespace-nowrap">${esc(t.date)}</td>
            <td class="py-3 px-3"><span class="bg-emerald-50 text-emerald-700 px-2 py-1 rounded-md text-xs font-semibold">${esc(t.category)}</span></td>
            <td class="py-3 px-3 text-slate-600">${esc(t.account_label)}</td>
            <td class="py-3 px-3 text-slate-500">${esc(t.note)}</td>
            <td class="py-3 px-3 text-right font-semibold text-emerald-600 whitespace-nowrap">+${formatMoney(t.amount, t.currency)}</td>
            <td class="py-3 px-3 text-center"><button onclick="deleteIncome(${t.id})" class="text-slate-400 hover:text-red-500 p-1" title="Törlés"><i class="fa-solid fa-trash"></i></button></td>
        `;
        list.appendChild(tr);
    });
}


// ------------------------------------------------------------ Várható bevételek

// Egy várható tétel alkalmai a megadott napig (ismétlődőnél a hátralévő alkalmakra figyelve)
function expectedOccurrences(e, untilIso) {
    const out = [];
    let date = e.date, left = e.remaining;
    const day = e.day || Number(e.date.slice(8, 10));
    while (date <= untilIso && out.length < 120) {
        out.push(date);
        if (e.repeat !== 'monthly' || (left != null && left <= 1)) break;
        if (left != null) left -= 1;
        let [y, m] = date.split('-').map(Number);
        m += 1; if (m > 12) { m = 1; y += 1; }
        const dd = Math.min(day, new Date(y, m, 0).getDate());
        date = `${y}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    }
    return out;
}

// Várható bevételek és kiadások HUF-ban a megadott napig (a kihagyott alszámlákat nem számolja).
// sum = bevétel − kiadás
function expectedUntil(untilIso, kind = null) {
    let inc = 0, exp = 0, count = 0;
    expectedList.forEach(e => {
        if (kind && e.kind !== kind) return;
        const acc = accounts.find(a => a.id === e.account_id);
        if (!acc || acc.exclude_total) return;
        const n = expectedOccurrences(e, untilIso).length;
        if (!n) return;
        const h = convertToHUF(e.amount, acc.currency);
        if (h === null) return;
        if (e.kind === 'expense') exp += h * n; else inc += h * n;
        count += n;
    });
    return { sum: inc - exp, inc, exp, count };
}

function repeatText(e) {
    if (e.repeat !== 'monthly') return 'egyszeri';
    return e.remaining == null ? 'havonta, folyamatos' : `havonta, még ${e.remaining} alkalom`;
}

function renderExpected() {
    renderExpectedKind('income', 'expected-list', 'expected-summary');
    renderExpectedKind('expense', 'cost-list', 'cost-summary');
}

function renderExpectedKind(kind, listId, summaryId) {
    const list = document.getElementById(listId);
    const summary = document.getElementById(summaryId);
    if (!list) return;
    list.innerHTML = '';
    const isExp = kind === 'expense';
    const items = expectedList.filter(e => e.kind === kind);
    const today = localISODate();
    const in30 = localISODate(new Date(Date.now() + 30 * 86400000));
    if (!items.length) {
        summary.textContent = '';
        list.innerHTML = `<tr><td class="text-center py-4 text-slate-500 text-sm">${isExp
            ? 'Nincs várható kiadás. Pl. albérlet, tandíj, biztosítás, előfizetés.'
            : 'Nincs várható bevétel. Pl. fizetés, ösztöndíj, visszatérítés.'}</td></tr>`;
        return;
    }
    const s30 = expectedUntil(in30, kind);
    const v30 = isExp ? s30.exp : s30.inc;
    summary.innerHTML = `Várható a következő 30 napban: <b class="${isExp ? 'text-red-500' : 'text-emerald-600'}">${formatMoney(v30, 'HUF')}</b> (${s30.count} tétel)`;
    items.forEach(e => {
        const overdue = e.date < today;
        const tr = document.createElement('tr');
        tr.className = 'border-b border-slate-50 text-sm';
        tr.innerHTML = `
            <td class="py-3 px-3 whitespace-nowrap ${overdue ? 'text-amber-600 font-semibold' : 'text-slate-600'}">${esc(e.date)}${overdue ? `<br><span class="text-xs font-normal">${isExp ? 'lejárt – kifizetted?' : 'lejárt – megjött?'}</span>` : ''}</td>
            <td class="py-3 px-3"><span class="${isExp ? 'bg-red-50 text-red-600' : 'bg-emerald-50 text-emerald-700'} px-2 py-1 rounded-md text-xs font-semibold">${esc(e.category)}</span>
                <div class="text-xs text-slate-400 mt-1">${esc(repeatText(e))}</div></td>
            <td class="py-3 px-3 text-slate-600">${esc(e.account_label)}${e.note ? `<div class="text-xs text-slate-400">${esc(e.note)}</div>` : ''}</td>
            <td class="py-3 px-3 text-right font-semibold ${isExp ? 'text-red-500' : 'text-emerald-600'} whitespace-nowrap">${isExp ? '−' : '+'}${e.currency ? formatMoney(e.amount, e.currency) : e.amount}</td>
            <td class="py-3 px-3 text-right whitespace-nowrap">
                <button onclick="receiveExpected(${e.id})" class="text-emerald-600 hover:text-emerald-700 p-1" title="${isExp ? 'Kifizetve' : 'Megérkezett'}"><i class="fa-solid fa-check"></i></button>
                ${e.repeat === 'monthly' ? `<button onclick="skipExpected(${e.id})" class="text-slate-400 hover:text-indigo-500 p-1" title="Ez az alkalom elmarad (a következőre lép)"><i class="fa-solid fa-forward"></i></button>` : ''}
                <button onclick="openExpectedModal(${e.id})" class="text-slate-400 hover:text-indigo-500 p-1" title="Szerkesztés"><i class="fa-solid fa-pen"></i></button>
                <button onclick="deleteExpected(${e.id})" class="text-slate-400 hover:text-red-500 p-1" title="Törlés"><i class="fa-solid fa-trash"></i></button>
            </td>`;
        list.appendChild(tr);
    });
}

function renderExpenses() {
    const list = document.getElementById('expense-list');
    if (!list) return;
    if (!expensesLog.length) {
        list.innerHTML = '<tr><td class="text-center py-4 text-slate-500 text-sm">Még nincs kifizetett kiadás.</td></tr>';
        return;
    }
    list.innerHTML = expensesLog.map(t => `
        <tr class="border-b border-slate-50 text-sm">
            <td class="py-3 px-3 text-slate-600 whitespace-nowrap">${esc(t.date)}</td>
            <td class="py-3 px-3"><span class="bg-red-50 text-red-600 px-2 py-1 rounded-md text-xs font-semibold">${esc(t.category)}</span></td>
            <td class="py-3 px-3 text-slate-600">${esc(t.account_label)}${t.note ? `<div class="text-xs text-slate-400">${esc(t.note)}</div>` : ''}</td>
            <td class="py-3 px-3 text-right font-semibold text-red-500 whitespace-nowrap">−${formatMoney(t.amount, t.currency)}</td>
            <td class="py-3 px-3 text-center"><button onclick="deleteExpense(${t.id})" class="text-slate-400 hover:text-red-500 p-1" title="Törlés (visszakerül a számlára)"><i class="fa-solid fa-trash"></i></button></td>
        </tr>`).join('');
}

async function deleteExpense(id) {
    const tx = expensesLog.find(t => t.id === id);
    if (!confirm(`Törlöd ezt a kiadást${tx ? ` (${formatMoney(tx.amount, tx.currency)})` : ''}? Az összeg visszakerül a számla egyenlegére.`)) return;
    try {
        const res = await api('/api/expenses/' + id, { method: 'DELETE' });
        showToast(res.reverted ? 'Kiadás törölve, egyenleg visszaállítva' : 'Kiadás törölve (a számla már nem létezik)');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

// ------------------------------------------------------------ Realizált nyereség / veszteség (csak napló)
function signedMoney(amount, currency) {
    return (amount < 0 ? '−' : '+') + formatMoney(Math.abs(amount), currency);
}

function renderRealized() {
    const list = document.getElementById('realized-list');
    const summary = document.getElementById('realized-summary');
    if (!realizedLog.length) {
        summary.innerHTML = '';
        list.innerHTML = '<tr><td class="text-center py-4 text-slate-500 text-sm">Még nincs realizált eredmény. Pl. veszteséggel vagy nyereséggel eladott részvény.</td></tr>';
        return;
    }
    // Évenkénti és teljes összesítés HUF-ban, mai árfolyamon
    const years = {};
    const total = { gain: 0, loss: 0 };
    let missing = 0, foreign = false;
    realizedLog.forEach(r => {
        const h = convertToHUF(r.amount, r.currency);
        if (h === null) { missing++; return; }
        if (r.currency !== 'HUF') foreign = true;
        const y = years[r.date.slice(0, 4)] = years[r.date.slice(0, 4)] || { gain: 0, loss: 0 };
        [y, total].forEach(t => { if (h < 0) t.loss += h; else t.gain += h; });
    });
    const line = (label, t) => {
        const net = t.gain + t.loss;
        return `<div class="flex flex-wrap justify-between gap-x-4 py-1">
            <span class="font-semibold">${esc(label)}</span>
            <span><span class="text-emerald-600">+${formatMoney(t.gain, 'HUF')}</span> · <span class="text-red-500">−${formatMoney(Math.abs(t.loss), 'HUF')}</span> · nettó <b class="${net < 0 ? 'text-red-500' : 'text-emerald-600'}">${signedMoney(net, 'HUF')}</b></span>
        </div>`;
    };
    const keys = Object.keys(years).sort().reverse();
    summary.innerHTML = keys.map(y => line(y, years[y])).join('')
        + (keys.length > 1 ? line('Összesen', total) : '')
        + (foreign ? '<p class="text-xs text-slate-400 mt-1">A devizás tételek mai árfolyamon átszámolva.</p>' : '')
        + (missing ? `<p class="text-xs text-amber-600 mt-1">${missing} tétel árfolyam hiányában kimaradt az összesítésből.</p>` : '');
    list.innerHTML = realizedLog.map(r => {
        const loss = r.amount < 0;
        return `
        <tr class="border-b border-slate-50 text-sm">
            <td class="py-3 px-2 text-slate-600 whitespace-nowrap">${esc(r.date)}<div class="mt-1"><span class="${loss ? 'bg-red-50 text-red-600' : 'bg-emerald-50 text-emerald-700'} px-2 py-1 rounded-md text-xs font-semibold">${loss ? 'Veszteség' : 'Nyereség'}</span></div></td>
            <td class="py-3 px-2 text-slate-600">${esc(r.name)}${r.account_label ? `<div class="text-xs text-slate-400">${esc(r.account_label)}</div>` : ''}${r.note ? `<div class="text-xs text-slate-400">${esc(r.note)}</div>` : ''}</td>
            <td class="py-3 px-2 text-right font-semibold ${loss ? 'text-red-500' : 'text-emerald-600'} whitespace-nowrap">${signedMoney(r.amount, r.currency)}</td>
            <td class="py-3 px-2 text-right whitespace-nowrap">
                <button onclick="openRealizedModal(${r.id})" class="text-slate-400 hover:text-indigo-500 p-1" title="Szerkesztés"><i class="fa-solid fa-pen"></i></button>
                <button onclick="deleteRealized(${r.id})" class="text-slate-400 hover:text-red-500 p-1" title="Törlés"><i class="fa-solid fa-trash"></i></button>
            </td>
        </tr>`;
    }).join('');
}

function openRealizedModal(id = null) {
    const r = id ? realizedLog.find(x => x.id === id) : null;
    document.getElementById('realized-form').reset();
    document.getElementById('realized-id').value = r ? r.id : '';
    document.getElementById('realized-modal-title').textContent = r ? 'Realizált eredmény szerkesztése' : 'Realizált eredmény';
    const select = document.getElementById('realized-account');
    fillGroupedAccountSelect(select, accounts, a => `${a.description || a.type} (${a.currency})`);
    const none = document.createElement('option');
    none.value = '';
    none.textContent = r && r.account_label && !accounts.some(a => a.id === r.account_id) ? `${r.account_label} (törölt)` : 'Nincs megadva';
    select.prepend(none);
    select.value = r && accounts.some(a => a.id === r.account_id) ? r.account_id : '';
    document.getElementById('realized-kind').value = r && r.amount > 0 ? 'gain' : 'loss';
    document.getElementById('realized-currency').value = r ? r.currency : 'HUF';
    document.getElementById('realized-date').value = r ? r.date : localISODate();
    if (r) {
        document.getElementById('realized-amount').value = Math.abs(r.amount);
        document.getElementById('realized-name').value = r.name;
        document.getElementById('realized-note').value = r.note || '';
    }
    toggleModal('realizedModal');
    setTimeout(() => document.getElementById('realized-amount').focus(), 50);
}

async function saveRealized(ev) {
    ev.preventDefault();
    const val = k => document.getElementById('realized-' + k).value;
    const id = val('id');
    const body = { kind: val('kind'), amount: val('amount'), currency: val('currency'), name: val('name').trim(),
                   account_id: val('account') || null, date: val('date'), note: val('note').trim() };
    try {
        await api('/api/realized' + (id ? '/' + id : ''), {
            method: id ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
    } catch (err) {
        showToast(err.message, 'error');
        return;
    }
    toggleModal('realizedModal');
    showToast(body.kind === 'gain' ? 'Realizált nyereség mentve' : 'Realizált veszteség mentve');
    fetchData();
}

async function deleteRealized(id) {
    const r = realizedLog.find(x => x.id === id);
    if (!confirm(`Törlöd ezt a tételt${r ? ` (${r.name}, ${signedMoney(r.amount, r.currency)})` : ''}? Az egyenlegek nem változnak.`)) return;
    try {
        await api('/api/realized/' + id, { method: 'DELETE' });
        showToast('Tétel törölve');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

function openExpectedModal(id = null, kind = 'income') {
    const list = manualAccounts();
    if (list.length === 0) {
        showToast('Előbb vegyél fel egy bankszámlát vagy készpénz tételt', 'warning');
        return;
    }
    const e = id ? expectedList.find(x => x.id === id) : null;
    if (e) kind = e.kind || 'income';
    const isExp = kind === 'expense';
    document.getElementById('expected-form').reset();
    document.getElementById('expected-id').value = e ? e.id : '';
    document.getElementById('expected-kind').value = kind;
    const noun = isExp ? 'Várható kiadás' : 'Várható bevétel';
    document.getElementById('expected-modal-title').textContent = e ? `${noun} szerkesztése` : noun;
    document.getElementById('expected-account-label').textContent = isExp ? 'Melyik számláról megy?' : 'Melyik számlára érkezik?';
    const select = document.getElementById('expected-account');
    fillGroupedAccountSelect(select, list, a => `${a.description || a.type} (${a.currency})`);
    const cat = document.getElementById('expected-category');
    cat.innerHTML = '';
    (isExp ? expenseCategories : incomeCategories).forEach(c => {
        const opt = document.createElement('option');
        opt.value = c; opt.textContent = c;
        cat.appendChild(opt);
    });
    if (e) {
        select.value = e.account_id;
        document.getElementById('expected-amount').value = e.amount;
        cat.value = e.category;
        document.getElementById('expected-date').value = e.date;
        document.getElementById('expected-repeat').value = e.repeat;
        document.getElementById('expected-remaining').value = e.remaining ?? '';
        document.getElementById('expected-note').value = e.note || '';
    } else {
        const lastId = incomes.length ? incomes[0].account_id : null;
        if (lastId && list.some(a => a.id === lastId)) select.value = lastId;
        document.getElementById('expected-date').value = localISODate();
    }
    updateExpectedCurrency();
    updateExpectedRepeat();
    toggleModal('expectedModal');
    setTimeout(() => document.getElementById('expected-amount').focus(), 50);
}

function updateExpectedCurrency() {
    const acc = accounts.find(a => a.id === parseInt(document.getElementById('expected-account').value, 10));
    document.getElementById('expected-currency').textContent = acc ? acc.currency : '';
}

function updateExpectedRepeat() {
    const monthly = document.getElementById('expected-repeat').value === 'monthly';
    const isExp = document.getElementById('expected-kind').value === 'expense';
    document.getElementById('expected-remaining-wrap').classList.toggle('invisible', !monthly);
    document.getElementById('expected-repeat-hint').classList.toggle('hidden', !monthly);
    document.getElementById('expected-date-label').textContent = monthly
        ? (isExp ? 'Következő esedékesség' : 'Következő érkezés')
        : (isExp ? 'Mikor esedékes?' : 'Mikor várható?');
    document.getElementById('expected-repeat-hint').textContent = isExp
        ? 'Pl. albérlet: havonta, üresen hagyva folyamatos. Pl. részletfizetés: havonta, 6 alkalom.'
        : 'Pl. ösztöndíj: havonta, 5 alkalom. Üresen hagyva addig ismétlődik, amíg nem törlöd.';
}

async function saveExpected(ev) {
    ev.preventDefault();
    const id = document.getElementById('expected-id').value;
    const repeat = document.getElementById('expected-repeat').value;
    const body = {
        account_id: document.getElementById('expected-account').value,
        amount: document.getElementById('expected-amount').value,
        category: document.getElementById('expected-category').value,
        date: document.getElementById('expected-date').value,
        kind: document.getElementById('expected-kind').value,
        repeat,
        remaining: repeat === 'monthly' ? document.getElementById('expected-remaining').value : null,
        note: document.getElementById('expected-note').value.trim()
    };
    try {
        if (id) await api('/api/expected/' + id, jsonOptions('PUT', body));
        else await api('/api/expected', jsonOptions('POST', body));
    } catch (err) {
        showToast(err.message, 'error');
        return;
    }
    toggleModal('expectedModal');
    const noun = body.kind === 'expense' ? 'Várható kiadás' : 'Várható bevétel';
    showToast(id ? `${noun} frissítve` : `${noun} felvéve`);
    fetchData();
}

async function receiveExpected(id) {
    const e = expectedList.find(x => x.id === id);
    if (!e) return;
    const input = prompt(e.kind === 'expense'
        ? `Kifizetted? Mennyi volt (${e.currency || ''})? A mai nappal levonom a számláról.`
        : `Megérkezett? Mennyi jött (${e.currency || ''})? A mai nappal rögzítem bevételként.`, String(e.amount));
    if (input === null) return;
    try {
        const res = await api(`/api/expected/${id}/receive`, jsonOptions('POST', { amount: input.trim() || e.amount, date: localISODate() }));
        const what = e.kind === 'expense' ? 'Kiadás rögzítve' : 'Bevétel rögzítve';
        showToast(res.done ? what : `${what} · következő: ${res.next}`);
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

async function skipExpected(id) {
    if (!confirm('Ez az alkalom elmarad? A tétel a következő hónapra lép, és most semmi nem rögzül.')) return;
    try {
        const res = await api(`/api/expected/${id}/skip`, { method: 'POST' });
        showToast(res.done ? 'Ez volt az utolsó alkalom, a tétel lezárult' : `Következő: ${res.next}`);
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

async function deleteExpected(id) {
    if (!confirm('Törlöd ezt a várható tételt (az összes hátralévő alkalmával)?')) return;
    try {
        await api('/api/expected/' + id, { method: 'DELETE' });
        showToast('Várható tétel törölve');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

// ------------------------------------------------------------ Teljes vagyon tooltip

// A következő n darab „hó 10.” (ma is számít, ha ma 10. vagy előtte vagyunk)
function nextTenths(n) {
    const now = new Date();
    let y = now.getFullYear(), m = now.getMonth();
    if (now.getDate() > 10) m += 1;
    const out = [];
    for (let i = 0; i < n; i++) out.push(localISODate(new Date(y, m + i, 10)));
    return out;
}

function renderWealthTooltip() {
    const el = document.getElementById('wealth-tooltip');
    if (!el) return;
    const total = totalWealthHUF();
    const fmt = v => formatMoney(v, 'HUF');
    const sign = v => (v >= 0 ? '+' : '−') + formatMoney(Math.abs(v), 'HUF');
    const row = (label, value, cls = '') => `<div class="flex justify-between gap-3"><span class="text-slate-300">${label}</span><span class="font-semibold whitespace-nowrap ${cls}">${value}</span></div>`;
    const section = (title, body) => `<div><h4 class="text-xs font-semibold uppercase tracking-wide text-slate-400 border-b border-slate-700 pb-1 mb-2">${title}</h4><div class="space-y-1">${body}</div></div>`;
    const parts = [];

    // 1) Várható összeg a következő 10-ékre
    const months = ['jan.', 'febr.', 'márc.', 'ápr.', 'máj.', 'jún.', 'júl.', 'aug.', 'szept.', 'okt.', 'nov.', 'dec.'];
    const tenthRows = nextTenths(2).map(iso => {
        const ex = expectedUntil(iso);
        const d = new Date(iso + 'T00:00:00');
        const label = `${months[d.getMonth()]} 10.`;
        const detail = ex.count ? ` <span class="text-xs font-normal ${ex.sum >= 0 ? 'text-emerald-400' : 'text-red-400'}">(${sign(ex.sum)})</span>` : '';
        return row(label, fmt(total + ex.sum) + detail, 'text-emerald-300');
    }).join('');
    parts.push(section('Várhatóan ennyi lesz', tenthRows +
        `<p class="text-[11px] text-slate-500 mt-1">A mostani vagyon + várható bevételek − várható kiadások.${expectedList.length ? '' : ' Ezeket a Tervezés fülön adhatod meg.'}</p>`));

    // 2) Változás az előzmények alapján
    const hist = (history || []).filter(h => h && h.date && typeof h.total_huf === 'number');
    const today = localISODate();
    const pastBefore = iso => hist.filter(h => h.date <= iso && h.date < today).slice(-1)[0];
    const changes = [];
    const monthStart = today.slice(0, 8) + '01';
    const ms = pastBefore(monthStart) || hist.find(h => h.date >= monthStart && h.date < today);
    if (ms) changes.push(row('A hónap eleje óta', sign(total - ms.total_huf), total >= ms.total_huf ? 'text-emerald-400' : 'text-red-400'));
    const d30 = pastBefore(localISODate(new Date(Date.now() - 30 * 86400000)));
    if (d30) changes.push(row('30 nap alatt', sign(total - d30.total_huf), total >= d30.total_huf ? 'text-emerald-400' : 'text-red-400'));
    if (changes.length) parts.push(section('Változás', changes.join('')));

    // 3) Megoszlás (röviden)
    const pct = v => total ? ` <span class="text-xs font-normal opacity-75">${Math.round(v / total * 100)}%</span>` : '';
    parts.push(section('Miből áll', [
        row('Elérhető (folyópénz)', fmt(wealthParts.folyopenz) + pct(wealthParts.folyopenz)),
        row('Persely', fmt(wealthParts.persely) + pct(wealthParts.persely), 'text-pink-300'),
        row('Befektetés', fmt(wealthParts.befektetes) + pct(wealthParts.befektetes), 'text-amber-300')
    ].join('')));

    // 4) Kihagyott alszámlák
    const excl = accounts.filter(a => a.exclude_total);
    if (excl.length) {
        const sum = excl.reduce((s, a) => s + (convertToHUF(a.balance, a.currency) ?? 0), 0);
        parts.push(`<p class="text-xs text-slate-400"><i class="fa-solid fa-eye-slash mr-1"></i>Nincs benne: ${excl.length} alszámla (${fmt(sum)})</p>`);
    }
    if (missingRates.size) parts.push(`<p class="text-xs text-amber-300"><i class="fa-solid fa-triangle-exclamation mr-1"></i>Hiányzó árfolyam: ${esc([...missingRates].join(', '))} – az összeg hiányos.</p>`);
    el.innerHTML = parts.join('');
}

// ------------------------------------------------------------ Átvezetések

function transferableAccounts() {
    return accounts.filter(a => a.kind !== 'bond');
}

function trAccount(selectId) {
    const id = parseInt(document.getElementById(selectId).value, 10);
    return accounts.find(a => a.id === id);
}

function openTransferModal(fromId = null) {
    const list = transferableAccounts();
    if (list.length < 2) {
        showToast('Átvezetéshez legalább két számla kell', 'warning');
        return;
    }
    document.getElementById('transfer-form').reset();
    ['tr-from', 'tr-to'].forEach(id => {
        fillGroupedAccountSelect(document.getElementById(id), list,
            a => `${a.description || a.type} (${formatMoney(a.balance, a.currency)})`);
    });
    // Alapértelmezés: a megadott számla, különben a legutóbbi átvezetés iránya
    const last = transfersLog[0];
    const has = id => list.some(a => a.id === id);
    const from = fromId ?? (last && has(last.from_id) ? last.from_id : parseInt(document.getElementById('tr-from').value, 10));
    let to = last && has(last.to_id) && last.to_id !== from ? last.to_id : list.find(a => a.id !== from).id;
    document.getElementById('tr-from').value = from;
    document.getElementById('tr-to').value = to;
    document.getElementById('tr-date').value = localISODate();
    updateTransferFields();
    toggleModal('transferModal');
    setTimeout(() => document.getElementById('tr-amount').focus(), 50);
}

function swapTransfer() {
    const f = document.getElementById('tr-from'), t = document.getElementById('tr-to');
    [f.value, t.value] = [t.value, f.value];
    updateTransferFields();
}

function updateTransferFields() {
    const src = trAccount('tr-from'), dst = trAccount('tr-to');
    if (!src || !dst) return;
    const amount = parseFloat(document.getElementById('tr-amount').value) || 0;
    const show = (id, on) => document.getElementById(id).classList.toggle('hidden', !on);
    const info = a => a.kind === 'stock'
        ? `${a.ticker}: ${new Intl.NumberFormat('hu-HU', { maximumFractionDigits: 6 }).format(a.quantity || 0)} db · ${formatMoney(a.last_price, a.currency)}/db`
        : `Egyenleg: ${formatMoney(a.balance, a.currency)}`;

    document.getElementById('tr-from-info').textContent = info(src);
    document.getElementById('tr-to-info').textContent = info(dst);
    document.getElementById('tr-from-currency').textContent = src.currency;
    document.getElementById('tr-amount-label').textContent =
        src.kind === 'stock' ? 'Eladásból kapott összeg' : dst.kind === 'stock' ? 'Vásárlásra költött összeg' : 'Összeg';

    // Forrás részvény: eladott darab
    show('tr-from-qty-wrap', src.kind === 'stock');
    document.getElementById('tr-from-qty').required = src.kind === 'stock';

    // Cél részvény: vásárolt darab (javaslat az aktuális árral)
    const buying = dst.kind === 'stock';
    show('tr-to-qty-wrap', buying);
    document.getElementById('tr-to-qty').required = buying;
    if (buying) {
        const spentInStockCur = src.currency === dst.currency ? amount
            : convertFromHUF(convertToHUF(amount, src.currency) ?? NaN, dst.currency);
        document.getElementById('tr-to-qty-hint').textContent = dst.last_price && spentInStockCur
            ? `Mai árral (${formatMoney(dst.last_price, dst.currency)}) ez kb. ${(spentInStockCur / dst.last_price).toFixed(4).replace('.', ',')} db. A brókernél látott pontos darabszámot írd be.`
            : 'A brókernél látott pontos darabszámot írd be.';
    }

    // Eltérő deviza (nem részvényvásárlásnál): jóváírt összeg
    const fx = !buying && src.currency !== dst.currency;
    show('tr-to-amount-wrap', fx);
    document.getElementById('tr-to-amount').required = fx;
    document.getElementById('tr-to-currency').textContent = dst.currency;
    if (fx) {
        const conv = convertFromHUF(convertToHUF(amount, src.currency) ?? NaN, dst.currency);
        document.getElementById('tr-to-amount').value = amount && conv ? conv.toFixed(2) : '';
    }
}

async function saveTransfer(e) {
    e.preventDefault();
    const src = trAccount('tr-from'), dst = trAccount('tr-to');
    const val = id => document.getElementById(id).value;
    const data = {
        from_id: src && src.id,
        to_id: dst && dst.id,
        amount: val('tr-amount'),
        to_amount: val('tr-to-amount') || undefined,
        from_qty: val('tr-from-qty') || undefined,
        to_qty: val('tr-to-qty') || undefined,
        date: val('tr-date'),
        note: val('tr-note').trim()
    };
    if (src && src.kind === 'manual' && parseFloat(data.amount) > src.balance &&
        !confirm(`A(z) ${src.name} egyenlege (${formatMoney(src.balance, src.currency)}) kevesebb az összegnél. Így is rögzíted?`)) return;
    try {
        await api('/api/transfers', jsonOptions('POST', data));
    } catch (err) {
        showToast(err.message, 'error');
        return;
    }
    toggleModal('transferModal');
    showToast(`Átvezetve: ${src.name} › ${src.description} → ${dst.name} › ${dst.description}`);
    fetchData();
}

async function deleteTransfer(id) {
    if (!confirm('Biztosan törlöd ezt az átvezetést? Mindkét számla egyenlege (és a darabszám) visszaáll.')) return;
    try {
        const res = await api('/api/transfers/' + id, { method: 'DELETE' });
        showToast(res.skipped && res.skipped.length
            ? `Törölve. Nem létező számla nem állt vissza: ${res.skipped.join(', ')}`
            : 'Átvezetés törölve, egyenlegek visszaállítva');
    } catch (err) {
        showToast(err.message, 'error');
    }
    fetchData();
}

function renderTransfers() {
    const list = document.getElementById('transfers-list');
    if (!list) return;
    list.innerHTML = '';
    if (transfersLog.length === 0) {
        list.innerHTML = '<tr><td colspan="5" class="text-center py-6 text-slate-500">Még nincs átvezetés. Használd az „Átvezetés” gombot.</td></tr>';
        return;
    }
    const qtyFmt = new Intl.NumberFormat('hu-HU', { maximumFractionDigits: 6 });
    transfersLog.slice(0, 100).forEach(t => {
        const fromTxt = `${esc(t.from_label)}<br><span class="text-red-500 font-semibold">−${formatMoney(t.from_amount, t.from_currency)}</span>` +
            (t.from_qty ? ` <span class="text-xs text-slate-400">(${qtyFmt.format(t.from_qty)} db eladva)</span>` : '');
        const toTxt = `${esc(t.to_label)}<br><span class="text-emerald-600 font-semibold">` +
            (t.to_qty ? `+${qtyFmt.format(t.to_qty)} db` : `+${formatMoney(t.to_amount, t.to_currency)}`) + '</span>';
        const tr = document.createElement('tr');
        tr.className = 'border-b border-slate-50 hover:bg-slate-50/50 transition-colors text-sm';
        tr.innerHTML = `
            <td class="py-3 px-3 text-slate-600 whitespace-nowrap">${esc(t.date)}</td>
            <td class="py-3 px-3">${fromTxt}</td>
            <td class="py-3 px-3"><i class="fa-solid fa-arrow-right text-slate-300 mr-2"></i>${toTxt}</td>
            <td class="py-3 px-3 text-slate-500">${esc(t.note)}</td>
            <td class="py-3 px-3 text-center"><button onclick="deleteTransfer(${t.id})" class="text-slate-400 hover:text-red-500 p-1" title="Törlés (visszaállítás)"><i class="fa-solid fa-trash"></i></button></td>
        `;
        list.appendChild(tr);
    });
}

// ------------------------------------------------------------ Export, előzmények, beállítások

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportCsv() {
    downloadBlob(Store.exportCsv(), `szamlak-${localISODate()}.csv`);
}

function exportJson() {
    downloadBlob(Store.exportJson(), `penzugyek-${localISODate()}.json`);
}

function openHistory() {
    window.open(Store.historyUrl(), '_blank', 'noopener');
}

function setSyncStatus(msg) {
    const el = document.getElementById('sync-status');
    if (!el) return;
    document.getElementById('sync-status-text').textContent = msg;
    el.title = msg;
    el.classList.toggle('hidden', !msg);
}

const fmtDateHu = iso => iso ? iso.replace(/-/g, '. ') + '.' : '';

function renderSettingsInfo() {
    renderLockSettings();
    const c = Store.config();
    const info = document.getElementById('settings-info');
    if (info) info.textContent = `Adatrepó: ${c.owner}/${c.repo} · fájl: ${c.path} · ág: ${c.branch}`;

    const t = Store.tokenInfo();
    const status = document.getElementById('token-status');
    if (status) {
        let html;
        if (!t.hasToken) {
            html = '<span class="text-red-600 font-semibold"><i class="fa-solid fa-circle-xmark mr-1"></i>Nincs token megadva ezen az eszközön.</span>';
        } else if (t.daysLeft === null) {
            html = '<span class="text-emerald-700 font-semibold"><i class="fa-solid fa-circle-check mr-1"></i>Kapcsolódva.</span> <span class="text-slate-500">A lejárat nem ismert: add meg lent, és szólok, mielőtt lejár.</span>';
        } else if (t.daysLeft < 0) {
            html = `<span class="text-red-600 font-semibold"><i class="fa-solid fa-circle-xmark mr-1"></i>A token lejárt (${esc(fmtDateHu(t.expires))}).</span> Cseréld le lent.`;
        } else if (t.daysLeft <= 14) {
            html = `<span class="text-amber-700 font-semibold"><i class="fa-solid fa-triangle-exclamation mr-1"></i>A token ${t.daysLeft === 0 ? 'ma' : t.daysLeft + ' nap múlva'} lejár (${esc(fmtDateHu(t.expires))}).</span> Érdemes most lecserélni.`;
        } else {
            html = `<span class="text-emerald-700 font-semibold"><i class="fa-solid fa-circle-check mr-1"></i>Kapcsolódva.</span> <span class="text-slate-500">Lejár: ${esc(fmtDateHu(t.expires))} (még ${t.daysLeft} nap).</span>`;
        }
        status.innerHTML = html;
    }
    const expInput = document.getElementById('token-expiry');
    if (expInput) {
        expInput.value = t.expires || '';
        expInput.disabled = t.source === 'github';
        document.getElementById('token-expiry-hint').textContent = t.source === 'github'
            ? 'A lejárati dátumot a GitHub közölte, ezért nem kell beállítani.'
            : 'A GitHub a token létrehozásakor mutatja a lejáratot (Expiration). Csak emlékeztetőnek kell.';
    }

    const prices = document.getElementById('prices-status');
    if (prices) {
        const upd = Store.pricesUpdatedAt();
        prices.textContent = upd ? `Legutóbbi frissítés: ${upd.replace('T', ' ').slice(0, 16)}` : 'Még nem volt árfolyam-frissítés.';
    }
}

// Figyelmeztetés minden oldalon, ha a token lejárt vagy két héten belül lejár
function renderTokenWarning() {
    const t = Store.tokenInfo();
    const warn = document.getElementById('token-warning');
    const badge = document.getElementById('nav-settings-badge');
    const soon = t.hasToken && t.daysLeft !== null && t.daysLeft <= 14;
    badge.classList.toggle('hidden', !soon);
    if (!soon) {
        warn.classList.add('hidden');
        return;
    }
    const when = t.daysLeft < 0 ? 'lejárt' : t.daysLeft === 0 ? 'ma lejár' : `${t.daysLeft} nap múlva lejár`;
    warn.innerHTML = `<i class="fa-solid fa-key mr-2"></i>A GitHub-tokened <b>${when}</b> (${esc(fmtDateHu(t.expires))}). Lejárat után az app nem tud menteni. <button onclick="switchTab('settings')" class="underline font-semibold">Csere a Beállításokban</button>`;
    warn.classList.remove('hidden');
}

function saveTokenExpiry() {
    try {
        Store.setManualExpiry(document.getElementById('token-expiry').value);
        showToast('Lejárat mentve ezen az eszközön');
    } catch (e) {
        showToast(e.message, 'error');
    }
    renderSettingsInfo();
    renderTokenWarning();
}

async function replaceToken(e) {
    e.preventDefault();
    const input = document.getElementById('new-token');
    const err = document.getElementById('new-token-error');
    const btn = document.getElementById('new-token-submit');
    btn.disabled = true;
    btn.textContent = 'Ellenőrzés…';
    err.classList.add('hidden');
    try {
        await Store.connect(input.value.trim(), {}, document.getElementById('new-token-expiry').value || null);
        input.value = '';
        document.getElementById('new-token-expiry').value = '';
        showToast('Új token mentve és ellenőrizve');
        await fetchRates();
        await fetchData();
    } catch (ex) {
        err.textContent = ex.message + ' A régi token maradt érvényben.';
        err.classList.remove('hidden');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Token cseréje';
        renderSettingsInfo();
        renderTokenWarning();
    }
}

function openDataRepo() {
    window.open(Store.dataUrl(), '_blank', 'noopener');
}

async function reloadFromGithub() {
    setSyncStatus('Betöltés a GitHubról…');
    try {
        await Store.load();
        await fetchRates();
        await fetchData();
        showToast('Adatok újratöltve');
    } catch (e) {
        showToast(e.message, 'error');
    } finally {
        setSyncStatus('');
        renderSettingsInfo();
    }
}

function showLogin(message = '') {
    const c = Store.config();
    document.getElementById('login-owner').value = c.owner;
    document.getElementById('login-repo').value = c.repo;
    document.getElementById('login-path').value = c.path;
    document.getElementById('login-token').value = '';
    document.getElementById('login-expiry').value = '';
    const err = document.getElementById('login-error');
    err.textContent = message;
    err.classList.toggle('hidden', !message);
    document.getElementById('loginModal').classList.remove('hidden');
    setTimeout(() => document.getElementById('login-token').focus(), 50);
}

async function submitLogin(e) {
    e.preventDefault();
    const btn = document.getElementById('login-submit');
    const err = document.getElementById('login-error');
    const tokenValue = document.getElementById('login-token').value.trim();
    const cfg = {
        owner: document.getElementById('login-owner').value.trim(),
        repo: document.getElementById('login-repo').value.trim(),
        path: document.getElementById('login-path').value.trim() || 'financedata.json'
    };
    btn.disabled = true;
    btn.textContent = 'Kapcsolódás…';
    err.classList.add('hidden');
    try {
        const res = await Store.connect(tokenValue, cfg, document.getElementById('login-expiry').value || null);
        document.getElementById('login-token').value = '';
        document.getElementById('loginModal').classList.add('hidden');
        showToast(res.isNew
            ? 'Kapcsolódva. A data repóban még nincs adatfájl: az első mentés létrehozza.'
            : 'Kapcsolódva, adatok betöltve');
        init();
    } catch (ex) {
        err.textContent = ex.message;
        err.classList.remove('hidden');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Belépés';
    }
}

function logout() {
    if (!confirm('Kijelentkezel ezen az eszközön? A token törlődik ebből a böngészőből (az adataid a GitHubon maradnak).')) return;
    Store.logout();
    location.reload();
}

// Start
init();
