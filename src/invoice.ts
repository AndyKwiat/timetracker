// Invoice PDF generation (pdf-lib, standard Helvetica fonts, US Letter).
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

export type InvoiceSettings = {
  from: string;          // multiline; first line rendered bold at 2x
  billTo: string;        // multiline; first line bold
  rate: number;
  currency: string;
  number: string;        // invoice number for the next invoice
  footer: string;        // multiline; "Label: text" lines get a bold label
  includeNotes: boolean;
  category: string;      // "" = all categories
};

export const DEFAULT_SETTINGS: InvoiceSettings = {
  from: "",
  billTo: "Gadget Software Inc.\n43 Eccles St Unit B\nOttawa, ON K1R 6S3",
  rate: 200,
  currency: "CAD",
  number: `${new Date().getFullYear()}-001`,
  footer: "Payment method: EFT/direct deposit using banking details previously provided.",
  includeNotes: true,
  category: "",
};

export type DayRow = { date: string; description: string; hours: number }; // date = YYYY-MM-DD

/** Next invoice number: bump the trailing digits, keeping their width ("2026-009" → "2026-010"). */
export function nextNumber(n: string): string {
  const m = n.match(/^(.*?)(\d+)(\D*)$/);
  if (!m) return n;
  const bumped = String(Number(m[2]) + 1).padStart(m[2].length, "0");
  return m[1] + bumped + m[3];
}

/** Group entries into per-day rows in the given IANA time zone, for days within [startDate, endDate]. */
export function dayRows(
  entries: { start: number; end: number; category: string; notes: string }[],
  startDate: string, endDate: string, tz: string, category: string, includeNotes: boolean,
): DayRow[] {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const days = new Map<string, { hours: number; notes: string[]; cats: Set<string> }>();
  for (const e of [...entries].sort((a, b) => a.start - b.start)) {
    if (category && e.category !== category) continue;
    const d = fmt.format(new Date(e.start)); // YYYY-MM-DD
    if (d < startDate || d > endDate) continue;
    if (!days.has(d)) days.set(d, { hours: 0, notes: [], cats: new Set() });
    const day = days.get(d)!;
    day.hours += (e.end - e.start) / 3600e3;
    day.cats.add(e.category);
    const n = e.notes.trim().replace(/\s+/g, " ");
    if (n && !day.notes.includes(n)) day.notes.push(n);
  }
  return [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, d]) => ({
    date,
    hours: Math.round(d.hours * 100) / 100,
    description: (includeNotes && d.notes.length ? d.notes.join("; ") : [...d.cats].join(", ")),
  }));
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const parse = (s: string) => { const [y, m, d] = s.split("-").map(Number); return { y, m: m - 1, d }; };
export function fmtLongDate(s: string) { const { y, m, d } = parse(s); return `${MONTHS[m]} ${d}, ${y}`; }
export function fmtPeriod(a: string, b: string) {
  const s = parse(a), e = parse(b);
  if (a === b) return fmtLongDate(a);
  if (s.y === e.y && s.m === e.m) return `${MONTHS[s.m]} ${s.d}–${e.d}, ${s.y}`;
  if (s.y === e.y) return `${MONTHS[s.m]} ${s.d} – ${MONTHS[e.m]} ${e.d}, ${s.y}`;
  return `${fmtLongDate(a)} – ${fmtLongDate(b)}`;
}
function fmtRowDate(s: string) {
  const { y, m, d } = parse(s);
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(Date.UTC(y, m, d)).getUTCDay()];
  return `${wd}, ${MONTHS[m].slice(0, 3)} ${d}`;
}
export const money = (n: number) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const fmtHours = (h: number) => String(Math.round(h * 100) / 100);

// Helvetica (WinAnsi) can't draw every character; swap the common ones and drop the rest.
const WINANSI_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
function clean(s: string) {
  return [...s.replace(/\t/g, "  ")].map((c) => {
    const code = c.codePointAt(0)!;
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WINANSI_EXTRA.includes(c)) return c;
    if (c === "→") return "->";
    if (c === "−") return "-";
    return "?";
  }).join("");
}

export async function invoicePdf(o: {
  settings: InvoiceSettings; number: string; issued: string; start: string; end: string; rows: DayRow[];
}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Invoice ${o.number}`);
  const reg = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 612, Hh = 792, M = 54, R = W - M;
  const ink = rgb(0.1, 0.1, 0.12), muted = rgb(0.42, 0.42, 0.47), rule = rgb(0.82, 0.82, 0.86);
  const accent = rgb(0x55 / 255, 0x25 / 255, 0x83 / 255);

  let page: PDFPage = doc.addPage([W, Hh]);
  let y = Hh - M;

  const text = (s: string, x: number, yy: number, size: number, font: PDFFont = reg, color = ink) =>
    page.drawText(clean(s), { x, y: yy, size, font, color });
  const textR = (s: string, xr: number, yy: number, size: number, font: PDFFont = reg, color = ink) =>
    text(s, xr - font.widthOfTextAtSize(clean(s), size), yy, size, font, color);
  const hr = (yy: number, color = rule, th = 0.75) => page.drawLine({ start: { x: M, y: yy }, end: { x: R, y: yy }, thickness: th, color });
  function wrap(s: string, font: PDFFont, size: number, width: number): string[] {
    const out: string[] = [];
    for (const para of clean(s).split("\n")) {
      let line = "";
      for (const word of para.split(" ")) {
        const t = line ? line + " " + word : word;
        if (font.widthOfTextAtSize(t, size) <= width || !line) line = t;
        else { out.push(line); line = word; }
      }
      out.push(line);
    }
    return out;
  }
  const lines = (s: string) => s.replace(/\r/g, "").split("\n").map((l) => l.trimEnd());

  // --- Header: INVOICE + sender (left), number + issued (right)
  text("INVOICE", M, y - 24, 26, bold, accent);
  textR(`Invoice #${o.number}`, R, y - 16, 13, bold);
  textR(`Issued: ${fmtLongDate(o.issued)}`, R, y - 34, 10.5, reg, muted);
  y -= 50;
  const BASE = 10.5;
  const from = lines(o.settings.from).filter((l, i, a) => l || (i > 0 && i < a.length - 1));
  from.forEach((l, i) => {
    if (i === 0) { y -= BASE * 2 + 4; text(l, M, y, BASE * 2, bold); y -= 4; }
    else { y -= BASE + 5; text(l, M, y, BASE); }
  });
  y -= 22; hr(y); y -= 28;

  // --- Bill to
  text("BILL TO", M, y, 9, reg, muted); y -= 6;
  lines(o.settings.billTo).filter((l) => l).forEach((l, i) => {
    if (i === 0) { y -= 17; text(l, M, y, 13, bold); y -= 2; }
    else { y -= 16; text(l, M, y, 11); }
  });
  y -= 26;
  text("BILLING PERIOD", M, y, 9, reg, muted); y -= 18;
  text(fmtPeriod(o.start, o.end), M, y, 11.5); y -= 34;

  // --- Table: Date | Description | Hours | Rate | Amount
  const cDate = M, cDesc = M + 82, rHours = R - 170, rRate = R - 90, rAmt = R;
  const descW = rHours - 40 - cDesc;
  const header = () => {
    text("Date", cDate, y, 10, bold); text("Description", cDesc, y, 10, bold);
    textR("Hours", rHours, y, 10, bold); textR("Rate", rRate, y, 10, bold); textR("Amount", rAmt, y, 10, bold);
    y -= 9; hr(y); y -= 17;
  };
  header();
  let totalH = 0, totalAmt = 0;
  for (const r of o.rows) {
    const amt = Math.round(r.hours * o.settings.rate * 100) / 100;
    totalH += r.hours; totalAmt += amt;
    const desc = wrap(r.description, reg, 9.5, descW);
    const need = desc.length * 13 + 8;
    if (y - need < M + 40) { page = doc.addPage([W, Hh]); y = Hh - M; header(); }
    text(fmtRowDate(r.date), cDate, y, 10);
    desc.forEach((l, i) => text(l, cDesc, y - i * 13, 9.5, reg, i === 0 ? ink : ink));
    textR(fmtHours(r.hours), rHours, y, 10);
    textR(money(o.settings.rate), rRate, y, 10, reg, muted);
    textR(money(amt), rAmt, y, 10);
    y -= desc.length * 13 + 9;
  }
  if (!o.rows.length) { text("No time logged in this period.", cDesc, y, 10, reg, muted); y -= 22; }

  // --- Totals
  if (y < M + 120) { page = doc.addPage([W, Hh]); y = Hh - M; }
  hr(y + 6); y -= 14;
  text("Total hours", M, y, 10.5, reg, muted); textR(fmtHours(totalH), rHours, y, 10.5, bold);
  y -= 30;
  text(`Total (${o.settings.currency || "CAD"})`, M, y, 15, bold);
  textR(money(Math.round(totalAmt * 100) / 100), R, y, 20, bold, accent);
  y -= 24; hr(y); y -= 26;

  // --- Footer ("Label: text" → bold label)
  for (const l of lines(o.settings.footer)) {
    if (!l) { y -= 8; continue; }
    const m = l.match(/^([^:]{1,40}:)(.*)$/);
    if (m) {
      const label = clean(m[1]);
      text(label, M, y, 10.5, bold);
      const rest = wrap(m[2].trim(), reg, 10.5, R - M - bold.widthOfTextAtSize(label + " ", 10.5));
      rest.forEach((r, i) => text(r, M + bold.widthOfTextAtSize(label + " ", 10.5), y - i * 15, 10.5));
      y -= Math.max(1, rest.length) * 15;
    } else {
      const w = wrap(l, reg, 10.5, R - M);
      w.forEach((r, i) => text(r, M, y - i * 15, 10.5));
      y -= w.length * 15;
    }
    if (y < M) { page = doc.addPage([W, Hh]); y = Hh - M; }
  }
  return doc.save();
}
