// Lokalna baza w przeglądarce (IndexedDB) – dzięki niej wszystko działa bez internetu.
//
// Magazyny:
//   meta      – wersja bazy przepisów, osoby, kategorie, miary; ustawienia tego urządzenia
//   przepisy  – przepisy (z importu RESPO, później też własne)
//   produkty  – baza produktów
//   wpisy     – plan dni: posiłki obu osób, odhaczenia, posiłki spoza planu
//   listy     – listy zakupów
// Każdy wpis i lista mają pola: id, zmienil (kto), zmieniono (kiedy), usuniety – pod synchronizację (etap 5).
// Każda zmiana zapisana przez zapisz() trafia też do „kolejki” (meta/doWyslania), którą synchronizacja wysyła do chmury.
import { trybChmury, pobierzPlik } from './chmura.js';

const NAZWA = 'dieta-app';
const WERSJA_SCHEMATU = 2;

// Safari na iPhonie potrafi po nocy w tle „zgubić” połączenie z bazą (błędy typu „Attempt to get a record
// from database without an in-progress transaction”) albo zawiesić otwieranie. Dlatego: limit czasu na
// otwarcie, zapominanie zepsutego połączenia i jedna ponowna próba każdej operacji (przezDb).
let polaczenie;
let ukrytoO = 0;
function zapomnij() {
  const stare = polaczenie;
  polaczenie = null;
  stare?.then((db) => { try { db.close(); } catch { /* już zamknięte */ } }).catch(() => {});
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) ukrytoO = Date.now();
  else if (ukrytoO && Date.now() - ukrytoO > 5 * 60 * 1000) zapomnij();   // po dłuższej przerwie – świeże połączenie
});

function otworz() {
  if (polaczenie) return polaczenie;
  const p = new Promise((ok, blad) => {
    const limit = setTimeout(() => blad(new Error('Baza w telefonie nie odpowiada.')), 8000);
    const req = indexedDB.open(NAZWA, WERSJA_SCHEMATU);
    req.onupgradeneeded = () => {
      const db = req.result;
      const jest = (n) => db.objectStoreNames.contains(n);
      if (!jest('meta')) db.createObjectStore('meta');
      if (!jest('przepisy')) db.createObjectStore('przepisy', { keyPath: 'id' });
      if (!jest('produkty')) db.createObjectStore('produkty', { keyPath: 'id' });
      if (!jest('wpisy')) db.createObjectStore('wpisy', { keyPath: 'id' }).createIndex('data', 'data');
      if (!jest('listy')) db.createObjectStore('listy', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      clearTimeout(limit);
      const db = req.result;
      db.onclose = () => { if (polaczenie === p) polaczenie = null; };
      db.onversionchange = () => { db.close(); if (polaczenie === p) polaczenie = null; };
      ok(db);
    };
    req.onerror = () => { clearTimeout(limit); blad(req.error); };
  });
  polaczenie = p;
  p.catch(() => { if (polaczenie === p) polaczenie = null; });
  return p;
}

/** Wykonuje operację na bazie; gdy połączenie okaże się zepsute – otwiera je od nowa i próbuje jeszcze raz. */
async function przezDb(operacja) {
  for (let proba = 1; ; proba++) {
    try {
      return await operacja(await otworz());
    } catch (e) {
      if (proba >= 3 || e?.name === 'QuotaExceededError' || e?.name === 'ConstraintError') throw e;
      console.warn('Baza: ponawiam po błędzie', e);
      zapomnij();
      await new Promise((r) => setTimeout(r, 300 * proba));
    }
  }
}

const zadanie = (req) => new Promise((ok, blad) => { req.onsuccess = () => ok(req.result); req.onerror = () => blad(req.error); });
const koniec = (tx) => new Promise((ok, blad) => { tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => blad(tx.error); });

async function zapiszBaze(db, baza) {
  const tx = db.transaction(['meta', 'przepisy', 'produkty', 'wpisy'], 'readwrite');
  const przepisy = tx.objectStore('przepisy');
  const produkty = tx.objectStore('produkty');
  // własne przepisy (zrodlo 'wlasne') zostają – podmieniamy tylko te z RESPO
  const wpisy = tx.objectStore('wpisy');
  const [stare, stareProdukty, klucze] = await Promise.all([
    zadanie(przepisy.getAll()), zadanie(produkty.getAll()), zadanie(wpisy.getAllKeys()),
  ]);
  for (const p of stare) if (p.zrodlo !== 'wlasne') przepisy.delete(p.id);
  for (const p of stareProdukty) if (!p.wlasny) produkty.delete(p.id);
  for (const p of baza.przepisy) przepisy.put(p);
  for (const p of baza.produkty) produkty.put(p);
  // plan z RESPO dopisujemy tylko tam, gdzie nie ma jeszcze wpisu (zmiany w aplikacji nigdy nie są nadpisywane)
  const sa = new Set(klucze.map(String));
  for (const w of baza.planRespo || []) if (!sa.has(String(w.id))) wpisy.put(w);
  const { przepisy: _a, produkty: _b, planRespo: _c, ...meta } = baza;
  tx.objectStore('meta').put(meta, 'baza');
  await koniec(tx);
}

async function wersjaNaSerwerze() {
  // Krótki limit: przy słabym zasięgu nie czekamy w nieskończoność – otwieramy to, co jest w telefonie.
  const limit = new Promise((_, nie) => setTimeout(() => nie(new Error('limit czasu')), 6000));
  try {
    return await Promise.race([limit, (async () => {
      const r = trybChmury() ? await pobierzPlik('wersja.json') : await fetch('data/wersja.json', { cache: 'no-store' });
      return r.ok ? (await r.json()).wersja : null;
    })()]);
  } catch {
    return null;                        // brak połączenia – normalne offline
  }
}

async function pobierzBaze(wersja) {
  if (trybChmury()) return (await pobierzPlik('baza.json')).json();
  const r = await fetch(`data/baza.json?v=${wersja}`);
  if (!r.ok) throw new Error(`Serwer zwrócił błąd ${r.status} przy pobieraniu bazy.`);
  return r.json();
}

/** Zwraca { wersja, utworzono, osoby, kategorie, miary, przepisy, produkty, wpisy, listy, ustawienia, zrodlo, serwerDostepny } */
export async function wczytajWszystko(status = () => {}) {
  const lokalna = await przezDb((db) => zadanie(db.transaction('meta').objectStore('meta').get('baza')));
  const zdalna = await wersjaNaSerwerze();
  let zrodlo = 'telefon';

  if (zdalna && (!lokalna || lokalna.wersja !== zdalna)) {
    status(lokalna ? 'Pobieram nowszą bazę przepisów…' : 'Pierwsze uruchomienie: pobieram bazę przepisów…');
    const baza = await pobierzBaze(zdalna);
    await przezDb((db) => zapiszBaze(db, baza));
    zrodlo = 'serwer';
  } else if (!lokalna) {
    throw new Error(trybChmury()
      ? 'W telefonie nie ma jeszcze bazy przepisów. Za pierwszym razem aplikację trzeba otworzyć z internetem.'
      : 'W telefonie nie ma jeszcze bazy przepisów, a serwer jest niedostępny. ' +
        'Za pierwszym razem aplikację trzeba otworzyć przy działającym serwerze.');
  }

  const [meta, ustawienia, przepisy, produkty, wpisy, listy] = await przezDb((db) => {
    const tx = db.transaction(['meta', 'przepisy', 'produkty', 'wpisy', 'listy']);
    return Promise.all([
      zadanie(tx.objectStore('meta').get('baza')),
      zadanie(tx.objectStore('meta').get('ustawienia')),
      zadanie(tx.objectStore('przepisy').getAll()),
      zadanie(tx.objectStore('produkty').getAll()),
      zadanie(tx.objectStore('wpisy').getAll()),
      zadanie(tx.objectStore('listy').getAll()),
    ]);
  });
  return { ...meta, przepisy, produkty, wpisy, listy, ustawienia: ustawienia || {}, zrodlo, serwerDostepny: Boolean(zdalna) };
}

// ---------------------------------------------------------------- zapis i kolejka do wysłania
export const SYNCHRONIZOWANE = ['wpisy', 'listy', 'przepisy', 'produkty'];
const doKolejki = (magazyn, r) => SYNCHRONIZOWANE.includes(magazyn)
  && (magazyn !== 'przepisy' || r.zrodlo === 'wlasne') && (magazyn !== 'produkty' || r.wlasny);

/** Zapisuje rekordy w magazynie (put). zSerwera = rekordy przyszły z chmury (nie wysyłamy ich z powrotem). */
export async function zapisz(magazyn, rekordy, { zSerwera = false } = {}) {
  const lista = [].concat(rekordy);
  const nowe = zSerwera ? [] : lista.filter((r) => doKolejki(magazyn, r)).map((r) => `${magazyn}:${r.id}`);
  await przezDb(async (db) => {
    const tx = db.transaction([magazyn, 'meta'], 'readwrite');
    const st = tx.objectStore(magazyn);
    for (const r of lista) st.put(r);
    if (nowe.length) {
      const meta = tx.objectStore('meta');
      const k = (await zadanie(meta.get('doWyslania'))) || {};
      for (const n of nowe) k[n] = true;
      meta.put(k, 'doWyslania');
    }
    await koniec(tx);
  });
  if (nowe.length) window.dispatchEvent(new Event('dieta-zmiana'));
}

/** Dopisuje klucze „magazyn:id” do kolejki (np. wspólne ustawienia). */
export async function dodajDoKolejki(klucze) {
  await przezDb(async (db) => {
    const tx = db.transaction('meta', 'readwrite');
    const meta = tx.objectStore('meta');
    const k = (await zadanie(meta.get('doWyslania'))) || {};
    for (const n of klucze) k[n] = true;
    meta.put(k, 'doWyslania');
    await koniec(tx);
  });
  window.dispatchEvent(new Event('dieta-zmiana'));
}

export async function kolejka() {
  return przezDb(async (db) => Object.keys((await zadanie(db.transaction('meta').objectStore('meta').get('doWyslania'))) || {}));
}

/** Usuwa z kolejki wysłane klucze – chyba że rekord zmienił się w trakcie wysyłania (wersje: klucz -> zmieniono). */
export async function odznaczWyslane(wersje) {
  return przezDb((db) => odznaczWyslaneW(db, wersje));
}
async function odznaczWyslaneW(db, wersje) {
  const magazyny = [...new Set(Object.keys(wersje).map((k) => k.split(':')[0]).filter((m) => SYNCHRONIZOWANE.includes(m)))];
  const tx = db.transaction(['meta', ...magazyny], 'readwrite');
  const meta = tx.objectStore('meta');
  const pozycje = Object.entries(wersje);
  // wszystkie odczyty naraz, potem jeden zapis – bez przerw, w których Safari mógłby zamknąć transakcję
  const [k0, ...teraz] = await Promise.all([
    zadanie(meta.get('doWyslania')),
    ...pozycje.map(([klucz]) => {
      const [m, ...reszta] = klucz.split(':');
      return magazyny.includes(m) ? zadanie(tx.objectStore(m).get(idZ(reszta.join(':')))) : Promise.resolve(null);
    }),
  ]);
  const k = k0 || {};
  pozycje.forEach(([klucz, zmieniono], i) => {
    if (teraz[i] && teraz[i].zmieniono !== zmieniono) return;
    delete k[klucz];
  });
  meta.put(k, 'doWyslania');
  await koniec(tx);
}

/** Klucze w IndexedDB bywają liczbami (np. przepisy z RESPO) – w kolejce są tekstem. */
const idZ = (s) => (/^\d+$/.test(s) ? Number(s) : s);

export async function pobierzRekordy(magazyn, idki) {
  // najpierw wszystkie odczyty naraz (bez czekania między nimi – Safari lubi zamykać transakcję w przerwie)
  const [jakoLiczby, jakoTekst] = await przezDb((db) => {
    const st = db.transaction(magazyn).objectStore(magazyn);
    return Promise.all([
      Promise.all(idki.map((id) => zadanie(st.get(idZ(id))))),
      Promise.all(idki.map((id) => zadanie(st.get(String(id))))),
    ]);
  });
  return idki.map((_, i) => jakoLiczby[i] ?? jakoTekst[i]);
}

export async function czytajMeta(klucz) {
  return przezDb((db) => zadanie(db.transaction('meta').objectStore('meta').get(klucz)));
}
export async function zapiszMeta(klucz, wartosc) {
  await przezDb((db) => {
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put(wartosc, klucz);
    return koniec(tx);
  });
}

export async function zapiszUstawienia(ustawienia) {
  await przezDb((db) => {
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put(ustawienia, 'ustawienia');
    return koniec(tx);
  });
}
