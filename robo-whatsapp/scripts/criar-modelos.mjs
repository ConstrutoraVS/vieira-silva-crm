// Cadastra na Meta os modelos de mensagem do robô (modelos.json).
// Uso: WHATSAPP_TOKEN=... node scripts/criar-modelos.mjs
// Modelo que já existe com o mesmo nome é pulado.
import fs from "node:fs";
const WABA = process.env.WABA_ID || "1181358527604068";
const T = process.env.WHATSAPP_TOKEN;
if (!T) { console.error("Falta WHATSAPP_TOKEN"); process.exit(1); }
const url = `https://graph.facebook.com/v23.0/${WABA}/message_templates`;
const H = { Authorization: `Bearer ${T}`, "Content-Type": "application/json" };
const existentes = new Set(((await (await fetch(url + "?limit=200&fields=name", { headers: H })).json()).data || []).map(t => t.name));
for (const m of JSON.parse(fs.readFileSync(new URL("../modelos.json", import.meta.url)))) {
  if (existentes.has(m.name)) { console.log(`= ${m.name}: já existe`); continue; }
  const r = await fetch(url, { method: "POST", headers: H, body: JSON.stringify(m) });
  const j = await r.json();
  console.log(r.ok ? `+ ${m.name}: ${j.status} (${j.category})` : `! ${m.name}: ${j.error?.error_user_msg || j.error?.message}`);
}
const lista = (await (await fetch(url + "?limit=200&fields=name,status,category", { headers: H })).json()).data || [];
console.log("\nSituação:"); for (const t of lista) console.log(`  ${t.name.padEnd(24)} ${t.status.padEnd(10)} ${t.category}`);
