// Rezeptkartei · Server (Cloudflare Worker)
//
// Aufgaben:
//   POST /import          Link, Text und/oder Screenshot → fertig strukturiertes Rezept (Claude)
//   GET  /rezepte         gesamte Kartei laden
//   POST /abgleich        Kartei eines Geräts mit dem Server zusammenführen
//   GET  /status          Verbindung prüfen
//
// Alle Aufrufe brauchen den Kopf  Authorization: Bearer <KARTEI_PASSWORT>.
// Geheimnisse (als Worker-Secret, nie im Code):  ANTHROPIC_API_KEY, KARTEI_PASSWORT
// Variablen (wrangler.toml):  MODELL, ERLAUBTE_HERKUNFT
// Speicher: KV-Namespace mit der Bindung KARTEI

import Anthropic from "@anthropic-ai/sdk";

const SCHLUESSEL = "kartei";
const MAX_SEITE = 1_500_000; // Bytes, die von einer Seite höchstens gelesen werden
const MAX_TEXT = 14_000;     // Zeichen Seitentext, die an Claude gehen

// ---------------------------------------------------------------- Hilfen
function cors(env, req) {
  const herkunft = req.headers.get("Origin") || "";
  const erlaubt = (env.ERLAUBTE_HERKUNFT || "").split(",").map(s => s.trim()).filter(Boolean);
  const ok = !erlaubt.length || erlaubt.includes(herkunft) || herkunft.startsWith("http://localhost");
  return {
    "Access-Control-Allow-Origin": ok ? herkunft || "*" : erlaubt[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
const antwort = (daten, status, kopf) =>
  new Response(JSON.stringify(daten), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...kopf } });

async function gleich(a, b) {
  // Vergleich in konstanter Zeit über SHA-256
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let d = 0; for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}

// ---------------------------------------------------------------- Kartei speichern und abgleichen
async function ladeKartei(env) {
  return (await env.KARTEI.get(SCHLUESSEL, "json")) || { rezepte: [], geloescht: {}, kategorien: null, stand: "" };
}
function zusammenfuehren(server, geraet) {
  const geloescht = { ...(server.geloescht || {}) };
  for (const [id, zeit] of Object.entries(geraet.geloescht || {})) if (!geloescht[id] || zeit > geloescht[id]) geloescht[id] = zeit;
  const m = new Map();
  for (const r of [...(server.rezepte || []), ...(geraet.rezepte || [])]) {
    if (!r || !r.id) continue;
    const alt = m.get(r.id);
    if (!alt || (r.geaendert || "") > (alt.geaendert || "")) m.set(r.id, r);
  }
  // Gelöscht bleibt gelöscht, außer das Rezept wurde danach neu bearbeitet
  for (const [id, zeit] of Object.entries(geloescht)) {
    const r = m.get(id);
    if (r && (r.geaendert || "") <= zeit) m.delete(id);
  }
  let kategorien = server.kategorien;
  if (geraet.kategorien && (geraet.kategorienStand || "") > (server.kategorienStand || "")) kategorien = geraet.kategorien;
  return {
    rezepte: [...m.values()], geloescht, kategorien,
    kategorienStand: kategorien === geraet.kategorien ? geraet.kategorienStand : server.kategorienStand,
    stand: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- Seite abrufen und Rezeptdaten herauslösen
function quellArt(url) {
  if (/instagram\.com/i.test(url)) return "Instagram";
  if (/cookidoo\./i.test(url)) return "Cookidoo";
  if (/tiktok\.com/i.test(url)) return "TikTok";
  if (/youtu\.?be/i.test(url)) return "YouTube";
  return "Webseite";
}
const dekodiere = s => String(s || "")
  .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&nbsp;/g, " ").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));

function meta(html, name) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*>`, "i");
  const tag = html.match(re)?.[0];
  return tag ? dekodiere(tag.match(/content=["']([^"']*)["']/i)?.[1] || "") : "";
}
function jsonLdRezepte(html) {
  const funde = [];
  const sammle = o => {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) return o.forEach(sammle);
    if ([].concat(o["@type"] || []).includes("Recipe")) funde.push(o);
    if (o["@graph"]) sammle(o["@graph"]);
  };
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { sammle(JSON.parse(m[1].trim())); } catch { /* fehlerhafte Daten überspringen */ }
  }
  return funde;
}
function sichtbarerText(html) {
  return dekodiere(html
    .replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|li|h\d|div|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

async function seiteLesen(url) {
  const ergebnis = { url, art: quellArt(url), titel: "", beschreibung: "", bild: "", rezeptdaten: [], text: "", fehler: "" };
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Rezeptkartei/1.0; private Rezeptsammlung)",
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "de-DE,de;q=0.9,en;q=0.6",
      },
      signal: AbortSignal.timeout(10_000),
    });
    ergebnis.url = res.url || url;
    if (!res.ok) { ergebnis.fehler = `Die Seite antwortet mit Status ${res.status}.`; return ergebnis; }
    // nur den Anfang lesen, Seiten können sehr groß sein
    const leser = res.body.getReader(); const teile = []; let laenge = 0;
    while (laenge < MAX_SEITE) { const { done, value } = await leser.read(); if (done) break; teile.push(value); laenge += value.length; }
    leser.cancel().catch(() => {});
    const puffer = new Uint8Array(laenge); let pos = 0;
    for (const t of teile) { puffer.set(t, pos); pos += t.length; }
    const html = new TextDecoder().decode(puffer);
    ergebnis.titel = meta(html, "og:title") || dekodiere(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").trim();
    ergebnis.beschreibung = meta(html, "og:description") || meta(html, "description");
    ergebnis.bild = meta(html, "og:image");
    ergebnis.rezeptdaten = jsonLdRezepte(html);
    ergebnis.text = sichtbarerText(html).slice(0, MAX_TEXT);
    if (/login|anmelden|log in/i.test(ergebnis.titel) && !ergebnis.rezeptdaten.length) ergebnis.fehler = "Die Seite verlangt eine Anmeldung.";
  } catch (e) {
    ergebnis.fehler = "Die Seite war nicht erreichbar (" + (e.name === "TimeoutError" ? "Zeitüberschreitung" : e.message) + ").";
  }
  return ergebnis;
}

// ---------------------------------------------------------------- Claude: Rezept strukturieren
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["gefunden", "titel", "kategorie", "portionen", "portionenEinheit", "zeit", "schwierigkeit", "zutaten", "geraete", "schritte", "tipp", "tags", "hinweis"],
  properties: {
    gefunden: { type: "boolean", description: "true, wenn ein Rezept erkennbar war" },
    titel: { type: "string" },
    kategorie: { type: "string" },
    portionen: { type: "integer" },
    portionenEinheit: { type: "string" },
    zeit: { type: "string" },
    schwierigkeit: { type: "string", enum: ["leicht", "mittel", "anspruchsvoll"] },
    zutaten: { type: "array", items: { type: "string" } },
    geraete: { type: "array", items: { type: "string" } },
    schritte: { type: "array", items: { type: "string" } },
    tipp: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    hinweis: { type: "string", description: "kurzer Hinweis an die Nutzerin oder den Nutzer, z. B. was fehlte; sonst leer" },
  },
};

function anweisung(kategorien, nurZutaten) {
  return `Du bereitest Rezepte für eine private Karteikarten-Sammlung im Format DIN A6 auf. Antworte ausschließlich im vorgegebenen JSON-Format.

Regeln:
- Deutsch mit Umlauten (ä, ö, ü, ß). Englische Zutaten übersetzen.
- Nur metrische und deutsche Einheiten: g, kg, ml, l, EL, TL, Prise, Pck., Stück, Bund, Zehe. Keine cups, oz, lb, fl oz oder °F; umrechnen (Mehl 1 cup = 125 g, Zucker 200 g, Butter 225 g, Flüssigkeit 240 ml; °F in °C auf 5 Grad gerundet).
- Jede Zutat als eine Zeile, Menge vorne: "200 g Mehl". Zwischenüberschriften als eigene Zeile mit Doppelpunkt am Ende: "Für die Creme:".
- Höchstens 16 Zutaten. ${nurZutaten ? "Schritte leer lassen (schritte = []), die Zubereitung steht im Original und wird per QR-Code aufgerufen." : "Höchstens 8 Schritte, jeweils höchstens 25 Wörter, in eigenen Worten knapp zusammengefasst. Thermomix-Angaben (Zeit/Temperatur/Stufe, z. B. \"10 Sek./Stufe 5\") wörtlich beibehalten."}
- geraete: wichtige Geräte und Zubehör (z. B. Thermomix, Backblech, Springform 26 cm), höchstens 6.
- titel: kurz, höchstens 40 Zeichen, ohne Emojis.
- kategorie: genau eine aus dieser Liste: ${kategorien.join(" | ")}.
- zeit: z. B. "25 Min." oder "20 Min. + 1 Std. Kühlzeit"; leer, wenn unbekannt.
- tags: höchstens 3 kurze Schlagwörter (z. B. vegetarisch, schnell, Thermomix), ohne #.
- tipp: höchstens ein Satz, sonst leer.
- Erfinde nichts. Fehlen Mengen oder Schritte in der Quelle, lass sie weg und nenne das im hinweis. Ist gar kein Rezept erkennbar, setze gefunden = false und erkläre im hinweis kurz, was fehlt (z. B. "Das Rezept steht nur im Video, bitte einen Screenshot schicken").`;
}

async function strukturieren(env, { quelle, seite, text, bild, kategorien }) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const modell = env.MODELL || "claude-opus-5-5";
  const nurZutaten = quelle && quellArt(quelle) === "Cookidoo";

  const teile = [];
  if (quelle) teile.push(`Quelle: ${quelle} (${quellArt(quelle)})`);
  if (seite) {
    if (seite.fehler) teile.push(`Hinweis zum Abruf: ${seite.fehler}`);
    if (seite.titel) teile.push(`Seitentitel: ${seite.titel}`);
    if (seite.beschreibung) teile.push(`Beschreibung / Bildunterschrift:\n${seite.beschreibung}`);
    if (seite.rezeptdaten.length) teile.push(`Strukturierte Rezeptdaten der Seite:\n${JSON.stringify(seite.rezeptdaten).slice(0, 12_000)}`);
    else if (seite.text) teile.push(`Sichtbarer Seitentext (gekürzt):\n${seite.text}`);
  }
  if (text) teile.push(`Vom Nutzer mitgeschickter Text:\n${text.slice(0, 12_000)}`);
  if (bild) teile.push("Der Screenshot oben zeigt das Rezept bzw. einen Teil davon.");

  const inhalt = [];
  if (bild) inhalt.push({ type: "image", source: { type: "base64", media_type: bild.media_type, data: bild.data } });
  inhalt.push({ type: "text", text: teile.join("\n\n") || "Kein Inhalt übergeben." });

  const anfrage = {
    model: modell,
    max_tokens: 8000,
    system: anweisung(kategorien, nurZutaten),
    messages: [{ role: "user", content: inhalt }],
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
  };
  // Serverseitige Ausweichmodelle, falls ein Modell die Anfrage ablehnt (nur bei den Modellen, die das unterstützen)
  const mitAusweich = /^claude-(opus-5-5|opus-5|fable-5-[12]|sonnet-5-5)$/.test(modell);
  const res = mitAusweich
    ? await client.beta.messages.create({ ...anfrage, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
    : await client.beta.messages.create(anfrage);

  if (res.stop_reason === "refusal") throw new Error("Die KI hat die Anfrage abgelehnt.");
  if (res.stop_reason === "max_tokens") throw new Error("Die Antwort der KI war zu lang.");
  const json = res.content.filter(b => b.type === "text").map(b => b.text).join("");
  const rezept = JSON.parse(json);
  if (nurZutaten) rezept.schritte = [];
  return rezept;
}

// ---------------------------------------------------------------- Einstieg
export default {
  async fetch(req, env) {
    const kopf = cors(env, req);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: kopf });

    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!env.KARTEI_PASSWORT || !token || !(await gleich(token, env.KARTEI_PASSWORT)))
      return antwort({ fehler: "Passwort fehlt oder ist falsch." }, 401, kopf);

    const pfad = new URL(req.url).pathname.replace(/\/+$/, "");
    try {
      if (pfad === "/status") {
        const k = await ladeKartei(env);
        return antwort({ ok: true, rezepte: k.rezepte.length, stand: k.stand, modell: env.MODELL || "claude-opus-5-5" }, 200, kopf);
      }
      if (pfad === "/rezepte" && req.method === "GET") return antwort(await ladeKartei(env), 200, kopf);

      if (pfad === "/abgleich" && req.method === "POST") {
        const geraet = await req.json();
        const neu = zusammenfuehren(await ladeKartei(env), geraet);
        await env.KARTEI.put(SCHLUESSEL, JSON.stringify(neu));
        return antwort(neu, 200, kopf);
      }

      if (pfad === "/import" && req.method === "POST") {
        if (!env.ANTHROPIC_API_KEY) return antwort({ fehler: "Auf dem Server ist kein ANTHROPIC_API_KEY hinterlegt." }, 500, kopf);
        const { url, text, bild, kategorien } = await req.json();
        let quelle = String(url || "").trim();
        if (!quelle) quelle = String(text || "").match(/https?:\/\/\S+/)?.[0] || "";
        if (quelle && !/^https?:\/\//i.test(quelle)) return antwort({ fehler: "Der Link muss mit http:// oder https:// beginnen." }, 400, kopf);
        if (bild && !/^image\/(jpeg|png|webp|gif)$/.test(bild.media_type || "")) return antwort({ fehler: "Bildformat nicht unterstützt." }, 400, kopf);
        if (!quelle && !text && !bild) return antwort({ fehler: "Bitte einen Link, Text oder Screenshot schicken." }, 400, kopf);

        const seite = quelle ? await seiteLesen(quelle) : null;
        const rezept = await strukturieren(env, {
          quelle: seite?.url || quelle, seite, text: String(text || ""), bild,
          kategorien: Array.isArray(kategorien) && kategorien.length ? kategorien.map(String) : ["Hauptgerichte"],
        });
        rezept.quelle = seite?.url || quelle || "";
        if (seite?.art === "Cookidoo" && !rezept.tags.includes("Thermomix")) rezept.tags.unshift("Thermomix");
        return antwort({ rezept, abruf: seite ? { art: seite.art, fehler: seite.fehler, bild: seite.bild } : null }, 200, kopf);
      }
      return antwort({ fehler: "Unbekannte Adresse." }, 404, kopf);
    } catch (e) {
      const status = e instanceof Anthropic.AuthenticationError ? 502
        : e instanceof Anthropic.RateLimitError ? 429
        : e instanceof Anthropic.APIError ? 502 : 500;
      const text = e instanceof Anthropic.AuthenticationError ? "Der Claude-API-Schlüssel ist ungültig."
        : e instanceof Anthropic.RateLimitError ? "Zu viele Anfragen, bitte kurz warten."
        : e instanceof SyntaxError ? "Die Antwort war kein gültiges JSON."
        : e.message || "Unbekannter Fehler";
      return antwort({ fehler: text }, status, kopf);
    }
  },
};

export { zusammenfuehren, jsonLdRezepte, sichtbarerText, meta };
