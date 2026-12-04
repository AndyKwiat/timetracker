// Timetracker: single-user time log. Bun + bun:sqlite, served behind radify (Caddy + gate).
import { Database } from "bun:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SETTINGS, dayRows, invoicePdf, nextNumber, type InvoiceSettings } from "./invoice";

const PORT = Number(process.env.PORT ?? 8787);
const DATA_DIR = process.env.DATA_DIR ?? "./data";
const STATIC_DIR = process.env.STATIC_DIR ?? "./static";
const ALLOWED = (process.env.ALLOWED_EMAIL ?? "akwiat@gmail.com").toLowerCase();
const DEV_EMAIL = process.env.DEV_EMAIL; // local testing only: pretend this user is logged in

mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(join(DATA_DIR, "timetracker.db"), { create: true });
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS categories (name TEXT PRIMARY KEY, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    start INTEGER NOT NULL,           -- epoch ms
    end INTEGER NOT NULL,             -- epoch ms
    category TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS entries_start ON entries(start);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT OR IGNORE INTO categories(name, created) VALUES ('Gadget Contract', 0);
`);

const getSetting = (k: string) =>
  (db.query("SELECT value FROM settings WHERE key = ?").get(k) as { value: string } | null)?.value ?? null;
const setSetting = (k: string, v: string) =>
  db.query("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(k, v);

function state() {
  const categories = (db.query("SELECT name FROM categories ORDER BY created, name").all() as { name: string }[]).map(
    (r) => r.name,
  );
  const last = getSetting("last_category");
  return {
    categories,
    lastCategory: last && categories.includes(last) ? last : categories[0] ?? "",
    entries: db.query("SELECT id, start, end, category, notes FROM entries ORDER BY start DESC").all(),
  };
}

type EntryIn = { start?: unknown; end?: unknown; category?: unknown; notes?: unknown };
function validate(b: EntryIn): { start: number; end: number; category: string; notes: string } | string {
  const start = Number(b.start), end = Number(b.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "start and end are required";
  if (end <= start) return "end must be after start";
  if (end - start > 7 * 24 * 3600e3) return "entry longer than a week";
  const category = String(b.category ?? "").trim();
  if (!category || category.length > 100) return "category is required";
  const notes = String(b.notes ?? "").slice(0, 10000);
  return { start: Math.round(start), end: Math.round(end), category, notes };
}

function useCategory(name: string) {
  db.query("INSERT OR IGNORE INTO categories(name, created) VALUES (?, ?)").run(name, Date.now());
  setSetting("last_category", name);
}

// --- Identity: trust X-Auth-Email only on connections made by Caddy (see radify peer.rs) ---
function uidOf(user: string): number | null {
  try {
    for (const l of readFileSync("/etc/passwd", "utf8").split("\n")) {
      const f = l.split(":");
      if (f[0] === user) return Number(f[2]);
    }
  } catch {}
  return null;
}
const CADDY_UID = uidOf("caddy");

function peerUid(peerPort: number, localPort: number): number | null {
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let t: string;
    try { t = readFileSync(file, "utf8"); } catch { continue; }
    for (const line of t.split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length < 8) continue;
      const lp = parseInt(c[1].split(":").pop()!, 16), rp = parseInt(c[2].split(":").pop()!, 16);
      if (lp === peerPort && rp === localPort) return Number(c[7]);
    }
  }
  return null;
}

function authorized(req: Request, server: import("bun").Server): boolean {
  if (DEV_EMAIL) return DEV_EMAIL.toLowerCase() === ALLOWED;
  if (CADDY_UID === null) return false; // not on a radify box and no DEV_EMAIL: refuse
  const ip = server.requestIP(req);
  if (!ip || !/^(127\.|::1$|::ffff:127\.)/.test(ip.address)) return false;
  if (peerUid(ip.port, PORT) !== CADDY_UID) return false;
  return (req.headers.get("x-auth-email") ?? "").toLowerCase() === ALLOWED;
}

function invoiceSettings(): InvoiceSettings {
  try { return { ...DEFAULT_SETTINGS, ...JSON.parse(getSetting("invoice") ?? "{}") }; } catch { return { ...DEFAULT_SETTINGS }; }
}
function cleanSettings(b: any): InvoiceSettings {
  const cur = invoiceSettings();
  const str = (v: unknown, d: string, max = 5000) => (typeof v === "string" ? v.slice(0, max) : d);
  const rate = Number(b?.rate);
  return {
    from: str(b?.from, cur.from), billTo: str(b?.billTo, cur.billTo), footer: str(b?.footer, cur.footer),
    currency: str(b?.currency, cur.currency, 10), number: str(b?.number, cur.number, 40), category: str(b?.category, cur.category, 100),
    rate: Number.isFinite(rate) && rate >= 0 ? rate : cur.rate,
    includeNotes: typeof b?.includeNotes === "boolean" ? b.includeNotes : cur.includeNotes,
  };
}
const isDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

function csv() {
  const rows = db.query("SELECT start, end, category, notes FROM entries ORDER BY start").all() as any[];
  const esc = (s: string) => `"${String(s).replace(/"/g, '""')}"`;
  const lines = ["start,end,hours,category,notes"];
  for (const r of rows)
    lines.push([new Date(r.start).toISOString(), new Date(r.end).toISOString(), ((r.end - r.start) / 3600e3).toFixed(2), esc(r.category), esc(r.notes)].join(","));
  return new Response(lines.join("\n") + "\n", {
    headers: { "content-type": "text/csv", "content-disposition": `attachment; filename="timetracker-${new Date().toISOString().slice(0, 10)}.csv"` },
  });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req, server) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/healthz") return new Response("ok");
    if (!authorized(req, server)) return new Response("Forbidden", { status: 403 });

    try {
      if (p === "/api/state" && req.method === "GET") return json(state());
      if (p === "/api/export.csv" && req.method === "GET") return csv();

      if (p === "/api/entries" && req.method === "POST") {
        const v = validate(await req.json());
        if (typeof v === "string") return json({ error: v }, 400);
        const now = Date.now();
        db.query("INSERT INTO entries(start, end, category, notes, created, updated) VALUES (?, ?, ?, ?, ?, ?)").run(
          v.start, v.end, v.category, v.notes, now, now);
        useCategory(v.category);
        return json(state());
      }

      const m = p.match(/^\/api\/entries\/(\d+)$/);
      if (m) {
        const id = Number(m[1]);
        if (req.method === "PUT") {
          const v = validate(await req.json());
          if (typeof v === "string") return json({ error: v }, 400);
          const r = db.query("UPDATE entries SET start=?, end=?, category=?, notes=?, updated=? WHERE id=?").run(
            v.start, v.end, v.category, v.notes, Date.now(), id);
          if (!r.changes) return json({ error: "not found" }, 404);
          useCategory(v.category);
          return json(state());
        }
        if (req.method === "DELETE") {
          db.query("DELETE FROM entries WHERE id=?").run(id);
          return json(state());
        }
      }

      if (p === "/api/invoice-settings") {
        if (req.method === "GET") return json(invoiceSettings());
        if (req.method === "PUT") { const v = cleanSettings(await req.json()); setSetting("invoice", JSON.stringify(v)); return json(v); }
      }

      if (p === "/api/invoice.pdf" && req.method === "POST") {
        const b = (await req.json()) as any;
        if (!isDate(b.start) || !isDate(b.end) || !isDate(b.issued) || b.start > b.end) return json({ error: "bad dates" }, 400);
        let tz = typeof b.tz === "string" ? b.tz : "UTC";
        try { new Intl.DateTimeFormat("en", { timeZone: tz }); } catch { tz = "UTC"; }
        const settings = cleanSettings(b.settings ?? {});
        const number = settings.number.trim() || "1";
        const entries = db.query("SELECT start, end, category, notes FROM entries").all() as any[];
        const rows = dayRows(entries, b.start, b.end, tz, settings.category, settings.includeNotes);
        const pdf = await invoicePdf({ settings, number, issued: b.issued, start: b.start, end: b.end, rows });
        // Remember everything for next time, with the invoice number bumped.
        setSetting("invoice", JSON.stringify({ ...settings, number: nextNumber(number) }));
        const fname = `Invoice-${number.replace(/[^\w.-]+/g, "_")}.pdf`;
        return new Response(pdf, { headers: { "content-type": "application/pdf", "content-disposition": `attachment; filename="${fname}"` } });
      }

      if (p === "/api/categories" && req.method === "POST") {
        const name = String(((await req.json()) as any).name ?? "").trim();
        if (!name || name.length > 100) return json({ error: "name required" }, 400);
        useCategory(name);
        return json(state());
      }

      if (req.method === "GET" && !p.startsWith("/api/")) {
        const rel = p === "/" ? "index.html" : p.slice(1);
        if (rel.includes("..")) return new Response("Not found", { status: 404 });
        const f = Bun.file(join(STATIC_DIR, rel));
        if (await f.exists()) return new Response(f, { headers: { "cache-control": "no-cache" } });
      }
      return new Response("Not found", { status: 404 });
    } catch (e) {
      console.error(e);
      return json({ error: "server error" }, 500);
    }
  },
});
console.log(`timetracker listening on ${server.hostname}:${server.port}`);
