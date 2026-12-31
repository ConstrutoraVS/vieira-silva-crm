// Vigia do CRM: confere se os dados estão entrando e se algo não fecha.
// Só LÊ o banco. Devolve contagens e o número das propostas: sem nome de cliente, telefone nem valor em reais.
import { dataLocal, horaLocal, somaDias, semAcento } from "./util.js";

const MAX = 10;
const dataOk = v => (/^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : "");
const paraData = t => {
  if (!t) return null;
  const d = typeof t.toDate === "function" ? t.toDate() : new Date(t.seconds ? t.seconds * 1000 : t);
  return Number.isNaN(d.getTime()) ? null : d;
};
const valorAtual = p => { const r = p.revisoes || []; return Number(r.length ? r[r.length - 1].valor : p.valor) || 0; };
// Mesmas regras do index.html (contratoFixo, partesTitulo): se mudar lá, mude aqui.
function contratoFixo(p) {
  const c = Number(p.srvValorContrato) || 0;
  if (!c || p.srvContratoManual) return c;
  return [p.valor, ...(p.revisoes || []).map(r => r.valor)].some(v => Math.abs((Number(v) || 0) - c) < 0.01) ? 0 : c;
}
function numeroDe(p) {
  if (p.numero) return String(p.numero);
  const m = String(p.titulo || "").match(/^\s*or[cç][a-z]*[\s._-]*(\d{1,4})[\s._/-]+(\d{4}|\d{2})(?!\d)/i);
  return m ? `${m[1].padStart(3, "0")}/${m[2].slice(-2)}` : "";
}

/** Último dia, antes de hoje, em que o robô devia ter chamado as obras. */
export function ultimoDiaUtil(hoje, config = {}) {
  const dias = config.diasSemana || [1, 2, 3, 4, 5], feriados = config.feriados || [];
  for (let i = 1; i <= 15; i++) {
    const d = somaDias(hoje, -i);
    if (dias.includes(new Date(d + "T12:00:00Z").getUTCDay()) && !feriados.includes(d)) return d;
  }
  return null;
}

/** dados = { propostas, clientes, obras, contatos, config, rdos, dias, entradas } → relatório */
export function conferir(dados, agora = new Date()) {
  const { propostas = [], clientes = [], obras = [], contatos = [], config = {}, rdos = [], dias = [], entradas = [] } = dados;
  const hoje = dataLocal(agora), ontemUtil = ultimoDiaUtil(hoje, config), achados = [];
  const acha = (codigo, grau, texto, itens) => { if (itens.length) achados.push({ codigo, grau, texto, quantos: itens.length, exemplos: [...new Set(itens.filter(Boolean))].slice(0, MAX) }); };
  const ref = p => numeroDe(p) || `sem número (${p.id})`;
  const vivas = propostas.filter(p => !p.arquivada || Number(p.etapa) === 6), ganhas = vivas.filter(p => Number(p.etapa) === 6);
  const obraPorId = new Map(obras.map(o => [o.id, o])), idsCliente = new Set(clientes.map(c => c.id));
  const reais = obras.filter(o => !o.demo && !o.guardada), andamento = reais.filter(o => o.situacao === "em_andamento");

  // ---- Comercial ----
  const vistos = new Map();
  for (const p of vivas) { const n = numeroDe(p); if (n) { const k = `${Number(p.ano) || 2026}|${n}`; vistos.set(k, [...(vistos.get(k) || []), n]); } }
  acha("numero_repetido", "atencao", "Número de proposta repetido no mesmo ano", [...vistos.values()].filter(v => v.length > 1).map(v => v[0]));
  acha("sem_cliente", "atencao", "Proposta sem ligação com o cadastro de clientes", vivas.filter(p => !p.clienteId || !idsCliente.has(p.clienteId)).map(ref));
  acha("sem_valor", "atencao", "Proposta enviada ou ganha sem valor", vivas.filter(p => [0, 4, 5, 6].includes(Number(p.etapa)) && !valorAtual(p) && !contratoFixo(p)).map(ref));
  acha("envio_atrasado", "atencao", "Orçamento com a data de envio vencida", vivas.filter(p => [1, 2, 3].includes(Number(p.etapa)) && dataOk(p.data) && p.data < hoje).map(ref));
  acha("sem_retorno", "lembrete", "Proposta enviada há mais de 15 dias, ainda sem resposta", vivas.filter(p => [0, 4, 5].includes(Number(p.etapa)) && dataOk(p.data) && p.data < somaDias(hoje, -15)).map(ref));
  const nomes = new Map();
  for (const c of clientes) { const k = `${semAcento(c.nome).replace(/\s+/g, " ")}|${semAcento(c.unidade)}`; nomes.set(k, (nomes.get(k) || 0) + 1); }
  acha("cliente_repetido", "atencao", "Cliente cadastrado mais de uma vez", [...nomes.values()].filter(n => n > 1).map(() => ""));

  // ---- Serviços e notas ----
  acha("ganha_sem_obra", "atencao", "Serviço iniciado sem obra cadastrada", ganhas.filter(p => p.srvStatus === "iniciado" && !p.obraId).map(ref));
  acha("obra_sumiu", "grave", "Proposta aponta para uma obra que não existe", vivas.filter(p => p.obraId && !obraPorId.has(p.obraId)).map(ref));
  acha("medido_acima", "grave", "Medido passou do valor do contrato", ganhas.filter(p => {
    const c = contratoFixo(p) || valorAtual(p), m = (p.srvMedicoes || []).reduce((s, x) => s + (Number(x.valor) || 0), 0); return c && m - c >= 0.01; }).map(ref));
  acha("contrato_diferente", "atencao", "Contrato diferente da proposta", ganhas.filter(p => { const c = contratoFixo(p), v = valorAtual(p); return c && v && Math.abs(c - v) >= 0.01; }).map(ref));
  const notas = ganhas.flatMap(p => (p.srvMedicoes || []).map(m => ({ p, m })));
  acha("nota_diferente", "grave", "Nota fiscal com valor diferente da medição", notas.filter(({ m }) => Number(m.nfValor) && Math.abs(Number(m.nfValor) - (Number(m.valor) || 0)) >= 0.01).map(({ p }) => ref(p)));
  acha("nota_vencida", "atencao", "Nota fiscal vencida e não paga", notas.filter(({ m }) => !["paga", "pendente", undefined, ""].includes(m.nfStatus) && (m.nfStatus === "atraso" || (dataOk(m.nfVencimento) && m.nfVencimento < hoje))).map(({ p }) => ref(p)));

  // ---- Obras, RDO e robô ----
  const encarregados = contatos.filter(c => c.ativo !== false && ["encarregado", "ambos"].includes(c.papel));
  const comEncarregado = new Set(encarregados.flatMap(c => c.obras || []));
  acha("obra_sem_encarregado", "atencao", "Obra em andamento sem encarregado no robô", andamento.filter(o => !comEncarregado.has(o.id)).map(o => o.id));
  const cobraveis = andamento.filter(o => comEncarregado.has(o.id) && ontemUtil && (!dataOk(o.inicioPrev) || o.inicioPrev <= ontemUtil));
  const roboLigado = config.ativo !== false;
  if (ontemUtil) {
    acha("rdo_faltando", "atencao", `Obra sem RDO em ${ontemUtil}`, cobraveis.filter(o => !rdos.some(r => r.obraId === o.id && r.data === ontemUtil && ["enviado", "aprovado"].includes(r.status))).map(o => o.id));
    // Se nenhuma obra pendente foi chamada, o agendamento das 15h não rodou (ou falhou por inteiro).
    const feitas = o => rdos.some(r => r.obraId === o.id && r.data === ontemUtil), chamada = o => dias.some(d => d.obraId === o.id && d.data === ontemUtil && (d.chamadoEm || d.lembreteEm));
    if (roboLigado && cobraveis.length && !cobraveis.some(o => chamada(o) || feitas(o))) acha("robo_nao_chamou", "grave", `O robô não chamou nenhuma obra em ${ontemUtil}`, cobraveis.map(o => o.id));
  }
  acha("rdo_sem_aprovar", "atencao", "RDO enviado há mais de 2 dias, sem aprovação", rdos.filter(r => r.status === "enviado" && r.data < somaDias(hoje, -2)).map(r => `${r.obraId} ${r.data}`));
  acha("mensagem_com_erro", "grave", "Mensagem do WhatsApp que o robô não conseguiu registrar", entradas.filter(e => e.erro).map(e => String(e.recebidaEm || "").slice(0, 10)));
  acha("mensagem_parada", "grave", "Mensagem do WhatsApp parada na fila", entradas.filter(e => !e.erro && !e.processadaEm && paraData(e.recebidaEm) && agora - paraData(e.recebidaEm) > 10 * 60e3).map(e => String(e.recebidaEm).slice(0, 10)));
  acha("boas_vindas_falhou", "atencao", "Contato que não recebeu a apresentação do robô", contatos.filter(c => c.ativo !== false && c.boasVindasErro).map(() => ""));

  const ultima = (lista, campo) => { const ds = lista.map(x => paraData(x[campo])).filter(Boolean).sort((a, b) => b - a); return ds.length ? dataLocal(ds[0]) : null; };
  const grau = g => achados.filter(a => a.grau === g).length;
  return {
    situacao: grau("grave") ? "grave" : grau("atencao") ? "atencao" : "ok",
    em: agora.toISOString(), hoje, diaConferido: ontemUtil, diaSemana: horaLocal(agora).diaSemana,
    entrada: {
      propostas: propostas.length, ultimaProposta: ultima(propostas, "criadoEm"), propostasEm7Dias: propostas.filter(p => { const d = paraData(p.criadoEm); return d && agora - d <= 7 * 864e5; }).length,
      clientes: clientes.length, obrasEmAndamento: andamento.length, obrasCobradas: cobraveis.length,
      rdosEm7Dias: rdos.filter(r => r.data >= somaDias(hoje, -7) && r.status !== "cancelado").length, ultimoRdo: rdos.map(r => r.data).sort().at(-1) || null,
      roboLigado, encarregados: encarregados.length, mensagensEm3Dias: entradas.length
    },
    achados
  };
}

/** Lê só o necessário do Firestore. */
export async function lerParaConferir(fs, agora = new Date()) {
  const hoje = dataLocal(agora), tudo = async n => (await fs.collection(n).get()).docs.map(d => ({ id: d.id, ...d.data() }));
  const [propostas, clientes, obras, contatos, cfg] = await Promise.all([tudo("propostas"), tudo("clientes"), tudo("obras"), tudo("robo_contatos"), fs.collection("robo_config").doc("geral").get()]);
  const config = cfg.exists ? cfg.data() : {}, dia = ultimoDiaUtil(hoje, config);
  const desde = somaDias(hoje, -30), vivas = obras.filter(o => !o.demo && !o.guardada && o.situacao === "em_andamento");
  // select: não carrega fotos nem textos do diário
  const rdos = (await Promise.all(vivas.map(async o => (await fs.collection("obras").doc(o.id).collection("rdos").where("data", ">=", desde).select("data", "status").get()).docs.map(d => ({ obraId: o.id, ...d.data() }))))).flat();
  const dias = dia ? (await fs.collection("robo_dias").where("data", "==", dia).select("data", "obraId", "chamadoEm", "lembreteEm").get()).docs.map(d => d.data()) : [];
  const entradas = (await fs.collection("robo_entrada").where("recebidaEm", ">=", new Date(agora - 3 * 864e5).toISOString()).select("recebidaEm", "processadaEm", "erro").get()).docs.map(d => d.data());
  return { propostas, clientes, obras, contatos, config, rdos, dias, entradas };
}
