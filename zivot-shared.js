// "To je život" - evidence příjmů a výdajů (19. 12. 2026, v40).
//
// Sdílený modul pro index.html (dialog po kliknutí na ＋) a zivot.html
// (samostatná stránka pro rychlý zápis z mobilu). Obsahuje formulář záznamu
// včetně štítků a přílohy a ukládání do Firestore - ať se obě místa
// nerozejdou (poučení z Bug-5, viz shared-config.js).
//
// DŮLEŽITÉ PRO NASAZENÍ: soubor musí ležet vedle index.html a zivot.html
// (načítají ho relativní cestou "./zivot-shared.js").
//
// Datový model:
//   zivotZaznamy/<auto-id>:
//     uid, datum (ISO den), typ ("prijem" | "vydaj"), castka (číslo v Kč,
//     vždy kladné, na 2 desetinná místa), stitky (pole), popis (prostý
//     text), proplatit (bool), kreditka (bool, od v42; od v44 jen evidenční - nepočítá se),
//     zdroj (od v51: klíč z ZIVOT_ZDROJE - účet/zdroj peněz; starší záznamy ho nemají),
//     sporeni (bool, od v46; jen u výdajů - počítá se do výdajů, v grafu jinou barvou), priloha (null nebo {id, nazev, mime,
//     velikost, casti}), vytvoreno, upraveno
//   zivotPrilohy/<zaznamId>_<prilohaId>_<poradi>:
//     uid, zaznamId, prilohaId, poradi, data (kus base64 data-URL)
//
// Proč přílohy po kouscích: Firebase je na bezplatném plánu Spark, takže
// není k dispozici Cloud Storage a soubor se ukládá přímo do Firestore. Ten
// dovolí nejvýš 1 MiB na dokument - příloha se proto rozdělí na kousky po
// 900 000 znacích do samostatné kolekce. Seznam záznamů tak zůstane malý
// a rychlý, příloha se stahuje až při otevření záznamu. Celý záznam včetně
// kousků se zapisuje jedním atomickým writeBatch (limit požadavku 10 MiB,
// proto max. 5 MB na soubor).

import {
  doc, collection, writeBatch, getDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

export const ZIVOT_COL = "zivotZaznamy";
export const ZIVOT_PRILOHY_COL = "zivotPrilohy";

// Zdroj finančních prostředků (v51, 26. 12. 2026, na žádost Iri). Ukládá se
// klíč (pole `zdroj`), zobrazuje se popisek. Pořadí = pořadí ve výběru.
// Je to jen informace odkud/kam peníze jdou - na započítávání do součtů
// nemá vliv (příznaky Kreditka / Spoření / Proplatit zůstávají zvlášť).
export const ZIVOT_ZDROJE = [
  { key: "csob", label: "ČSOB" },
  { key: "airbank", label: "Airbank" },
  { key: "mbank", label: "mBank" },
  { key: "kreditka-csob", label: "kreditka ČSOB" },
  { key: "hotovost", label: "hotovost" },
  { key: "sporeni", label: "spoření" }
];
export function zdrojLabel(key) {
  if (key === "domacnost") return "Domácnost";
  const z = ZIVOT_ZDROJE.find(x => x.key === key);
  return z ? z.label : "neuvedeno";
}

// Přehledy (v61, 2. 1. 2027): vedle "To je život" je přehled "Domácnost".
// Záznamy obou jsou ve stejné kolekci zivotZaznamy, rozlišuje je pole
// `prehled` ("domacnost"; chybějící nebo "zivot" = To je život), takže
// nebylo potřeba měnit pravidla Firestore. Domácnost má jediný zdroj
// "domacnost" (pole Zdroj se ve formuláři nezobrazuje) a nemá příznak kreditka.
export function zivotPrehled(r) {
  return r && r.prehled === "domacnost" ? "domacnost" : "zivot";
}
// Naposledy použitý zdroj (na každém zařízení zvlášť) se předvolí u nového záznamu.
const ZDROJ_STORAGE_KEY = "vtipnici-zivot-zdroj";
function lastZdroj() {
  try {
    const k = localStorage.getItem(ZDROJ_STORAGE_KEY);
    if (ZIVOT_ZDROJE.some(z => z.key === k)) return k;
  } catch (e) {}
  return ZIVOT_ZDROJE[0].key;
}
function rememberZdroj(key) {
  try { localStorage.setItem(ZDROJ_STORAGE_KEY, key); } catch (e) {}
}
export const PRILOHA_MAX_BYTES = 5 * 1024 * 1024;
const CHUNK_CHARS = 900000;
const IMAGE_MAX_PX = 1600;   // účtenky musí zůstat čitelné, proto víc než u poznámek (800 px)
const IMAGE_QUALITY = 0.8;
const SAVE_WAIT_MS = 5000;   // déle než tohle se na potvrzení ze serveru nečeká (offline)

// ---------- Pomocné funkce (používá je i index.html) ----------

export function localTodayStr() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

export function escapeHtml(str) {
  if (str == null) return "";
  return String(str).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function normalizeTagKey(str) {
  return (str || "").toString().trim().replace(/^#/, "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

// "1 234,50 Kč" / "1234.5" / "350" -> 1234.5 ; nesmysl nebo <= 0 -> null
export function parseCastka(raw) {
  const s = (raw || "").toString().replace(/kč/i, "").replace(/[\s\u00a0\u202f]/g, "").replace(",", ".");
  if (!/^\d+(\.\d{0,2})?$/.test(s)) return null;
  const n = Math.round(parseFloat(s) * 100) / 100;
  return n > 0 ? n : null;
}

export function formatKc(n, { sign = false } = {}) {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  const abs = Math.abs(v);
  const txt = abs.toLocaleString("cs-CZ", { minimumFractionDigits: abs % 1 ? 2 : 0, maximumFractionDigits: 2 });
  const prefix = sign ? (v > 0 ? "+" : v < 0 ? "−" : "") : (v < 0 ? "−" : "");
  return `${prefix}${txt} Kč`;
}

export function formatBytes(b) {
  if (b >= 1024 * 1024) return (b / 1024 / 1024).toFixed(1).replace(".", ",") + " MB";
  return Math.max(1, Math.round(b / 1024)) + " kB";
}

// Štítky použité u záznamů, varianta zápisu = nejčastější, seřazené podle četnosti.
export function knownTagsFromRecords(records) {
  const byKey = new Map();
  (records || []).forEach(r => {
    (Array.isArray(r.stitky) ? r.stitky : []).forEach(raw => {
      const t = (raw || "").toString().trim().replace(/^#/, "");
      if (!t) return;
      const key = normalizeTagKey(t);
      let e = byKey.get(key);
      if (!e) { e = { key, count: 0, variants: new Map() }; byKey.set(key, e); }
      e.count++;
      e.variants.set(t, (e.variants.get(t) || 0) + 1);
    });
  });
  return [...byKey.values()].map(e => ({
    key: e.key,
    label: [...e.variants.entries()].sort((x, y) => y[1] - x[1])[0][0],
    count: e.count
  })).sort((x, y) => y.count - x.count || x.label.localeCompare(y.label, "cs"));
}

// ---------- Přílohy ----------

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error || new Error("Soubor nejde přečíst"));
    r.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Obrázek nejde načíst"));
    img.src = src;
  });
}

function dataUrlBytes(dataUrl) {
  const i = dataUrl.indexOf(",");
  const b64 = i >= 0 ? dataUrl.length - i - 1 : dataUrl.length;
  return Math.floor(b64 * 3 / 4);
}

// Vrátí {nazev, mime, velikost, dataUrl}. Obrázek se zmenší (max. 1600 px,
// WebP/JPEG 0,8), PDF se nechá, jak je, jen se zkontroluje velikost.
export async function prepareAttachment(file) {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name || "");
  const isImage = (file.type || "").startsWith("image/");
  if (!isPdf && !isImage) throw new Error("Příloha může být jen obrázek nebo PDF.");
  if (isPdf) {
    if (file.size > PRILOHA_MAX_BYTES) {
      throw new Error(`PDF má ${formatBytes(file.size)}, uložit jde nejvýš ${formatBytes(PRILOHA_MAX_BYTES)}.`);
    }
    const dataUrl = await readAsDataUrl(file);
    return { nazev: file.name || "priloha.pdf", mime: "application/pdf", velikost: file.size, dataUrl };
  }
  const src = await readAsDataUrl(file);
  const img = await loadImage(src);
  const scale = Math.min(1, IMAGE_MAX_PX / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  let dataUrl = canvas.toDataURL("image/webp", IMAGE_QUALITY);
  let mime = "image/webp";
  if (dataUrl.indexOf("data:image/webp") !== 0) { dataUrl = canvas.toDataURL("image/jpeg", IMAGE_QUALITY); mime = "image/jpeg"; }
  const ext = mime === "image/webp" ? "webp" : "jpg";
  const base = (file.name || "obrazek").replace(/\.[^.]+$/, "");
  const velikost = dataUrlBytes(dataUrl);
  if (velikost > PRILOHA_MAX_BYTES) throw new Error("Obrázek je i po zmenšení moc velký.");
  return { nazev: `${base}.${ext}`, mime, velikost, dataUrl };
}

function chunkIds(zaznamId, priloha) {
  const ids = [];
  for (let i = 0; i < (priloha.casti || 0); i++) ids.push(`${zaznamId}_${priloha.id}_${i}`);
  return ids;
}

// Stáhne kousky přílohy a vrátí Blob.
export async function loadAttachmentBlob(db, zaznamId, priloha) {
  const snaps = await Promise.all(chunkIds(zaznamId, priloha).map(id => getDoc(doc(db, ZIVOT_PRILOHY_COL, id))));
  if (snaps.some(s => !s.exists())) throw new Error("Část přílohy chybí.");
  const dataUrl = snaps.map(s => s.data().data).join("");
  const res = await fetch(dataUrl);
  return res.blob();
}

function randomId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

// Commit, na který se čeká nejvýš SAVE_WAIT_MS - bez signálu by jinak
// "Ukládám…" viselo. Firestore má zápis v lokální frontě a odešle ho sám.
async function commitWithTimeout(batch) {
  const p = batch.commit();
  let timer;
  const t = new Promise(resolve => { timer = setTimeout(() => resolve("pending"), SAVE_WAIT_MS); });
  const r = await Promise.race([p.then(() => "ok"), t]);
  clearTimeout(timer);
  if (r === "pending") {
    p.catch(err => console.error("Odložený zápis selhal:", err));
  }
  return r;
}

export async function deleteZivotRecord(db, record) {
  const batch = writeBatch(db);
  batch.delete(doc(db, ZIVOT_COL, record.id));
  if (record.priloha) chunkIds(record.id, record.priloha).forEach(id => batch.delete(doc(db, ZIVOT_PRILOHY_COL, id)));
  return commitWithTimeout(batch);
}

// ---------- Styly formuláře (vloží se jednou do stránky) ----------
// Používají proměnné, které mají obě stránky: --paper, --ink, --ink-soft,
// --line, --accent, --accent-soft, --accent-dark.
const FORM_CSS = `
.zf { text-align: left; }
.zf-title { margin: 0 0 14px; font-size: 18px; font-weight: 700; }
.zf-field { margin-bottom: 12px; }
.zf-field > label, .zf-label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; color: var(--ink-soft); }
.zf input[type=date], .zf input[type=text], .zf textarea, .zf select {
  width: 100%; padding: 11px 12px; border-radius: 10px; border: 1.5px solid var(--line);
  font-size: 16px; background: var(--paper); color: var(--ink); outline: none; font-family: inherit;
}
.zf input:focus, .zf textarea:focus { border-color: var(--accent); }
.zf textarea { resize: vertical; min-height: 64px; }
.zf-type { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 14px; }
.zf-type-opt { display: flex; align-items: center; justify-content: center; gap: 8px; padding: 11px 8px; border: 2px solid var(--line); border-radius: 12px; font-size: 15.5px; font-weight: 700; cursor: pointer; color: var(--ink-soft); user-select: none; -webkit-tap-highlight-color: transparent; }
.zf-type-opt input { width: 18px; height: 18px; margin: 0; accent-color: var(--accent); }
.zf-type-opt.zf-on.zf-type-vydaj { border-color: #e76624; background: rgba(244,114,48,0.12); color: var(--ink); }
.zf-type-opt.zf-on.zf-type-prijem { border-color: #00a888; background: rgba(0,184,148,0.12); color: var(--ink); }
.zf-row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.zf-castka { font-weight: 700; font-size: 18px !important; text-align: right; }
.zf-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 6px 8px; border: 1.5px solid var(--line); border-radius: 10px; background: var(--paper); }
.zf-tags:focus-within { border-color: var(--accent); }
.zf-chips { display: contents; }
.zf-chip { display: inline-flex; align-items: center; gap: 5px; font-size: 13px; font-weight: 600; background: var(--accent-soft); color: var(--accent-dark); padding: 4px 6px 4px 10px; border-radius: 999px; }
.zf-chip button { background: transparent; border: none; cursor: pointer; color: inherit; font-size: 15px; line-height: 1; padding: 0 3px; opacity: .7; }
.zf-tag-wrap { position: relative; flex: 1; min-width: 120px; display: inline-flex; }
.zf .zf-tag-input { border: none !important; padding: 5px 2px !important; background: transparent !important; }
.zf-suggest { display: none; position: absolute; top: calc(100% + 4px); left: 0; min-width: 200px; max-width: 280px; background: var(--paper); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 4px 16px rgba(0,0,0,0.15); padding: 4px; z-index: 400; }
.zf-suggest.zf-visible { display: block; }
.zf-suggest-item { display: flex; justify-content: space-between; gap: 10px; width: 100%; background: transparent; border: none; border-radius: 7px; padding: 10px; font-size: 14.5px; font-weight: 600; color: var(--accent-dark); cursor: pointer; text-align: left; }
.zf-suggest-item:hover, .zf-suggest-item.zf-active { background: var(--accent-soft); }
.zf-suggest-count { font-size: 11.5px; color: var(--ink-soft); }
.zf-check { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border: 1.5px solid var(--line); border-radius: 10px; margin-bottom: 12px; cursor: pointer; font-size: 15px; font-weight: 700; }
.zf-check input { width: 20px; height: 20px; margin: 1px 0 0; flex-shrink: 0; accent-color: #6a4ce2; }
.zf-check-hint { display: block; font-size: 12px; font-weight: 500; color: var(--ink-soft); margin-top: 2px; }
.zf-att { border: 1.5px dashed var(--line); border-radius: 10px; padding: 10px; }
.zf-att-current { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 13.5px; }
.zf-att-current:empty { display: none; }
.zf-att-current + .zf-att-btns { margin-top: 10px; }
.zf-att-thumb { width: 64px; height: 64px; object-fit: cover; border-radius: 8px; border: 1px solid var(--line); background: var(--paper); }
.zf-att-name { flex: 1; min-width: 120px; word-break: break-all; }
.zf-att-name small { color: var(--ink-soft); }
.zf-att-link { color: var(--accent-dark); font-weight: 700; text-decoration: none; white-space: nowrap; }
.zf-btn-mini { display: inline-flex; align-items: center; justify-content: center; gap: 6px; font-size: 13.5px; font-weight: 600; padding: 8px 12px; border-radius: 9px; border: 1.5px solid var(--line); background: var(--paper); color: var(--ink-soft); cursor: pointer; font-family: inherit; }
.zf-btn-mini:hover { background: var(--accent-soft); color: var(--accent-dark); }
.zf-att-btns { display: flex; gap: 8px; flex-wrap: wrap; }
.zf-file { display: none; }
.zf-status { min-height: 18px; font-size: 13px; color: var(--ink-soft); margin: 4px 0 10px; }
.zf-status.zf-error { color: #c0392b; font-weight: 600; }
.zf-btns { display: flex; gap: 8px; }
.zf-btns .zf-btn { flex: 1; }
.zf-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; background: var(--accent); color: #fff; border: none; padding: 12px 14px; border-radius: 11px; font-size: 15px; font-weight: 700; cursor: pointer; font-family: inherit; }
.zf-btn:disabled { opacity: .6; cursor: default; }
.zf-btn-secondary { background: transparent; color: var(--ink-soft); border: 1.5px solid var(--line); }
.zf-btn-danger { background: transparent; color: #c0392b; border: 1.5px solid var(--line); flex: 0 0 auto !important; }
`;

function injectCss() {
  if (document.getElementById("zivotFormCss")) return;
  const st = document.createElement("style");
  st.id = "zivotFormCss";
  st.textContent = FORM_CSS;
  document.head.appendChild(st);
}

let formCounter = 0;

// Vytvoří formulář záznamu v `container`.
//   db, getUid()        - Firestore a přihlášený uživatel
//   getKnownTags()      - [{key,label,count}] pro našeptávání štítků
//   showCancel          - zobrazit tlačítko Zrušit (dialog)
//   onSaved(info)       - po uložení: {id, isNew, offline}
//   onDeleted(id)       - po smazání
//   onCancel()          - Zrušit
export function createZivotForm(container, opts) {
  injectCss();
  const { db, getUid, getKnownTags, showCancel = false, onSaved, onDeleted, onCancel } = opts;
  // v61: do kterého přehledu nový záznam patří ("zivot" | "domacnost")
  const getPrehled = opts.getPrehled || (() => "zivot");
  const n = ++formCounter;
  container.innerHTML = `
  <div class="zf">
    <h3 class="zf-title">Nový záznam</h3>
    <div class="zf-type" role="radiogroup" aria-label="Typ záznamu">
      <label class="zf-type-opt zf-type-vydaj"><input type="radio" name="zfTyp${n}" value="vydaj"> Výdaj</label>
      <label class="zf-type-opt zf-type-prijem"><input type="radio" name="zfTyp${n}" value="prijem"> Příjem</label>
    </div>
    <div class="zf-row2">
      <div class="zf-field"><label for="zfDatum${n}">Datum</label><input type="date" id="zfDatum${n}" class="zf-datum"></div>
      <div class="zf-field"><label for="zfCastka${n}">Částka (Kč)</label><input type="text" id="zfCastka${n}" class="zf-castka" inputmode="decimal" autocomplete="off" placeholder="0"></div>
    </div>
    <div class="zf-field zf-zdroj-wrap">
      <label for="zfZdroj${n}">Zdroj</label>
      <select id="zfZdroj${n}" class="zf-zdroj">
        <option value="">— vyber zdroj —</option>
        ${ZIVOT_ZDROJE.map(z => `<option value="${z.key}">${escapeHtml(z.label)}</option>`).join("")}
      </select>
    </div>
    <div class="zf-field">
      <label for="zfTag${n}">Štítky</label>
      <div class="zf-tags">
        <div class="zf-chips"></div>
        <span class="zf-tag-wrap">
          <input type="text" id="zfTag${n}" class="zf-tag-input" placeholder="+ štítek (Enter)" autocomplete="off" autocapitalize="off">
          <div class="zf-suggest" role="listbox"></div>
        </span>
      </div>
    </div>
    <div class="zf-field"><label for="zfPopis${n}">Popis</label><textarea id="zfPopis${n}" class="zf-popis" rows="3" placeholder="Za co / od koho…"></textarea></div>
    <label class="zf-check"><input type="checkbox" class="zf-proplatit"><span>Proplatit<span class="zf-check-hint">Peníze, které se vrací (zaplaceno za někoho, nebo jeho vrácení). V souhrnech se počítají, v grafech ne.</span></span></label>
    <label class="zf-check zf-kreditka-wrap"><input type="checkbox" class="zf-kreditka"><span>💳 Kreditka<span class="zf-check-hint">Jen evidence – nepočítá se do příjmů ani výdajů. Po splacení kreditky zapiš běžný výdaj a příjem s kreditkou. „Proplatit“ má přednost.</span></span></label>
    <label class="zf-check zf-sporeni-wrap"><input type="checkbox" class="zf-sporeni"><span>🐷 Spoření<span class="zf-check-hint">Penzijní spoření, zlato, akcie… Počítá se do výdajů, v grafu se ukáže jinou barvou.</span></span></label>
    <div class="zf-field">
      <span class="zf-label">Příloha</span>
      <div class="zf-att">
        <div class="zf-att-current"></div>
        <div class="zf-att-btns">
          <label class="zf-btn-mini">📎 Obrázek nebo PDF<input type="file" class="zf-file" accept="image/*,application/pdf"></label>
        </div>
      </div>
    </div>
    <div class="zf-status" aria-live="polite"></div>
    <div class="zf-btns">
      <button type="button" class="zf-btn zf-btn-danger zf-delete" style="display:none" title="Smazat záznam">🗑</button>
      ${showCancel ? `<button type="button" class="zf-btn zf-btn-secondary zf-cancel">Zrušit</button>` : ""}
      <button type="button" class="zf-btn zf-save">Uložit</button>
    </div>
  </div>`;

  const q = (s) => container.querySelector(s);
  const titleEl = q(".zf-title");
  const typeOpts = [...container.querySelectorAll(".zf-type-opt")];
  const typeInputs = [...container.querySelectorAll(".zf-type input")];
  const datumEl = q(".zf-datum");
  const zdrojEl = q(".zf-zdroj");
  const zdrojWrap = q(".zf-zdroj-wrap");
  const kreditkaWrap = q(".zf-kreditka-wrap");
  let prehled = "zivot";
  // Domácnost: bez pole Zdroj a bez příznaku Kreditka.
  function applyPrehled(p) {
    prehled = p;
    const dom = p === "domacnost";
    zdrojWrap.style.display = dom ? "none" : "";
    kreditkaWrap.style.display = dom ? "none" : "";
  }
  const castkaEl = q(".zf-castka");
  const chipsEl = q(".zf-chips");
  const tagInput = q(".zf-tag-input");
  const suggestEl = q(".zf-suggest");
  const popisEl = q(".zf-popis");
  const proplatitEl = q(".zf-proplatit");
  const kreditkaEl = q(".zf-kreditka");
  const sporeniEl = q(".zf-sporeni");
  const sporeniWrap = q(".zf-sporeni-wrap");
  const attCurrent = q(".zf-att-current");
  const fileEl = q(".zf-file");
  const statusEl = q(".zf-status");
  const deleteBtn = q(".zf-delete");
  const cancelBtn = q(".zf-cancel");
  const saveBtn = q(".zf-save");

  let editing = null;        // záznam, který se upravuje (null = nový)
  let tags = [];
  let pendingFile = null;    // {nazev, mime, velikost, dataUrl} - nově vybraná příloha
  let removeExisting = false;
  let objectUrl = null;
  let loadToken = 0;
  let busy = false;

  function setStatus(msg, isError = false) {
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("zf-error", !!isError);
  }

  function setType(typ) {
    typeInputs.forEach(i => { i.checked = i.value === typ; });
    typeOpts.forEach(o => o.classList.toggle("zf-on", o.querySelector("input").checked));
    // Spoření dává smysl jen u výdaje (v46) - u příjmu se zaškrtávátko schová.
    sporeniWrap.style.display = typ === "prijem" ? "none" : "";
  }
  typeInputs.forEach(i => i.addEventListener("change", () => setType(i.value)));
  function getType() {
    const c = typeInputs.find(i => i.checked);
    return c ? c.value : "vydaj";
  }

  // ----- Štítky -----
  function renderChips() {
    chipsEl.innerHTML = tags.map((t, i) => `<span class="zf-chip">#${escapeHtml(t)}<button type="button" data-i="${i}" aria-label="Odebrat štítek">×</button></span>`).join("");
  }
  chipsEl.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-i]");
    if (!b) return;
    tags.splice(Number(b.dataset.i), 1);
    renderChips();
  });
  let sugItems = [], sugActive = -1, blurTimer = null;
  function hideSuggest() { sugItems = []; sugActive = -1; suggestEl.classList.remove("zf-visible"); suggestEl.innerHTML = ""; }
  function addTag(raw) {
    const t = (raw || "").trim().replace(/^#/, "").replace(/,+$/, "").trim();
    if (!t) return;
    const key = normalizeTagKey(t);
    if (tags.some(x => normalizeTagKey(x) === key)) return;
    const known = (getKnownTags() || []).find(k => k.key === key);
    tags.push(known ? known.label : t);
    renderChips();
  }
  function commitTagInput(value) {
    const v = value != null ? value : tagInput.value;
    tagInput.value = "";
    hideSuggest();
    addTag(v);
  }
  function renderSuggest() {
    const typed = normalizeTagKey(tagInput.value);
    if (!typed) { hideSuggest(); return; }
    const used = new Set(tags.map(normalizeTagKey));
    sugItems = (getKnownTags() || []).filter(k => k.key.startsWith(typed) && !used.has(k.key) && k.key !== typed).slice(0, 6);
    if (!sugItems.length) { hideSuggest(); return; }
    if (sugActive >= sugItems.length) sugActive = -1;
    suggestEl.innerHTML = sugItems.map((k, i) => `<button type="button" class="zf-suggest-item ${i === sugActive ? "zf-active" : ""}" data-i="${i}"><span>#${escapeHtml(k.label)}</span><span class="zf-suggest-count">${k.count}×</span></button>`).join("");
    suggestEl.classList.add("zf-visible");
  }
  suggestEl.addEventListener("mousedown", e => e.preventDefault());
  suggestEl.addEventListener("click", (e) => {
    const b = e.target.closest(".zf-suggest-item");
    if (!b) return;
    clearTimeout(blurTimer);
    commitTagInput(sugItems[Number(b.dataset.i)].label);
    tagInput.focus();
  });
  tagInput.addEventListener("input", () => {
    // Na Androidu klávesnice často neposílá keydown "," - čárka v textu proto
    // štítek ukončí taky.
    if (tagInput.value.includes(",")) {
      const parts = tagInput.value.split(",");
      tagInput.value = parts.pop();
      parts.forEach(addTag);
    }
    sugActive = -1;
    renderSuggest();
  });
  tagInput.addEventListener("keydown", (e) => {
    const open = sugItems.length > 0;
    if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      const len = sugItems.length;
      sugActive = e.key === "ArrowDown" ? (sugActive + 1) % len : (sugActive <= 0 ? len - 1 : sugActive - 1);
      renderSuggest();
      return;
    }
    if (open && e.key === "Tab" && !e.shiftKey) { e.preventDefault(); commitTagInput(sugItems[Math.max(0, sugActive)].label); return; }
    if (e.key === "Escape" && open) { e.preventDefault(); e.stopPropagation(); hideSuggest(); return; }
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      if (open && sugActive >= 0) commitTagInput(sugItems[sugActive].label);
      else commitTagInput();
    }
  });
  tagInput.addEventListener("blur", () => {
    clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      if (document.activeElement === tagInput) return;
      if (tagInput.value.trim()) commitTagInput(); else hideSuggest();
    }, 300);
  });

  // ----- Příloha -----
  function revokeUrl() { if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; } }

  function renderAttachment() {
    revokeUrl();
    loadToken++;
    if (pendingFile) {
      const isImg = pendingFile.mime.startsWith("image/");
      attCurrent.innerHTML = `${isImg ? `<img class="zf-att-thumb" src="${pendingFile.dataUrl}" alt="">` : `<span style="font-size:28px">📄</span>`}
        <span class="zf-att-name">${escapeHtml(pendingFile.nazev)} <small>(${formatBytes(pendingFile.velikost)}, uloží se s&nbsp;záznamem)</small></span>
        <button type="button" class="zf-btn-mini zf-att-remove">✕ Odebrat</button>`;
      return;
    }
    const p = editing && editing.priloha && !removeExisting ? editing.priloha : null;
    if (!p) { attCurrent.innerHTML = ""; return; }
    const isImg = (p.mime || "").startsWith("image/");
    attCurrent.innerHTML = `<span class="zf-att-thumb-slot">${isImg ? "" : `<span style="font-size:28px">📄</span>`}</span>
      <span class="zf-att-name">${escapeHtml(p.nazev)} <small>(${formatBytes(p.velikost || 0)})</small><br><span class="zf-att-load">Načítám přílohu…</span></span>
      <button type="button" class="zf-btn-mini zf-att-remove">✕ Odebrat</button>`;
    const token = loadToken;
    const recId = editing.id;
    loadAttachmentBlob(db, recId, p).then(blob => {
      if (token !== loadToken) return;
      objectUrl = URL.createObjectURL(blob);
      const loadEl = attCurrent.querySelector(".zf-att-load");
      if (loadEl) loadEl.innerHTML = `<a class="zf-att-link" href="${objectUrl}" target="_blank" rel="noopener" download="${escapeHtml(p.nazev)}">Otevřít / stáhnout</a>`;
      if (isImg) {
        const slot = attCurrent.querySelector(".zf-att-thumb-slot");
        if (slot) slot.innerHTML = `<a href="${objectUrl}" target="_blank" rel="noopener"><img class="zf-att-thumb" src="${objectUrl}" alt="Náhled přílohy"></a>`;
      }
    }).catch(err => {
      if (token !== loadToken) return;
      const loadEl = attCurrent.querySelector(".zf-att-load");
      if (loadEl) loadEl.textContent = "Přílohu se nepodařilo načíst: " + err.message;
    });
  }
  attCurrent.addEventListener("click", (e) => {
    if (!e.target.closest(".zf-att-remove")) return;
    if (pendingFile) pendingFile = null;
    else removeExisting = true;
    renderAttachment();
  });
  fileEl.addEventListener("change", async () => {
    const file = fileEl.files && fileEl.files[0];
    fileEl.value = "";
    if (!file) return;
    setStatus("Připravuji přílohu…");
    try {
      pendingFile = await prepareAttachment(file);
      setStatus("");
      renderAttachment();
    } catch (err) {
      setStatus(err.message, true);
    }
  });

  // ----- Otevření -----
  function fill(record) {
    editing = record || null;
    tags = record && Array.isArray(record.stitky) ? [...record.stitky] : [];
    pendingFile = null;
    removeExisting = false;
    busy = false;
    saveBtn.disabled = false;
    applyPrehled(record ? zivotPrehled(record) : getPrehled());
    titleEl.textContent = record ? "Upravit záznam" : "Nový záznam";
    setType(record ? record.typ : "vydaj");
    datumEl.value = record ? record.datum : localTodayStr();
    castkaEl.value = record ? String(record.castka).replace(".", ",") : "";
    popisEl.value = record ? (record.popis || "") : "";
    proplatitEl.checked = !!(record && record.proplatit);
    // Upravovaný záznam bez zdroje (starší než v51) ukáže "— vyber zdroj —".
    zdrojEl.value = record ? (record.zdroj || "") : lastZdroj();
    kreditkaEl.checked = !!(record && record.kreditka);
    sporeniEl.checked = !!(record && record.sporeni);
    tagInput.value = "";
    hideSuggest();
    renderChips();
    renderAttachment();
    deleteBtn.style.display = record ? "" : "none";
    setStatus("");
  }

  async function save() {
    if (busy) return;
    clearTimeout(blurTimer);
    if (tagInput.value.trim()) commitTagInput();
    const uid = getUid();
    if (!uid) { setStatus("Nejsi přihlášená.", true); return; }
    const datum = datumEl.value;
    const castka = parseCastka(castkaEl.value);
    if (!datum) { setStatus("Vyplň datum.", true); datumEl.focus(); return; }
    if (castka == null) { setStatus("Částka musí být kladné číslo, např. 350 nebo 1 234,50.", true); castkaEl.focus(); return; }
    const dom = prehled === "domacnost";
    const zdroj = dom ? "domacnost" : zdrojEl.value;
    if (!zdroj) { setStatus("Vyber zdroj (ČSOB, Airbank…).", true); zdrojEl.focus(); return; }
    busy = true;
    saveBtn.disabled = true;
    setStatus("Ukládám…");
    try {
      const isNew = !editing;
      const recRef = isNew ? doc(collection(db, ZIVOT_COL)) : doc(db, ZIVOT_COL, editing.id);
      const id = recRef.id;
      const oldPriloha = editing && editing.priloha ? editing.priloha : null;
      let priloha = oldPriloha && !removeExisting ? oldPriloha : null;
      const batch = writeBatch(db);
      if (pendingFile) {
        const pid = randomId();
        const parts = [];
        for (let i = 0; i < pendingFile.dataUrl.length; i += CHUNK_CHARS) parts.push(pendingFile.dataUrl.slice(i, i + CHUNK_CHARS));
        parts.forEach((data, i) => {
          batch.set(doc(db, ZIVOT_PRILOHY_COL, `${id}_${pid}_${i}`), { uid, zaznamId: id, prilohaId: pid, poradi: i, data });
        });
        priloha = { id: pid, nazev: pendingFile.nazev, mime: pendingFile.mime, velikost: pendingFile.velikost, casti: parts.length };
      }
      const data = {
        uid, prehled, datum, typ: getType(), castka, zdroj, stitky: tags.slice(),
        popis: popisEl.value.trim(), proplatit: proplatitEl.checked, kreditka: !dom && kreditkaEl.checked,
        sporeni: getType() === "vydaj" && sporeniEl.checked, priloha,
        upraveno: serverTimestamp()
      };
      if (isNew) { data.vytvoreno = serverTimestamp(); batch.set(recRef, data); }
      else batch.update(recRef, data);
      if (oldPriloha && (!priloha || priloha.id !== oldPriloha.id)) {
        chunkIds(id, oldPriloha).forEach(cid => batch.delete(doc(db, ZIVOT_PRILOHY_COL, cid)));
      }
      if (!dom) rememberZdroj(zdroj);
      const r = await commitWithTimeout(batch);
      busy = false;
      saveBtn.disabled = false;
      if (onSaved) onSaved({ id, isNew, offline: r === "pending" });
    } catch (err) {
      busy = false;
      saveBtn.disabled = false;
      setStatus("Chyba při ukládání: " + err.message, true);
    }
  }

  async function remove() {
    if (!editing || busy) return;
    if (!confirm("Natrvalo smazat tento záznam" + (editing.priloha ? " i s přílohou" : "") + "?")) return;
    busy = true;
    setStatus("Mažu…");
    try {
      const id = editing.id;
      await deleteZivotRecord(db, editing);
      busy = false;
      if (onDeleted) onDeleted(id);
    } catch (err) {
      busy = false;
      setStatus("Chyba při mazání: " + err.message, true);
    }
  }

  saveBtn.addEventListener("click", save);
  deleteBtn.addEventListener("click", remove);
  if (cancelBtn) cancelBtn.addEventListener("click", () => { if (onCancel) onCancel(); });
  castkaEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });

  return {
    openNew(defaults = {}) {
      fill(null);
      if (defaults.datum) datumEl.value = defaults.datum;
      if (defaults.typ) setType(defaults.typ);
    },
    // Kopie záznamu (v45): nový záznam předvyplněný podle `record`, ale
    // s dnešním datem a bez přílohy (příloha se nekopíruje).
    openCopy(record) {
      fill(null);
      applyPrehled(zivotPrehled(record));
      titleEl.textContent = "Kopie záznamu";
      setType(record.typ === "prijem" ? "prijem" : "vydaj");
      castkaEl.value = record.castka != null ? String(record.castka).replace(".", ",") : "";
      popisEl.value = record.popis || "";
      proplatitEl.checked = !!record.proplatit;
      zdrojEl.value = record.zdroj || lastZdroj();
      kreditkaEl.checked = !!record.kreditka;
      sporeniEl.checked = !!record.sporeni;
      tags = Array.isArray(record.stitky) ? [...record.stitky] : [];
      renderChips();
    },
    openEdit(record) { fill(record); },
    focusAmount() { castkaEl.focus(); },
    close() { loadToken++; revokeUrl(); hideSuggest(); editing = null; },
    get editingId() { return editing ? editing.id : null; }
  };
}
