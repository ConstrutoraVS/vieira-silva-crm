// Robô de RDO pelo WhatsApp — Construtora Vieira & Silva (Firebase Cloud Functions).
//
//   webhook        recebe as mensagens da Meta e põe na fila (robo_entrada)
//   processar      lê cada mensagem da fila e conversa (encarregado ou gestor)
//   chamado15h     chama os encarregados para fechar o RDO
//   lembrete16h    cobra quem não respondeu e avisa os gestores
//   resumo17h      resumo do dia para os gestores
//   saude          conferência do CRM, só leitura e só com senha (usada pela ronda automática)
//   apresentar     mensagem de boas-vindas do Vini quando alguém é cadastrado no CRM
import crypto from "node:crypto";
import { onRequest } from "firebase-functions/v2/https";
import { onDocumentCreated, onDocumentWritten } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret, defineString } from "firebase-functions/params";
import { logger } from "firebase-functions";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

import { criarArmazem } from "./src/armazem.js";
import { criarWhatsApp, assinaturaValida, lerWebhook } from "./src/whatsapp.js";
import { criarIA, criarVoz } from "./src/ia.js";
import { reduzirFoto } from "./src/imagem.js";
import * as conversa from "./src/conversa.js";
import { conferir, lerParaConferir } from "./src/saude.js";

initializeApp();
const FS = getFirestore();
FS.settings({ ignoreUndefinedProperties: true });

const WHATSAPP_TOKEN = defineSecret("WHATSAPP_TOKEN");
const WHATSAPP_APP_SECRET = defineSecret("WHATSAPP_APP_SECRET");
const WHATSAPP_VERIFY_TOKEN = defineSecret("WHATSAPP_VERIFY_TOKEN");
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");
const SAUDE_TOKEN = defineSecret("SAUDE_TOKEN");
const WHATSAPP_NUMERO_ID = defineString("WHATSAPP_NUMERO_ID", { default: "1418991114641113" });

// A função da fila precisa ficar na mesma região do banco do Firestore (ver README).
const REGIAO = process.env.REGIAO_FIRESTORE || "southamerica-east1";
const SEGREDOS = [WHATSAPP_TOKEN, WHATSAPP_APP_SECRET, ANTHROPIC_API_KEY];
const FUSO = "America/Recife";

let _deps;
async function deps() {
  if (_deps) return _deps;
  const bucket = getStorage().bucket();
  _deps = {
    db: criarArmazem(FS),
    wa: criarWhatsApp({ token: WHATSAPP_TOKEN.value(), numeroId: WHATSAPP_NUMERO_ID.value() }),
    ia: criarIA({ apiKey: ANTHROPIC_API_KEY.value() }),
    voz: await criarVoz({ bucket }),
    foto: reduzirFoto,
    agora: () => new Date(),
    log: (...a) => logger.warn(...a)
  };
  return _deps;
}

export const webhook = onRequest({ region: REGIAO, secrets: [WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN], maxInstances: 10 }, async (req, res) => {
  // Verificação do endereço, feita uma vez pela Meta ao salvar o webhook.
  if (req.method === "GET") {
    const ok = req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === WHATSAPP_VERIFY_TOKEN.value();
    return ok ? res.status(200).send(req.query["hub.challenge"]) : res.sendStatus(403);
  }
  if (req.method !== "POST") return res.sendStatus(405);
  if (!assinaturaValida(req.rawBody, req.get("x-hub-signature-256"), WHATSAPP_APP_SECRET.value())) {
    logger.warn("webhook com assinatura inválida"); return res.sendStatus(401);
  }
  const db = criarArmazem(FS);
  try {
    for (const m of lerWebhook(req.body)) await db.registrarEntrada(m.wamid, m);
  } catch (e) { logger.error("falha ao enfileirar", e); return res.sendStatus(500); }   // a Meta tenta de novo
  res.sendStatus(200);
});

export const processar = onDocumentCreated({ document: "robo_entrada/{wamid}", region: REGIAO, secrets: SEGREDOS, timeoutSeconds: 300, memory: "1GiB", maxInstances: 20 }, async ev => {
  const msg = ev.data?.data(); if (!msg) return;
  const d = await deps();
  try {
    await conversa.processarMensagem(msg, d);
    await d.db.marcarEntrada(msg.wamid, { processadaEm: new Date().toISOString() });
  } catch (e) {
    logger.error("falha ao processar mensagem", msg.wamid, e);
    await d.db.marcarEntrada(msg.wamid, { erro: String(e.message || e).slice(0, 500), erroEm: new Date().toISOString() });
    try { await d.wa.texto(msg.de, "Tive um problema para registrar sua última mensagem. Pode mandar de novo daqui a pouco?"); } catch { /* sem saída */ }
  }
});

// Conferência do CRM. Só leitura; a resposta traz contagens e números de proposta, sem nomes nem valores.
const resumoHash = t => crypto.createHash("sha256").update(String(t || "")).digest();
export const saude = onRequest({ region: REGIAO, secrets: [SAUDE_TOKEN], maxInstances: 1, timeoutSeconds: 60 }, async (req, res) => {
  const senha = SAUDE_TOKEN.value(), veio = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!senha || !crypto.timingSafeEqual(resumoHash(veio), resumoHash(senha))) return res.sendStatus(401);
  if (req.method !== "GET") return res.sendStatus(405);
  res.set("Cache-Control", "no-store");
  try { const agora = new Date(); return res.json(conferir(await lerParaConferir(FS, agora), agora)); }
  catch (e) { logger.error("conferência falhou", e); return res.status(500).json({ situacao: "erro" }); }
});

// Cadastro no CRM: quando o admin pede a apresentação (boasVindasPedidoEm), o robô manda uma vez.
export const apresentar = onDocumentWritten({ document: "robo_contatos/{tel}", region: REGIAO, secrets: SEGREDOS, maxInstances: 5 }, async ev => {
  const depois = ev.data?.after?.data(); if (!depois) return;
  const pedido = depois.boasVindasPedidoEm;
  if (!pedido || depois.boasVindasAtendido === pedido) return;
  const d = await deps();
  const ref = ev.data.after.ref;
  try {
    const r = await conversa.boasVindas({ id: ev.params.tel, ...depois }, d);
    await ref.set({ boasVindasAtendido: pedido, boasVindasEm: new Date().toISOString(), boasVindasResultado: r.enviado || r.pulado, boasVindasErro: null }, { merge: true });
  } catch (e) {
    logger.error("apresentação falhou", ev.params.tel, e);
    await ref.set({ boasVindasAtendido: pedido, boasVindasErro: String(e.message || e).slice(0, 300) }, { merge: true });
  }
});

const agendado = (schedule, fn) => onSchedule({ schedule, timeZone: FUSO, region: REGIAO, secrets: SEGREDOS, timeoutSeconds: 540, memory: "1GiB" }, async () => {
  logger.info(schedule, await fn(await deps()));
});
export const chamado15h = agendado("0 15 * * *", conversa.chamado15h);
export const lembrete16h = agendado("0 16 * * *", conversa.lembrete16h);
export const resumo17h = agendado("0 17 * * *", conversa.resumo17h);
