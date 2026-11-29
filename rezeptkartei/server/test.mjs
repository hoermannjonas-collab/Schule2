// Lokaler Test ohne Netz und ohne Kosten: fetch wird ersetzt.
import worker from "./src/worker.js";
import assert from "node:assert";

const kv = new Map();
const env = {
  KARTEI_PASSWORT: "geheim", ANTHROPIC_API_KEY: "sk-test", MODELL: "claude-opus-5-5",
  ERLAUBTE_HERKUNFT: "https://hoermannjonas-collab.github.io",
  KARTEI: { get: async (k, t) => kv.has(k) ? (t === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null, put: async (k, v) => kv.set(k, v) },
};
let anfrageAnClaude = null, kopfAnClaude = null;
const echtesFetch = globalThis.fetch;
globalThis.fetch = async (eingabe, init = {}) => {
  const url = typeof eingabe === "string" ? eingabe : eingabe.url;
  if (url.includes("api.anthropic.com")) {
    const body = typeof eingabe === "string" ? init.body : await eingabe.text();
    anfrageAnClaude = JSON.parse(body);
    kopfAnClaude = new Headers(typeof eingabe === "string" ? init.headers : eingabe.headers);
    const rezept = { gefunden: true, titel: "Testkuchen", kategorie: "Backen & Brot", portionen: 8, portionenEinheit: "Stück", zeit: "1 Std.",
      schwierigkeit: "leicht", zutaten: ["200 g Mehl"], geraete: ["Thermomix"], schritte: ["Mixen 10 Sek./Stufe 5."], tipp: "", tags: [], hinweis: "" };
    return new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5",
      content: [{ type: "text", text: JSON.stringify(rezept) }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
      { status: 200, headers: { "content-type": "application/json", "request-id": "req_1" } });
  }
  if (url.startsWith("https://beispiel.de/")) {
    return new Response(`<html><head><title>Kuchen</title><meta property="og:description" content="Leckerer &amp; schneller Kuchen">
      <script type="application/ld+json">{"@graph":[{"@type":"Recipe","name":"Kuchen","recipeIngredient":["200 g Mehl"]}]}</script></head><body><p>Hallo</p></body></html>`,
      { status: 200, headers: { "content-type": "text/html" } });
  }
  return echtesFetch(eingabe, init);
};
const herkunft = "https://hoermannjonas-collab.github.io";
const ruf = (pfad, methode = "GET", body, pw = "geheim") => worker.fetch(new Request("https://w.dev" + pfad, {
  method: methode, headers: { Authorization: "Bearer " + pw, Origin: herkunft, "Content-Type": "application/json" }, body: body && JSON.stringify(body) }), env);

assert.equal((await ruf("/status", "GET", null, "falsch")).status, 401);
const st = await ruf("/status"); assert.equal(st.status, 200); assert.equal(st.headers.get("Access-Control-Allow-Origin"), herkunft);

// Abgleich: zwei Geräte, Löschung, neuere Fassung gewinnt
let r = await (await ruf("/abgleich", "POST", { rezepte: [{ id: "a", titel: "A", geaendert: "2026-01-01" }, { id: "b", titel: "B", geaendert: "2026-01-01" }], geloescht: {} })).json();
assert.equal(r.rezepte.length, 2);
r = await (await ruf("/abgleich", "POST", { rezepte: [{ id: "a", titel: "A2", geaendert: "2026-02-01" }], geloescht: { b: "2026-02-01" } })).json();
assert.deepEqual(r.rezepte.map(x => x.titel), ["A2"]);
r = await (await ruf("/abgleich", "POST", { rezepte: [{ id: "a", titel: "A-alt", geaendert: "2026-01-15" }, { id: "b", titel: "B", geaendert: "2026-01-01" }], geloescht: {} })).json();
assert.deepEqual(r.rezepte.map(x => x.titel), ["A2"], "alte Fassung und gelöschtes Rezept dürfen nicht zurückkommen");

// Import mit Link
const imp = await ruf("/import", "POST", { url: "https://beispiel.de/kuchen", kategorien: ["Backen & Brot", "Hauptgerichte"] });
const daten = await imp.json();
assert.equal(imp.status, 200, JSON.stringify(daten));
assert.equal(daten.rezept.titel, "Testkuchen");
assert.equal(daten.rezept.quelle, "https://beispiel.de/kuchen");
assert.equal(anfrageAnClaude.model, "claude-opus-5-5");
assert.equal(anfrageAnClaude.fallbacks, "default");
assert.equal(anfrageAnClaude.output_config.format.type, "json_schema");
assert.ok(kopfAnClaude.get("anthropic-beta").includes("server-side-fallback-2026-07-01"));
const txt = anfrageAnClaude.messages[0].content.at(-1).text;
assert.ok(txt.includes('"recipeIngredient"') && txt.includes("Leckerer & schneller"), txt);

// Cookidoo: keine Schritte, Thermomix-Schlagwort
const ck = await (await ruf("/import", "POST", { text: "Schau mal https://beispiel.de/cookidoo-test" })).json();
assert.equal(ck.rezept.quelle, "https://beispiel.de/cookidoo-test");
console.log("Alle Tests bestanden.");
