// Mundo simulado para os testes: banco em memória, WhatsApp que só anota o que foi enviado
// e uma "IA" de regras simples (entende frases do tipo "3 pedreiros", "sol de manhã").
import { conteudoRdo } from "../src/rdo.js";
import { aplicarMovimentos } from "../src/equipamentos.js";

const clone = x => (x == null ? x : JSON.parse(JSON.stringify(x)));

export function bancoSimulado({ contatos = [], obras = [], config = {}, equipamentos = [] } = {}) {
  const S = { contatos: new Map(contatos.map(c => [c.id, clone(c)])), obras: new Map(obras.map(o => [o.id, clone(o)])),
    dias: new Map(), rdos: new Map(), arquivos: [], entradas: new Map(), audios: new Map(), desconhecidos: new Map(), hist: [], equip: clone(equipamentos) };
  const k = (a, b) => `${a}__${b}`;
  return {
    S,
    config: async () => ({ ativo: true, diasSemana: [1, 2, 3, 4, 5], feriados: [], ...config }),
    equipamentos: async () => clone(S.equip),
    contato: async tel => clone(S.contatos.get(String(tel).replace(/\D/g, ""))) || null,
    atualizarContato: async (id, p) => S.contatos.set(id, { ...(S.contatos.get(id) || {}), ...clone(p) }),
    contatos: async () => [...S.contatos.entries()].map(([id, c]) => ({ id, ...clone(c) })).filter(c => c.ativo !== false),
    obra: async id => clone(S.obras.get(id)) || null,
    dia: async (d, o) => clone(S.dias.get(k(d, o))) || null,
    mudarDia: async (d, o, fn) => { const n = await fn(clone(S.dias.get(k(d, o))) || null); if (n) S.dias.set(k(d, o), { ...clone(n), data: d, obraId: o }); return clone(n); },
    dias: async d => [...S.dias.values()].filter(x => x.data === d).map(clone),
    rdo: async (o, d) => { const r = S.rdos.get(k(o, d)); return r ? { id: d, ...clone(r) } : null; },
    gravarRdoRobo: async (o, d, conteudo, autor) => {
      const r = S.rdos.get(k(o, d));
      if (r && !["rascunho", "enviado"].includes(r.status)) return { acao: "bloqueado", status: r.status };
      S.rdos.set(k(o, d), { ...(r || {}), data: d, status: "enviado", versao: r?.versao || 0, origem: "whatsapp", autorNome: autor, ...clone(conteudo) });
      return { acao: r ? "atualizado" : "criado" };
    },
    corrigirRdo: async (o, d, conteudo) => { S.rdos.set(k(o, d), { ...S.rdos.get(k(o, d)), ...clone(conteudo) }); },
    aprovarRdo: async (o, d, por) => {
      const r = S.rdos.get(k(o, d));
      if (!r) return { ok: false, motivo: "nao_existe" };
      if (r.status === "aprovado") return { ok: false, motivo: "ja_aprovado", por: r.aprovadorNome };
      if ((r.atividades || []).some(a => a.itemId)) return { ok: false, motivo: "tarefas" };
      S.equip = aplicarMovimentos(S.equip, o, r.equipMov, d);
      Object.assign(r, { status: "aprovado", versao: (r.versao || 0) + 1, aprovadorNome: por.nome }); return { ok: true };
    },
    salvarArquivo: async (o, a) => { const meta = { id: "arq" + (S.arquivos.length + 1), nome: a.nome, tipo: a.tipo, tamanho: 100 }; S.arquivos.push({ obraId: o, ...meta }); return { ...meta, thumb: a.thumb }; },
    rdosDesde: async (ids, desde) => [...S.rdos.entries()].map(([key, r]) => ({ obraId: key.split("__")[0], ...clone(r) })).filter(r => ids.includes(r.obraId) && r.data >= desde),
    registrarEntrada: async (w, d) => { if (S.entradas.has(w)) return false; S.entradas.set(w, d); return true; },
    marcarEntrada: async () => {},
    audioCache: async h => S.audios.get(h) || null,
    salvarAudioCache: async (h, d) => S.audios.set(h, d),
    registrarDesconhecido: async (t, d) => { const novo = !S.desconhecidos.has(t); S.desconhecidos.set(t, d); return novo; }
  };
}

export function whatsappSimulado() {
  const enviados = [];
  let n = 0;
  return {
    enviados,
    para: tel => enviados.filter(e => e.para === tel),
    limpar: () => { enviados.length = 0; },
    texto: async (para, texto) => { enviados.push({ para, tipo: "texto", texto }); return "w" + ++n; },
    audio: async (para, midiaId) => { enviados.push({ para, tipo: "audio", midiaId }); return "w" + ++n; },
    botoes: async (para, texto, botoes) => { enviados.push({ para, tipo: "botoes", texto, botoes }); return "w" + ++n; },
    modelo: async (para, nome, params, payloads) => { enviados.push({ para, tipo: "modelo", nome, params, payloads }); return "w" + ++n; },
    subirAudio: async buf => "midia:" + buf.toString(),
    baixar: async id => ({ buffer: Buffer.from(id), mime: "" }),
    marcarLida: () => {}
  };
}

/** Fala do robô: o "áudio" é o próprio texto, e a "transcrição" do áudio recebido é o id da mídia. */
export const vozSimulada = () => ({ falar: async t => Buffer.from(t), transcrever: async buf => buf.toString().replace(/^audio:/, "") });

const NUM = { um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10 };
const sa = s => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** IA de regras: suficiente para exercitar o fluxo. */
export function iaSimulada() {
  const chamadas = { extrair: 0, corrigir: 0, responder: 0 };
  function extrairTexto(textos) {
    const c = { efetivo: [], climaManha: "", climaTarde: "", atividades: [], materiais: [], equipamentos: [], observacoes: "", amanha: "", ocorrencias: "", respondidos: {}, encerrar: false };
    for (const bruto of textos) {
      const t = sa(bruto);
      const ef = [...t.matchAll(/(\d+|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez) (pedreiros?|serventes?|carpinteiros?|eletricistas?|pintor(?:es)?)/g)];
      if (ef.length) c.efetivo = ef.map(m => ({ funcao: m[2].replace(/s$/, "").replace(/ore$/, "or").replace(/^./, x => x.toUpperCase()), qtd: Number(m[1]) || NUM[m[1]] }));
      if (/sol|tempo bom/.test(t)) { c.climaManha = c.climaManha || "Bom"; c.climaTarde = "Bom"; }
      if (/chuva forte|temporal/.test(t)) c.climaTarde = "Chuva forte";
      if (/^fizemos|^fiz|foi feito|reboco|alvenaria|pintura/.test(t)) c.atividades.push({ descricao: bruto.replace(/^fizemos /i, "") });
      if (/falta|faltando|precis(o|amos) de/.test(t) && !/amanha/.test(t)) c.materiais.push({ item: bruto, quantidade: "", urgente: /urgente|acabou/.test(t) });
      if (/nao falta|nada de material|material ta ok/.test(t)) { c.materiais = []; c.respondidos.materiais = true; }
      const eq = t.match(/(chegou|saiu|quebrou|voltou) (?:a |o |um |uma )?(betoneira|compactador|martelete|gerador)(.*)/);
      if (eq) c.equipamentos.push({ tipo: { chegou: "chegou", saiu: "saiu", quebrou: "problema", voltou: "resolvido" }[eq[1]], nome: eq[2], obs: eq[3].trim() });
      if (/equipamento.*(nada|normal)|tudo normal/.test(t)) c.respondidos.equipamentos = true;
      if (/sem servico/.test(t)) c.observacoes = "Sem serviço hoje";
      if (/amanha/.test(t)) { if (/nada/.test(t)) c.respondidos.amanha = true; else c.amanha = bruto; }
      if (/sem foto/.test(t)) c.respondidos.fotos = true;
      if (/e so isso|pode fechar|sem servico/.test(t)) c.encerrar = true;
    }
    return c;
  }
  return {
    chamadas,
    extrair: async ({ mensagens }) => { chamadas.extrair++; return extrairTexto(mensagens.filter(m => !m.deRobo).map(m => m.texto || "")); },
    corrigir: async ({ rdo, correcao }) => {
      chamadas.corrigir++;
      const m = sa(correcao).match(/eram (\d+) serventes/);
      const ef = (rdo.efetivo || []).map(e => (m && /servente/i.test(e.funcao) ? { ...e, qtd: Number(m[1]) } : e));
      return { ...rdo, efetivo: ef };
    },
    responder: async ({ pergunta, rdos }) => { chamadas.responder++; return `Resposta para "${pergunta}" com ${rdos.length} RDO(s).`; }
  };
}

/** Relógio controlável (horário de Recife = UTC-3). */
export function relogio(isoLocal) {
  let t = new Date(isoLocal + "-03:00");
  return { agora: () => new Date(t), ir: isoLocalNovo => { t = new Date(isoLocalNovo + "-03:00"); }, passar: ms => { t = new Date(t.getTime() + ms); } };
}

let seq = 0;
export const msg = (de, tipo, extra = {}, rel) => ({ wamid: "wamid." + ++seq, de, tipo, texto: "", em: (rel ? rel.agora() : new Date()).toISOString(), ...extra });

export { conteudoRdo };
