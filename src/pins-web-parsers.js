// PURE parsers for the three icicidirect.com data pages used by the PINS web
// reader (portfolio, demat allocation, limits). Input: an HTML string. Output:
// plain objects. No browser, no I/O, no secrets. NEVER writes to stdout.

import { parse } from "node-html-parser";

export class PinsParseError extends Error {
  constructor(message) { super(message); this.name = "PinsParseError"; this.code = "PARSE_FAILED"; }
}

// ── Text / number helpers ────────────────────────────────────────────

export const clean = (s) => String(s ?? "").replace(/[ ​]/g, " ").replace(/\s+/g, " ").trim();

/** Indian-format numbers: "2,994.04", "-277.90", "- 4.38", "(12.5)", "₹ 1,00,000.50", "4.38 %". Unparseable/blank/"-" => null. */
export function parseIndianNumber(text) {
  let s = clean(text).replace(/[₹,%]/g, "").replace(/^(rs\.?|inr)\s*/i, "");
  if (!s || /^[-–—−]+$/.test(s) || /^(n\/?a|na|--)$/i.test(s)) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/\s+/g, "").replace(/^[−–—]/, "-").replace(/^\+/, "");
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return neg ? -n : n;
}

export const snakeCase = (label) => clean(label).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const norm = (s) => clean(s).toLowerCase().replace(/[^a-z0-9]/g, "");

// ── DOM helpers (node-html-parser) ───────────────────────────────────

const isTag = (n, ...names) => n && n.tagName && names.includes(n.tagName.toLowerCase());
const cellsOf = (tr) => (tr.childNodes || []).filter((n) => isTag(n, "td", "th"));
const rowText = (tr) => clean(tr.text);
const closestTable = (el) => { let p = el.parentNode; while (p && !isTag(p, "table")) p = p.parentNode; return p || null; };
const num = (el, name) => { const v = Number(el.getAttribute?.(name)); return Number.isFinite(v) && v > 0 ? Math.floor(v) : 1; };

/** Rows that belong to `table` itself (not to a nested table). */
const ownRows = (table) => table.querySelectorAll("tr").filter((tr) => closestTable(tr) === table);

/** Hidden "expand" rows (and anything inside them) must be skipped. */
function isExpandRow(tr) {
  for (let n = tr; n && n.tagName; n = n.parentNode) {
    const id = (n.getAttribute?.("id") || "").toLowerCase();
    const cls = (n.getAttribute?.("class") || "").toLowerCase();
    if (id.startsWith("trexpand") || /\bexpand_content\b/.test(cls)) return true;
  }
  return false;
}

/** Flatten (possibly multi-row, colspan/rowspan) header rows into one label per column. */
export function headerLabels(headerRows) {
  const parts = [];
  const taken = new Set();
  headerRows.forEach((tr, r) => {
    let col = 0;
    for (const cell of cellsOf(tr)) {
      while (taken.has(`${r},${col}`)) col++;
      const cs = num(cell, "colspan"), rs = num(cell, "rowspan");
      const text = clean(cell.text);
      for (let dr = 0; dr < rs; dr++) for (let dc = 0; dc < cs; dc++) taken.add(`${r + dr},${col + dc}`);
      for (let dc = 0; dc < cs; dc++) { (parts[col + dc] ||= []); if (text) parts[col + dc].push(text); }
      col += cs;
    }
  });
  return Array.from({ length: parts.length }, (_, i) => (parts[i] || []).join(" "));
}

// ── Portfolio ────────────────────────────────────────────────────────

export const PORTFOLIO_POSITIONAL = [
  "symbol", "total_qty", "qty_held_gt_1yr", "avg_cost_price", "cmp", "change_pct", "value_at_cost",
  "value_at_cmp", "realized_pl", "days_pl", "unrealized_pl", "pl_pct", "actions",
];
const PORTFOLIO_REQUIRED = PORTFOLIO_POSITIONAL.filter((k) => k !== "actions");

export function portfolioKeyFor(label) {
  const l = clean(label).toLowerCase();
  if (/stock\s*symbol|^symbol$/.test(l)) return "symbol";
  if (/total\s*qty/.test(l)) return "total_qty";
  if (/qty.*held|held.*(1\s*y|year)/.test(l)) return "qty_held_gt_1yr";
  if (/avg.*cost/.test(l)) return "avg_cost_price";
  if (/%\s*change|change\s*%/.test(l)) return "change_pct";
  if (/^cmp$|\bcmp\b/.test(l) && !/value/.test(l)) return "cmp";
  if (/value\s*at\s*cost/.test(l)) return "value_at_cost";
  if (/value\s*at\s*cmp/.test(l)) return "value_at_cmp";
  if (/unrealized|unrealised/.test(l)) return /days?|today/.test(l) ? "days_pl" : "unrealized_pl";
  if (/realized|realised/.test(l)) return "realized_pl";
  if (/profit.*loss|p\s*&\s*l\s*\(?\s*%/.test(l)) return "pl_pct";
  if (/action/.test(l)) return "actions";
  return null;
}

/** Map labels -> keys; returns the key array only when every required key is found exactly once. */
function mapPortfolioColumns(labels) {
  const keys = labels.map(portfolioKeyFor);
  const seen = new Set(keys.filter(Boolean));
  return PORTFOLIO_REQUIRED.every((k) => seen.has(k)) && keys.filter(Boolean).length === seen.size ? keys : null;
}

function portfolioRecord(keys, cells) {
  const o = {};
  keys.forEach((k, i) => {
    if (!k || k === "actions" || i >= cells.length) return;
    const t = clean(cells[i].text);
    o[k] = k === "symbol" ? (clean(cells[i].querySelector?.("a")?.text) || t).split(" ")[0] : parseIndianNumber(t);
  });
  return o;
}

export function parsePortfolio(html) {
  const root = parse(String(html ?? ""));
  const tables = root.querySelectorAll("table").filter((t) => (t.getAttribute("id") || "").toLowerCase() === "gridsource");
  if (!tables.length) throw new PinsParseError("portfolio table #gridSource not found (page layout changed or content not loaded)");

  // Header: any gridSource table (there are two; one may be header-only).
  let labels = null;
  for (const t of tables) {
    const rows = ownRows(t);
    const head = rows.find((tr) => /stock\s*symbol/i.test(rowText(tr)) && cellsOf(tr).length >= 5);
    if (!head) continue;
    const theadRows = (head.parentNode && isTag(head.parentNode, "thead")) ? ownRows(t).filter((tr) => tr.parentNode === head.parentNode) : [head];
    const hr = [...theadRows];
    if (hr.length === 1) {
      const next = rows[rows.indexOf(head) + 1];
      if (next && !/^tr/i.test(next.getAttribute("id") || "") && /days?\s*p\s*&?\s*l/i.test(rowText(next)) && cellsOf(next).length < cellsOf(head).length) hr.push(next);
    }
    labels = headerLabels(hr);
    break;
  }
  const headerKeys = labels ? mapPortfolioColumns(labels) : null;

  const rows = [];
  const sectors = [];
  let totals = null;
  let sector = null;
  let usedHeader = false;
  for (const t of tables) {
    for (const tr of ownRows(t)) {
      if (isExpandRow(tr)) continue;
      const cells = cellsOf(tr);
      const id = tr.getAttribute("id") || "";
      const text = rowText(tr);
      if (!cells.length || !text) continue;
      if (cells.length <= 2 && cells.some((c) => num(c, "colspan") > 1)) { // sector header row
        sector = text; if (!sectors.includes(sector)) sectors.push(sector); continue;
      }
      const useHeader = headerKeys && headerKeys.length === cells.length;
      const keys = useHeader ? headerKeys : PORTFOLIO_POSITIONAL;
      if (useHeader && /^tr/i.test(id)) usedHeader = true;
      if (/^tr/i.test(id) && cells.length >= 8) {
        const rec = portfolioRecord(keys, cells);
        if (!rec.symbol) continue;
        rows.push({ sector, ...rec });
      } else if (!id && cells.length >= 8 && /^total\b/i.test(clean(cells[0].text))) {
        const { symbol, ...rest } = portfolioRecord(keys, cells);
        totals = rest;
      }
    }
  }
  if (!rows.length && !/no\s+(records?|data|holdings?|stocks?|securities)\b/i.test(clean(root.text))) {
    throw new PinsParseError("portfolio table has no data rows and no 'no records' message (content probably not loaded)");
  }
  return { count: rows.length, sectors, rows, totals, column_mapping: usedHeader ? "header" : "positional" };
}

// ── Demat holdings ───────────────────────────────────────────────────

export function dematKeyFor(label) {
  const l = clean(label).toLowerCase();
  if (/stock\s*name/.test(l)) return "stock_name";
  if (/^ltp\b|\bltp\b/.test(l)) return "ltp";
  if (/change/.test(l)) return "change_pct";
  if (/market\s*value/.test(l)) return "market_value";
  if (/allocated\s*qty|allocated\s*quantity/.test(l)) return "allocated_qty";
  if (/block(ed)?\s*for\s*trade/.test(l)) return "blocked_for_trade";
  if (/pledge\s*for\s*sam/.test(l)) return "pledge_for_sam";
  if (/pledge\s*request/.test(l)) return "pledge_requested_qty";
  if (/pledge\s*withdraw/.test(l)) return "pledge_withdrawal_qty";
  if (/mandate\s*free/.test(l)) return "mandate_free_qty";
  if (/block.*(f\s*&?\s*o|fno|deliver)/.test(l)) return "block_for_fo_delivery";
  if (/freeze/.test(l)) return "freeze_qty";
  if (/^action/.test(l)) return "action";
  if (/e-?\s*vote/.test(l)) return "evote";
  if (/mandate\s*(qty|quantity)/.test(l)) return "mandate_qty";
  return snakeCase(l) || null;
}
const DEMAT_TEXT_KEYS = new Set(["stock_name"]);
const DEMAT_DROP_KEYS = new Set(["action", "evote"]);

export function parseDematId(text) {
  const t = clean(text);
  let m = t.match(/NSDL\s+Demat\s+A\/?c\.?\s*No\.?\s*:?\s*(IN\d+)\s*-?\s*(\d+)/i);
  if (!m) m = t.match(/\b(IN\d{6})\s*-\s*(\d{6,})\b/);
  return m ? `${m[1]}-${m[2]}` : null;
}

export function parseDematHoldings(html) {
  const root = parse(String(html ?? ""));
  let table = null, headIdx = -1, head = null;
  // The page clones the header into a separate "fixed header" table with no data
  // rows; pick the matching table with the most data rows after its header.
  let best = -1;
  for (const t of root.querySelectorAll("table")) {
    const rows = ownRows(t);
    const i = rows.findIndex((tr) => /stock\s*name/i.test(rowText(tr)) && /allocated\s*qty/i.test(rowText(tr)) && cellsOf(tr).length >= 4);
    if (i < 0) continue;
    const dataRows = rows.slice(i + 1).filter((tr) => !isExpandRow(tr) && cellsOf(tr).length >= 4).length;
    if (dataRows > best) { best = dataRows; table = t; headIdx = i; head = rows[i]; }
  }
  if (!table) throw new PinsParseError("demat holdings table (Stock Name / Allocated Qty) not found");
  const rows = ownRows(table);
  const labels = cellsOf(head).map((c) => clean(c.text));
  const keys = labels.map(dematKeyFor);
  const holdings = [];
  let totals = null;
  const rec = (cells) => {
    const o = {};
    keys.forEach((k, i) => {
      if (!k || DEMAT_DROP_KEYS.has(k) || i >= cells.length) return;
      o[k] = DEMAT_TEXT_KEYS.has(k) ? clean(cells[i].text) : parseIndianNumber(cells[i].text);
    });
    return o;
  };
  for (const tr of rows.slice(headIdx + 1)) {
    if (isExpandRow(tr)) continue;
    const cells = cellsOf(tr);
    if (cells.length < 4) continue;
    const first = clean(cells[0].text);
    if (!first) continue;
    if (/^total\b/i.test(first)) { const { stock_name, ...rest } = rec(cells); totals = rest; continue; }
    if (/stock\s*name/i.test(first)) continue; // repeated header
    holdings.push(rec(cells));
  }
  return {
    demat_id: parseDematId(root.text), count: holdings.length, holdings, totals,
    columns: keys.filter((k) => k && !DEMAT_DROP_KEYS.has(k)),
  };
}

// ── Limits / funds ───────────────────────────────────────────────────

export const LIMIT_LABELS = [
  "Cash Allocation", "Securities Allocation", "Block for Trade", "I-Sec Margin Amount", "Upstreamed Amount",
  "Current Cash Limit", "Current Securities Limit", "Total Current Limit", "Withheld Margin(Cash)",
  "Withheld Margin(Securities)", "Limit for Add Margin",
];

function limitValueFor(el, label) {
  let cur = el;
  for (let depth = 0; depth < 4 && cur; depth++) {
    let sib = cur.nextElementSibling;
    for (let hops = 0; sib && hops < 3; hops++, sib = sib.nextElementSibling) {
      const t = clean(sib.text);
      if (!t || /^[:\-–]$/.test(t)) continue;
      const n = parseIndianNumber(t);
      if (n !== null) return n;
    }
    const p = cur.parentNode;
    if (!p || !p.tagName) break;
    if (norm(p.text) === norm(label) || (p.children || []).length === 1) { cur = p; continue; }
    // "Label : 1,234.50" inside one element
    const own = clean(p.text);
    const i = own.toLowerCase().indexOf(label.toLowerCase());
    if (i === 0) { const n = parseIndianNumber(own.slice(label.length).replace(/^\s*:?/, "")); if (n !== null) return n; }
    break;
  }
  return null;
}

export function parseLimits(html) {
  const root = parse(String(html ?? ""));
  const els = root.querySelectorAll("*").filter((e) => !isTag(e, "script", "style", "html", "body", "head"));
  const values = {};
  const missing = [];
  for (const label of LIMIT_LABELS) {
    const want = norm(label);
    const hits = els.filter((e) => {
      const t = norm(e.text.replace(/[:*]\s*$/, ""));
      return t === want && !(e.children || []).some((c) => norm(c.text.replace(/[:*]\s*$/, "")) === want);
    });
    let v = null;
    for (const h of hits) { v = limitValueFor(h, label); if (v !== null) break; }
    if (v === null) { // "Label : 1,234.50" in a single element
      const lower = label.toLowerCase();
      for (const e of els) {
        const own = clean(e.text);
        if (own.length > label.length + 40 || !own.toLowerCase().startsWith(lower)) continue;
        const n = parseIndianNumber(own.slice(label.length).replace(/^\s*[:\-]?/, ""));
        if (n !== null) { v = n; break; }
      }
    }
    if (v === null) missing.push(label); else values[snakeCase(label)] = v;
  }
  if (!Object.keys(values).length) throw new PinsParseError("no limit labels (Cash Allocation, Current Cash Limit, ...) found on the limits page");
  return { values, missing: missing.map(snakeCase) };
}
