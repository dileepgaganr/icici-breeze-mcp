import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { parse } from "node-html-parser";
import { fileURLToPath } from "url";
import {
  parseIndianNumber, snakeCase, parsePortfolio, parseDematHoldings, parseLimits, parseDematId, headerLabels, PinsParseError,
} from "../src/pins-web-parsers.js";

const fx = (n) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", n), "utf8");

test("parseIndianNumber: Indian grouping, spaced sign, parentheses, blanks", () => {
  assert.equal(parseIndianNumber("2,994.04"), 2994.04);
  assert.equal(parseIndianNumber("-277.90"), -277.9);
  assert.equal(parseIndianNumber("- 4.38"), -4.38);
  assert.equal(parseIndianNumber("+ 0.52"), 0.52);
  assert.equal(parseIndianNumber("15,00,500.00"), 1500500);
  assert.equal(parseIndianNumber("₹ 1,234.50"), 1234.5);
  assert.equal(parseIndianNumber("4.38 %"), 4.38);
  assert.equal(parseIndianNumber("(12.50)"), -12.5);
  assert.equal(parseIndianNumber("−3"), -3);
  assert.equal(parseIndianNumber("-"), null);
  assert.equal(parseIndianNumber(""), null);
  assert.equal(parseIndianNumber("abc"), null);
  assert.equal(snakeCase("Withheld Margin(Cash)"), "withheld_margin_cash");
  assert.equal(snakeCase("I-Sec Margin Amount"), "i_sec_margin_amount");
});

test("portfolio: sector rows, hidden expand rows, negative numbers, 2 tables with the same id", () => {
  const r = parsePortfolio(fx("pins-portfolio.html"));
  assert.equal(r.count, 3);
  assert.deepEqual(r.sectors, ["Automobile", "Banking & Finance"]);
  assert.deepEqual(r.rows.map((x) => x.symbol), ["TATCOV", "HDFBAN", "ICIBAN"]); // HIDDEN / expand rows skipped
  assert.equal(r.column_mapping, "header");
  const t = r.rows[0];
  assert.equal(t.sector, "Automobile");
  assert.deepEqual(
    { total_qty: t.total_qty, avg: t.avg_cost_price, cmp: t.cmp, chg: t.change_pct, v1: t.value_at_cost, v2: t.value_at_cmp, rpl: t.realized_pl, dpl: t.days_pl, upl: t.unrealized_pl, pct: t.pl_pct },
    { total_qty: 10, avg: 2994.04, cmp: 2862.9, chg: -4.38, v1: 29940.4, v2: 28629, rpl: 0, dpl: -277.9, upl: -1311.4, pct: -4.38 },
  );
  assert.equal(r.rows[1].sector, "Banking & Finance");
  assert.equal(r.rows[1].value_at_cost, 1500500);
  assert.equal(r.rows[1].qty_held_gt_1yr, 400);
  assert.equal(r.rows[2].cmp, null); // "-" => null
  assert.ok(!JSON.stringify(r).includes("HIDDEN"));
});

test("portfolio: falls back to positional columns when the header cannot be mapped", () => {
  const html = fx("pins-portfolio.html").replace(/<thead>[\s\S]*?<\/thead>\s*<tbody>/, "<thead><tr><th>Stock Symbol</th><th>Whatever</th></tr></thead><tbody>");
  const r = parsePortfolio(html);
  assert.equal(r.count, 3);
  assert.equal(r.rows[0].days_pl, -277.9);
  assert.equal(r.rows[0].unrealized_pl, -1311.4);
  assert.equal(r.column_mapping, "positional");
});

test("portfolio: missing table / unloaded content throws, explicit 'no records' is an empty list", () => {
  assert.throws(() => parsePortfolio("<html><body>loading</body></html>"), PinsParseError);
  const loading = '<div id="p_details"><table id="gridSource"><thead><tr><th>Stock Symbol</th><th>Total Qty</th></tr></thead><tbody></tbody></table></div>';
  assert.throws(() => parsePortfolio(loading), /no data rows/);
  const empty = loading.replace("</div>", "<p>No records found</p></div>");
  assert.equal(parsePortfolio(empty).count, 0);
});

test("headerLabels: colspan/rowspan two-row header is flattened per column", () => {
  const root = parse(fx("pins-portfolio.html"));
  const rows = root.querySelectorAll("thead")[1].querySelectorAll("tr");
  const labels = headerLabels(rows);
  assert.equal(labels.length, 13);
  assert.equal(labels[0], "Stock Symbol");
  assert.equal(labels[8], "Realized P&L");
  assert.equal(labels[9], "Unrealized P&L Days P&L");
  assert.equal(labels[10], "Unrealized P&L Overall");
  assert.equal(labels[11], "Profit/Loss (%)");
});

test("demat: header mapping, TOTAL row separated, demat id, dropped action/eVote columns", () => {
  const r = parseDematHoldings(fx("pins-demat.html"));
  assert.equal(r.demat_id, "IN300000-10000013");
  assert.equal(r.count, 2);
  assert.deepEqual(r.holdings.map((h) => h.stock_name), ["TATA CONSUMER PRODUCTS LTD", "HDFC BANK LTD"]);
  const h = r.holdings[1];
  assert.equal(h.ltp, 1623.1);
  assert.equal(h.market_value, 1623100);
  assert.equal(h.allocated_qty, 1000);
  assert.equal(h.blocked_for_trade, 5);
  assert.equal(h.mandate_free_qty, 995);
  assert.equal(h.mandate_qty, 0);
  assert.equal(h.block_for_fo_delivery, 0);
  assert.equal(r.holdings[0].change_pct, -1.25);
  assert.ok(!("action" in h) && !("evote" in h));
  assert.equal(r.totals.market_value, 1634602);
  assert.equal(r.totals.allocated_qty, 1010);
  assert.ok(!r.holdings.some((x) => /total/i.test(x.stock_name)));
  assert.equal(parseDematId("NSDL Demat A/c No. IN300000 - 10000013"), "IN300000-10000013");
  assert.throws(() => parseDematHoldings("<table><tr><td>x</td></tr></table>"), PinsParseError);
});

test("limits: label/value pairs in divs, table cells (with ':' cell) and inline 'Label: value'", () => {
  const r = parseLimits(fx("pins-limits.html"));
  assert.deepEqual(r.missing, []);
  assert.equal(r.values.cash_allocation, 100000);
  assert.equal(r.values.securities_allocation, 25000.5);
  assert.equal(r.values.block_for_trade, -2500);
  assert.equal(r.values.i_sec_margin_amount, 0);
  assert.equal(r.values.total_current_limit, 122500.5);
  assert.equal(r.values.withheld_margin_cash, 0);
  assert.equal(r.values.withheld_margin_securities, 0);
  assert.equal(r.values.limit_for_add_margin, 5000);
  assert.equal(Object.keys(r.values).length, 11);
  assert.throws(() => parseLimits("<div>nothing here</div>"), PinsParseError);
});

test("demat: ignores a cloned fixed-header table that precedes the real one", async () => {
  const { parseDematHoldings } = await import("../src/pins-web-parsers.js");
  const fs = await import("fs");
  const real = fs.readFileSync(new URL("./fixtures/pins-demat.html", import.meta.url), "utf8");
  const clone = `<table id="gridSource" class="fixheader"><thead><tr><th>Stock Name</th><th>LTP</th><th>% Change</th><th>Market Value</th><th>Allocated Qty</th></tr></thead></table>`;
  const base = parseDematHoldings(real);
  const r = parseDematHoldings(clone + real);
  assert.ok(base.count > 0);
  assert.equal(r.count, base.count);
});
