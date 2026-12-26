// Cliente da API oficial do WhatsApp (Cloud API da Meta).
import crypto from "node:crypto";

const VERSAO = process.env.WHATSAPP_API_VERSAO || "v23.0";
const IDIOMA = "pt_BR";

/** Confere a assinatura X-Hub-Signature-256 que a Meta manda em cada webhook. */
export function assinaturaValida(corpoBruto, cabecalho, segredo) {
  if (!cabecalho || !segredo || !corpoBruto) return false;
  const esperado = "sha256=" + crypto.createHmac("sha256", segredo).update(corpoBruto).digest("hex");
  const a = Buffer.from(esperado), b = Buffer.from(String(cabecalho));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Transforma o corpo do webhook numa lista simples de mensagens recebidas. */
export function lerWebhook(corpo) {
  const out = [];
  for (const e of corpo?.entry || []) for (const ch of e.changes || []) {
    const v = ch.value || {};
    const nomes = Object.fromEntries((v.contacts || []).map(c => [c.wa_id, c.profile?.name || ""]));
    for (const m of v.messages || []) {
      const base = { wamid: m.id, de: m.from, nomePerfil: nomes[m.from] || "", em: new Date(Number(m.timestamp) * 1000).toISOString(), tipo: "outro", texto: "" };
      if (m.type === "text") Object.assign(base, { tipo: "texto", texto: m.text?.body || "" });
      else if (m.type === "audio") Object.assign(base, { tipo: "audio", midiaId: m.audio?.id, mime: m.audio?.mime_type || "audio/ogg" });
      else if (m.type === "image") Object.assign(base, { tipo: "imagem", midiaId: m.image?.id, mime: m.image?.mime_type || "image/jpeg", texto: m.image?.caption || "" });
      else if (m.type === "document") Object.assign(base, { tipo: "documento", midiaId: m.document?.id, mime: m.document?.mime_type, texto: m.document?.caption || "", nomeArquivo: m.document?.filename || "" });
      else if (m.type === "button") Object.assign(base, { tipo: "botao", texto: m.button?.text || "", payload: m.button?.payload || "" });
      else if (m.type === "interactive") {
        const r = m.interactive?.button_reply || m.interactive?.list_reply || {};
        Object.assign(base, { tipo: "botao", texto: r.title || "", payload: r.id || "" });
      } else if (m.type === "video") Object.assign(base, { tipo: "video", midiaId: m.video?.id, texto: m.video?.caption || "" });
      out.push(base);
    }
  }
  return out;
}

export function criarWhatsApp({ token, numeroId, fetchFn = fetch }) {
  const url = p => `https://graph.facebook.com/${VERSAO}/${p}`;
  const auth = { Authorization: `Bearer ${token}` };
  async function enviar(para, corpo) {
    const r = await fetchFn(url(`${numeroId}/messages`), {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: para, ...corpo })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`WhatsApp ${r.status}: ${j.error?.message || JSON.stringify(j)}`);
    return j.messages?.[0]?.id;
  }
  return {
    texto: (para, texto) => enviar(para, { type: "text", text: { body: texto.slice(0, 4096), preview_url: false } }),
    /** Mensagem de voz a partir de um id de mídia já enviado. */
    audio: (para, midiaId) => enviar(para, { type: "audio", audio: { id: midiaId, voice: true } }),
    /** Texto com até 3 botões de resposta: [{ id, titulo }]. */
    botoes: (para, texto, botoes) => enviar(para, { type: "interactive", interactive: { type: "button", body: { text: texto.slice(0, 1024) },
      action: { buttons: botoes.slice(0, 3).map(b => ({ type: "reply", reply: { id: b.id.slice(0, 256), title: b.titulo.slice(0, 20) } })) } } }),
    /** Modelo aprovado pela Meta (para iniciar conversa fora da janela de 24 h). payloads = um por botão de resposta rápida. */
    modelo: (para, nome, params = [], payloads = []) => enviar(para, { type: "template", template: { name: nome, language: { code: IDIOMA }, components: [
      ...(params.length ? [{ type: "body", parameters: params.map(p => ({ type: "text", text: p })) }] : []),
      ...payloads.map((p, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: p }] }))
    ] } }),
    /** Sobe um arquivo de áudio para a Meta e devolve o id (vale ~30 dias). */
    async subirAudio(buffer) {
      const fd = new FormData();
      fd.append("messaging_product", "whatsapp");
      fd.append("type", "audio/ogg");
      fd.append("file", new Blob([buffer], { type: "audio/ogg" }), "pergunta.ogg");
      const r = await fetchFn(url(`${numeroId}/media`), { method: "POST", headers: auth, body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`Upload de áudio ${r.status}: ${j.error?.message || ""}`);
      return j.id;
    },
    /** Baixa uma mídia recebida (foto, áudio). */
    async baixar(midiaId) {
      const r1 = await fetchFn(url(midiaId), { headers: auth });
      const j = await r1.json();
      if (!r1.ok || !j.url) throw new Error(`Mídia ${midiaId} não encontrada`);
      const r2 = await fetchFn(j.url, { headers: auth });
      if (!r2.ok) throw new Error(`Falha ao baixar mídia ${midiaId}`);
      return { buffer: Buffer.from(await r2.arrayBuffer()), mime: j.mime_type || r2.headers.get("content-type") || "" };
    },
    marcarLida: wamid => fetchFn(url(`${numeroId}/messages`), { method: "POST", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: wamid }) }).catch(() => {})
  };
}
