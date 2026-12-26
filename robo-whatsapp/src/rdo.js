// Monta o RDO no mesmo formato do CRM (obras/<obra>/rdos/<data>) e os textos que vão pelo WhatsApp.
import { CLIMA, fmtData, plural } from "./util.js";
import { faltando, NOMES_ITENS } from "./perguntas.js";

export const ROBO_UID = "robo-whatsapp";

const climaValido = c => (CLIMA.includes(c) ? c : "");
const condicao = (m, t) => ([m, t].includes("Impraticável") ? "impraticavel" : [m, t].includes("Chuva forte") ? "parcial" : "praticavel");

/** Conteúdo editável do RDO (o que a IA extraiu + fotos). */
export function conteudoRdo(campos = {}, fotos = []) {
  const manha = climaValido(campos.climaManha), tarde = climaValido(campos.climaTarde);
  return {
    clima: { manha, tarde, noite: "", condicao: condicao(manha, tarde), impacto: (campos.impactoClima || "").trim(), horasParadas: Number(campos.horasParadas) || 0 },
    maoDeObra: (campos.efetivo || []).filter(e => Number(e.qtd) > 0).map(e => ({ funcao: String(e.funcao || "Não informado").trim(), empresa: String(e.empresa || "").trim(), qtd: Math.round(Number(e.qtd)) })),
    atividades: (campos.atividades || []).filter(a => String(a.descricao || "").trim()).map(a => ({
      itemId: null, codigo: "", descricao: [a.descricao, a.local].filter(Boolean).join(" — ").trim(), unidade: "", qtd: null, percentual: null, obs: String(a.obs || "").trim()
    })),
    materiais: (campos.materiais || []).filter(m => String(m.item || "").trim()).map(m => ({ item: String(m.item).trim(), quantidade: String(m.quantidade || "").trim(), urgente: !!m.urgente })),
    amanha: String(campos.amanha || "").trim(),
    ocorrencias: String(campos.ocorrencias || "").trim(),
    impedimentos: String(campos.impedimentos || "").trim(),
    observacoes: String(campos.observacoes || "").trim(),
    fotos: fotos.map(f => ({ id: f.id, nome: f.nome, tipo: f.tipo || "image/jpeg", tamanho: f.tamanho || 0, thumb: f.thumb || null, legenda: f.legenda || "" }))
  };
}

/** Caminho inverso (RDO gravado → campos), usado nas correções do gestor. */
export function rdoParaCampos(r = {}) {
  return {
    efetivo: (r.maoDeObra || []).map(m => ({ funcao: m.funcao, qtd: m.qtd, empresa: m.empresa || "" })),
    climaManha: r.clima?.manha || "", climaTarde: r.clima?.tarde || "", impactoClima: r.clima?.impacto || "", horasParadas: r.clima?.horasParadas || 0,
    atividades: (r.atividades || []).map(a => ({ descricao: a.descricao, obs: a.obs || "" })),
    materiais: r.materiais || [], amanha: r.amanha || "", ocorrencias: r.ocorrencias || "", impedimentos: r.impedimentos || "", observacoes: r.observacoes || ""
  };
}

export const totalEfetivo = r => (r.maoDeObra || []).reduce((s, m) => s + (Number(m.qtd) || 0), 0);

/** Uma linha (cabe em parâmetro de modelo da Meta). */
export function resumoCurto(r) {
  const p = [];
  p.push(plural(totalEfetivo(r), "pessoa", "pessoas"));
  if (r.clima?.manha || r.clima?.tarde) p.push(`tempo ${[r.clima.manha, r.clima.tarde].filter(Boolean).join("/")}`);
  p.push(plural((r.atividades || []).length, "atividade", "atividades"));
  p.push(plural((r.fotos || []).length, "foto", "fotos"));
  const urg = (r.materiais || []).filter(m => m.urgente).length;
  if ((r.materiais || []).length) p.push(`${plural(r.materiais.length, "pedido de material", "pedidos de material")}${urg ? ` (${urg} urgente)` : ""}`);
  return p.join(" · ");
}

const linhaMaterial = m => `${m.quantidade ? m.quantidade + " " : ""}${m.item}${m.urgente ? " ⚠️ URGENTE" : ""}`;

/** Texto completo do RDO para o gestor ler no WhatsApp. */
export function textoRdo(r, { obraNome, data, autor, faltou = [] } = {}) {
  const L = [`📋 *RDO — ${obraNome}*`, `${fmtData(data)}${autor ? ` · enviado por ${autor}` : ""}`, ""];
  L.push(`👷 *Efetivo:* ${totalEfetivo(r)} pessoas${(r.maoDeObra || []).length ? " — " + r.maoDeObra.map(m => `${m.qtd} ${m.funcao.toLowerCase()}`).join(", ") : ""}`);
  L.push(`☁️ *Tempo:* manhã ${r.clima?.manha || "—"} · tarde ${r.clima?.tarde || "—"}${r.clima?.impacto ? ` (${r.clima.impacto})` : ""}`);
  L.push("", "🔨 *Atividades:*", ...((r.atividades || []).length ? r.atividades.map(a => `• ${a.descricao}`) : ["• nenhuma informada"]));
  L.push("", `📷 *Fotos:* ${(r.fotos || []).length}`);
  L.push("", "📦 *Material:*", ...((r.materiais || []).length ? r.materiais.map(m => `• ${linhaMaterial(m)}`) : ["• nada pedido"]));
  if (r.amanha) L.push("", `📅 *Para amanhã:* ${r.amanha}`);
  if (r.ocorrencias) L.push("", `⚠️ *Ocorrências:* ${r.ocorrencias}`);
  if (r.impedimentos) L.push(`⛔ *Impedimentos:* ${r.impedimentos}`);
  if (r.observacoes) L.push("", `📝 ${r.observacoes}`);
  if (faltou.length) L.push("", `❔ Ficou sem resposta: ${faltou.map(f => NOMES_ITENS[f] || f).join(", ")}`);
  return L.join("\n");
}

/** Confirmação curta para o encarregado. */
export const textoConfirmacao = (r, obraNome) => `Pronto! RDO de hoje da ${obraNome} enviado ✅\n${resumoCurto(r)}\nSe lembrar de mais alguma coisa, é só mandar que eu atualizo.`;

export { faltando };

/**
 * Resumo do fim do dia para os gestores.
 * obras: [{ obraId, obraNome, encarregado, rdo (ou null) }]
 */
export function textoResumoDia(data, obras) {
  const com = obras.filter(o => o.rdo), sem = obras.filter(o => !o.rdo);
  const L = [`📊 *Resumo do dia ${fmtData(data)}*`, `${com.length} de ${obras.length} obras mandaram RDO.`, ""];
  if (com.length) L.push("✅ *Mandaram:*", ...com.map(o => `• ${o.obraNome}${o.encarregado ? ` (${o.encarregado})` : ""} — ${totalEfetivo(o.rdo)} pessoas${o.rdo.status === "aprovado" ? " · aprovado" : ""}`), "");
  if (sem.length) L.push("❌ *Sem RDO:*", ...sem.map(o => `• ${o.obraNome}${o.encarregado ? ` (${o.encarregado})` : ""}`), "");

  const urg = [];
  for (const o of com) {
    for (const m of o.rdo.materiais || []) if (m.urgente) urg.push(`• ${o.obraNome}: falta ${linhaMaterial(m).replace(" ⚠️ URGENTE", "")}`);
    if (o.rdo.impedimentos) urg.push(`• ${o.obraNome}: ${o.rdo.impedimentos}`);
    if (o.rdo.ocorrencias) urg.push(`• ${o.obraNome}: ${o.rdo.ocorrencias}`);
    if (o.rdo.clima?.condicao === "impraticavel") urg.push(`• ${o.obraNome}: tempo impraticável`);
  }
  L.push("⚠️ *Urgente:*", ...(urg.length ? urg : ["• nada urgente informado"]), "");

  const mat = com.filter(o => (o.rdo.materiais || []).length);
  L.push("📦 *Material por obra:*");
  if (mat.length) for (const o of mat) L.push(`*${o.obraNome}*`, ...o.rdo.materiais.map(m => `• ${linhaMaterial(m)}`));
  else L.push("• nenhum pedido hoje");

  const am = com.filter(o => o.rdo.amanha);
  if (am.length) L.push("", "📅 *Para amanhã:*", ...am.map(o => `• ${o.obraNome}: ${o.rdo.amanha}`));
  return L.join("\n").trim();
}
