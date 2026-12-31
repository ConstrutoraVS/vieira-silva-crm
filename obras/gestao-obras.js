/* =====================================================================
   Gestão e Acompanhamento de Obras — Construtora Vieira & Silva
   ---------------------------------------------------------------------
   Carregado pelo index.html (import dinâmico). Usa o mesmo app Firebase,
   o mesmo login e as mesmas telas/estilos do CRM.

   Firestore (tudo debaixo de obras/<obra>):
     obras/<obra>                cadastro, situação, membros {uid: papel}
     obras/<obra>/itens/<id>     EAP: etapa | subetapa | tarefa
     obras/<obra>/codigos/<cód>  trava de código único por obra
     obras/<obra>/lancamentos    produção lançada (somente inclusão, id fixo)
     obras/<obra>/rdos/<data>    Relatório Diário de Obra (um por dia)
     obras/<obra>/arquivos/<id>  fotos comprimidas e anexos pequenos
     obras/<obra>/historico      auditoria (somente inclusão)
     obras/<obra>/serie          eventos de avanço para a curva de evolução
     robo_config/equipamentos    máquinas e equipamentos da empresa (só administrador)
     obras/<obra>/el, cfg        mapa de andamento (páginas antigas, inalteradas)
   As garantias de servidor estão em firestore.rules (raiz do repositório).
   ===================================================================== */
import {
  collection, doc, getDoc, getDocs, setDoc, updateDoc, onSnapshot, query, where,
  serverTimestamp, writeBatch, runTransaction
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { sugerirTarefa, palavras } from "./casar-tarefas.js";

const LIB = {
  xlsx: "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js",
  jspdf: "https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js",
  autotable: "https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.4/dist/jspdf.plugin.autotable.min.js"
};

// ---------------------------------------------------------------------
// Constantes de domínio
// ---------------------------------------------------------------------
export const SITUACOES_OBRA = {
  nao_iniciada: "Não iniciada", em_andamento: "Em andamento", paralisada: "Paralisada", concluida: "Concluída"
};
export const SITUACOES_TAREFA = { nao_iniciada: "Não iniciada", em_andamento: "Em andamento", concluida: "Concluída" };
const PAPEIS = { admin: "Administrador", gestor: "Gestor", colaborador: "Colaborador", consulta: "Consulta" };
const TIPOS = { etapa: "Etapa", subetapa: "Subetapa", tarefa: "Tarefa" };
const UNIDADES = ["m²", "m³", "m", "kg", "t", "un", "vb", "h", "L", "pç", "cj", "pt"];
const CLIMA = ["Bom", "Nublado", "Chuva fraca", "Chuva forte", "Impraticável"];
const CONDICAO = { praticavel: "Praticável", parcial: "Parcialmente praticável", impraticavel: "Impraticável" };
const FUNCOES = ["Mestre de obras", "Encarregado", "Pedreiro", "Servente", "Carpinteiro", "Armador", "Eletricista", "Encanador", "Pintor", "Gesseiro", "Azulejista"];
const STATUS_RDO = { rascunho: "Rascunho", enviado: "Enviado", aprovado: "Aprovado", cancelado: "Cancelado" };
const LOTE_IMPORT = 10;     // itens por gravação (limite de consultas das regras do Firestore)
const MAX_ATIV_RDO = 100;   // atividades vinculadas por RDO (limite de 500 gravações por transação)

// ---------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------
export const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = n => String(n).padStart(2, "0");
export const hojeISO = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const somaDias = (iso, n) => { const [y, m, d] = iso.split("-").map(Number); return hojeISO(new Date(y, m - 1, d + n)); };
export const fmtData = iso => { if (!iso) return "—"; const [y, m, d] = String(iso).slice(0, 10).split("-"); return d ? `${d}/${m}/${y}` : "—"; };
const tsData = ts => { const d = ts && (ts.toDate ? ts.toDate() : (ts instanceof Date ? ts : null)); return d ? d : null; };
const fmtDataHora = ts => { const d = tsData(ts) || (typeof ts === "string" ? new Date(ts) : null); return d && !isNaN(d) ? `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}` : "—"; };
const NF = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 });
const NF1 = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 0, maximumFractionDigits: 1 });
const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
export const fmtNum = n => (n == null || n === "" || isNaN(n)) ? "—" : NF.format(n);
export const fmtPct = n => (n == null || isNaN(n)) ? "—" : NF1.format(n) + "%";
export const arred = x => Math.round(Number(x) * 1e6) / 1e6;
/** "1.234,5" | "1234.5" | "12,5" → número; vazio → null; inválido → NaN */
export function parseNum(v) {
  if (v == null) return null;
  if (typeof v === "number") return v;
  let s = String(v).trim().replace(/\s/g, "");
  if (!s) return null;
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  return /^-?\d*\.?\d+$/.test(s) ? Number(s) : NaN;
}
/** Código EAP normalizado e a chave do documento de trava. */
export const normCodigo = c => String(c ?? "").trim().replace(/\s+/g, " ").toUpperCase();
export function validaCodigo(c) {
  const n = normCodigo(c);
  if (!n) return "Informe o código.";
  if (n.length > 40) return "Código muito longo (máx. 40 caracteres).";
  if (n.includes("/")) return "O código não pode conter “/”.";
  if (/^\.+$/.test(n) || /^__.*__$/.test(n)) return "Código inválido.";
  return "";
}
export const codigoKey = c => normCodigo(c);
/** Compara códigos tipo 1.2.10 de forma natural. */
export const cmpCodigo = (a, b) => String(a).localeCompare(String(b), "pt-BR", { numeric: true, sensitivity: "base" });
const slug = s => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "obra";

// ---------------------------------------------------------------------
// Cálculos (puros — testados separadamente)
// ---------------------------------------------------------------------
/**
 * Avanço de uma tarefa.
 *  - manual: percentual informado (0–100).
 *  - produção: executado ÷ previsto × 100. Previsto 0 → avanço indefinido (sinalizado).
 *    Acima de 100% é sinalizado; o avanço "considerado" para situação e consolidação fica em 100,
 *    mas a quantidade e o percentual reais continuam visíveis.
 */
export function calcAvanco(it) {
  if (!it || it.tipo !== "tarefa") return null;
  if ((it.modo || "manual") === "producao") {
    const prev = Number(it.qtdPrevista) || 0, exe = Number(it.qtdExecutada) || 0;
    if (prev <= 0) return { avanco: exe > 0 ? null : 0, real: null, acima: false, semPrevisto: true, exe, prev };
    const real = exe / prev * 100;
    return { avanco: Math.max(0, Math.min(100, real)), real, acima: exe > prev + 1e-9, semPrevisto: false, exe, prev };
  }
  const p = Math.max(0, Math.min(100, Number(it.percentual) || 0));
  return { avanco: p, real: p, acima: false, semPrevisto: false };
}
export function situacaoPorAvanco(av, exeSemPrevisto) {
  if (av == null) return exeSemPrevisto ? "em_andamento" : "nao_iniciada";
  if (av >= 100 - 1e-9) return "concluida";
  if (av > 0) return "em_andamento";
  return "nao_iniciada";
}
export const atrasada = (fimPrev, av, hoje = hojeISO()) => !!fimPrev && fimPrev < hoje && !(av >= 100 - 1e-9);
/** Consolida um conjunto de tarefas já derivadas. */
export function consolidar(tarefas) {
  const r = { total: tarefas.length, nao_iniciada: 0, em_andamento: 0, concluida: 0, atrasadas: 0, semPeso: 0, semPrevisto: 0,
    pctConcluidas: null, mediaSimples: null, ponderado: null, somaPesos: 0 };
  if (!tarefas.length) return r;
  let soma = 0, sp = 0, spa = 0;
  for (const t of tarefas) {
    r[t.situacao]++;
    if (t.atrasada) r.atrasadas++;
    if (t.calc.semPrevisto) r.semPrevisto++;
    const av = t.calc.avanco ?? 0;
    soma += av;
    const p = Number(t.peso);
    if (t.peso == null || t.peso === "" || !(p > 0)) r.semPeso++; else { sp += p; spa += p * av; }
  }
  r.pctConcluidas = r.concluida / r.total * 100;
  r.mediaSimples = soma / r.total;
  r.somaPesos = sp;
  r.ponderado = r.semPeso === 0 && sp > 0 ? spa / sp : null;
  return r;
}
/** Monta a árvore e os valores derivados. Rápido para milhares de itens (O(n log n)). */
export function derivar(lista, hoje = hojeISO()) {
  const porId = new Map(), filhos = new Map();
  for (const it of lista) { porId.set(it.id, it); }
  for (const it of lista) {
    const k = it.paiId && porId.has(it.paiId) ? it.paiId : "";
    if (!filhos.has(k)) filhos.set(k, []);
    filhos.get(k).push(it);
  }
  for (const arr of filhos.values()) arr.sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0) || cmpCodigo(a.codigo, b.codigo));
  const der = new Map();
  const visit = (it, nivel, etapaId) => {
    const ch = filhos.get(it.id) || [];
    const d = { ...it, nivel, etapaId: it.tipo === "etapa" ? it.id : etapaId, filhos: ch.map(c => c.id) };
    der.set(it.id, d);
    if (it.tipo === "tarefa") {
      d.calc = calcAvanco(it);
      d.situacao = situacaoPorAvanco(d.calc.avanco, d.calc.semPrevisto && d.calc.exe > 0);
      d.atrasada = atrasada(it.fimPrev, d.calc.avanco, hoje);
      d.tarefas = [d];
    } else {
      d.tarefas = [];
    }
    for (const c of ch) { const dc = visit(c, nivel + 1, d.etapaId); d.tarefas.push(...dc.tarefas); }
    if (it.tipo !== "tarefa") {
      d.cons = consolidar(d.tarefas);
      const av = d.cons.ponderado ?? d.cons.mediaSimples;
      d.situacao = d.cons.total ? situacaoPorAvanco(av) : "nao_iniciada";
      d.atrasada = d.cons.atrasadas > 0;
      d.inicioCalc = it.inicioPrev || minData(d.tarefas.map(t => t.inicioPrev));
      d.fimCalc = it.fimPrev || maxData(d.tarefas.map(t => t.fimPrev));
    }
    return d;
  };
  const raiz = (filhos.get("") || []).map(it => visit(it, 0, null).id);
  const tarefas = [...der.values()].filter(d => d.tipo === "tarefa");
  return { der, raiz, tarefas, cons: consolidar(tarefas) };
}
const minData = arr => arr.filter(Boolean).sort()[0] || null;
const maxData = arr => arr.filter(Boolean).sort().slice(-1)[0] || null;

/** Papel do usuário numa obra a partir do perfil global e dos membros da obra. */
export function papelNaObra(obra, uid, perfilGlobal) {
  if (perfilGlobal === "admin") return "admin";
  if (!obra) return "";
  if (obra.legado || !obra.membros) return perfilGlobal === "operador" ? "colaborador" : perfilGlobal === "visualizador" ? "consulta" : "";
  const m = obra.membros[uid] || "";
  if (perfilGlobal === "visualizador") return m ? "consulta" : "";
  if (perfilGlobal === "operador") return m;
  return "";
}
export const capacidades = papel => ({
  ver: !!papel, registrar: ["admin", "gestor", "colaborador"].includes(papel),
  gerir: ["admin", "gestor"].includes(papel), admin: papel === "admin"
});

// ---------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------
let C = null;                 // contexto vindo do index.html
const S = {
  obras: [], guardadas: [], clientes: null, cadastro: [], unsubCad: null, obrasJson: [], usuarios: [], unsubObras: null, unsubUsuarios: null,
  obraId: null, unsubItens: null, unsubRdos: null, itens: [], itensProntos: false, rdos: [], modelo: null,
  aba: null, rota: [], sub: [], modoHub: null,
  ui: { busca: "", situacao: "", resp: "", etapa: "", prazo: "", soEtapas: false, ocultarConcluidas: false, abertos: new Set(), limite: 600, inicializado: null },
  rdoEd: null,
  cli: null, eq: false, equip: [], unsubEquip: null, hub: { chave: null, unsub: [], por: new Map() }
};
const $ = id => document.getElementById(id);
const toast = m => C.showToast(m);
const uid = () => C.auth.currentUser && C.auth.currentUser.uid;
const nomeUsuario = id => { const u = S.usuarios.find(x => x.id === id); return u ? (u.nome || u.email || "") : ""; };
const meuNome = () => nomeUsuario(uid()) || (C.auth.currentUser && C.auth.currentUser.email) || "";
const obraAtual = () => S.obras.find(o => o.id === S.obraId) || null;
const papelAtual = () => papelNaObra(obraAtual(), uid(), C.perfil());
const pode = () => capacidades(papelAtual());
const R = (...p) => doc(C.db, "obras", S.obraId, ...p);
const COL = nome => collection(C.db, "obras", S.obraId, nome);
const erroMsg = e => e && e.code === "permission-denied" ? "Sem permissão para esta ação." : (e && e.message) || String(e);

// ---------------------------------------------------------------------
// Inicialização e rotas
// ---------------------------------------------------------------------
export function iniciarGestaoObras(ctx) {
  C = ctx;
  injetarCss();
  garantirModal();
  return { rotear, parar };
}

function parar() {
  _assinado = null;
  // ao sair, descarrega o mapa (o iframe guarda a sessão de quem estava logado)
  const corpo = $("obra-corpo"); if (corpo) { corpo.innerHTML = ""; corpo.dataset.mapa = ""; }
  [S.unsubObras, S.unsubUsuarios, S.unsubItens, S.unsubRdos, S.unsubEquip, S.unsubCad].forEach(u => u && u());
  soltarHub();
  Object.assign(S, { equip: [], unsubEquip: null, cadastro: [], unsubCad: null, obras: [], usuarios: [], unsubObras: null, unsubUsuarios: null, obraId: null, unsubItens: null, unsubRdos: null, itens: [], rdos: [], modelo: null });
}

let _assinado = null;
async function assinarGeral() {
  if (_assinado === uid()) return;
  parar();
  _assinado = uid();
  try { const r = await fetch("obras/obras.json", { cache: "no-cache" }); S.obrasJson = r.ok ? await r.json() : []; } catch (e) { S.obrasJson = []; }
  // Obras do obras.json: só aparecem como "legadas" se ainda NÃO foram cadastradas no banco.
  // Se já foram e o usuário não está na equipe, a leitura é negada → a obra some da lista dele.
  if (C.perfil() !== "admin") {
    const chec = await Promise.all(S.obrasJson.map(async j => {
      try { const d = await getDoc(doc(C.db, "obras", j.id)); return (!d.exists() || !d.data().membros) ? j : null; } catch (e) { return null; }
    }));
    S.obrasJson = chec.filter(Boolean);
  }
  S.unsubUsuarios = onSnapshot(collection(C.db, "usuarios"), snap => {
    S.usuarios = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => String(a.nome || a.email).localeCompare(String(b.nome || b.email), "pt-BR"));
  }, e => console.warn("usuarios", e));
  if (C.perfil() === "admin") S.unsubEquip = onSnapshot(refEquip(), d => { S.equip = d.exists() ? d.data().lista || [] : []; if (S.modoHub === "rdo" && !S.obraId) desenhar(); }, e => console.warn("equipamentos", e));
  await new Promise(res => {
    const q = C.perfil() === "admin" ? collection(C.db, "obras") : query(collection(C.db, "obras"), where("membrosUids", "array-contains", uid()));
    let primeira = true;
    S.unsubObras = onSnapshot(q, snap => {
      const fs = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(o => o.nome);
      // Obras do obras.json ainda não cadastradas no banco continuam aparecendo (só o mapa).
      S.guardadas = fs.filter(o => o.guardada);
      const leg = S.obrasJson.filter(j => !fs.some(o => o.id === j.id)).map(j => ({ ...j, legado: true, situacao: mapSituacaoLegado(j.status) }));
      S.obras = [...fs.filter(o => !o.guardada).map(o => { const j = S.obrasJson.find(x => x.id === o.id); return { ...o, blocos: mesclarBlocos(o.blocos, j && j.blocos) }; }), ...leg]
        .sort((a, b) => (a.demo ? 1 : 0) - (b.demo ? 1 : 0) || String(a.nome).localeCompare(String(b.nome), "pt-BR"));
      // obra aberta antes de aparecer na lista (recém-criada ou recém-cadastrada): assina agora
      const oa = obraAtual();
      if (S.obraId && oa && !oa.legado && !S.unsubItens) abrirObra(S.obraId);
      if (primeira) { primeira = false; res(); } else rerender();
    }, e => {
      console.error("obras", e);
      S.obras = S.obrasJson.map(j => ({ ...j, legado: true, situacao: mapSituacaoLegado(j.status) }));
      if (primeira) { primeira = false; res(); } else rerender();
    });
  });
  // Cadastro de Clientes do Comercial: quem ainda não tem obra também aparece aqui e no RDO
  if (C.perfil() === "admin") S.unsubCad = onSnapshot(collection(C.db, "clientes"), snap => {
    S.cadastro = snap.docs.map(d => ({ nome: d.data().nome, unidade: d.data().unidade }));
    if (!S.obraId) rerender();
  }, e => console.warn("clientes", e));
}
const mapSituacaoLegado = s => ({ "em andamento": "em_andamento", "concluída": "concluida", "paralisada": "paralisada" }[String(s || "").toLowerCase()] || "em_andamento");

function rerender() { if (S.rota) desenhar(); }

/** partes = segmentos depois de #acompanhamento (ou #rdo). */
async function rotear(partes, modo) {
  // o RDO mora só no módulo RDO; endereço antigo leva para lá
  if (!modo && partes[1] === "rdo") { location.replace("#rdo/" + partes.join("/")); return; }
  S.modoHub = modo || null;
  await assinarGeral();
  // #rdo/robo: o robô abre por cima da lista de clientes
  const robo = modo === "rdo" && partes[0] === "robo";
  if (robo) { history.replaceState(null, "", "#rdo"); partes = []; }
  let [obraId, aba, ...resto] = partes;
  // no RDO: #rdo (clientes) · #rdo/equipamentos · #rdo/~<cliente> · #rdo/<obra>/rdo/<data>
  S.eq = modo === "rdo" && obraId === "equipamentos";
  S.cli = modo === "rdo" && String(obraId || "").startsWith("~") ? obraId.slice(1) : null;
  if (S.eq || S.cli) obraId = null;
  S.rota = partes;
  if (obraId && obraId !== S.obraId) abrirObra(obraId);
  if (!obraId) fecharObra();
  S.aba = modo === "rdo" ? "rdo" : aba === "cronograma" ? "tarefas" : (aba || "painel");
  S.sub = resto;
  const o = obraAtual();
  if (modo === "rdo" && o && !o.legado && !resto[0]) { S.ui.rdoObra = o.id; location.replace("#rdo/~" + slugCliente(clienteDaObra(o))); return; }
  desenhar();
  if (robo) roboWhatsapp();
}

function abrirObra(id) {
  const aba = S.aba;
  fecharObra();
  S.obraId = id; S.aba = aba;
  const o = obraAtual();
  if (!o || o.legado) return;
  S.itensProntos = false;
  S.unsubItens = onSnapshot(COL("itens"), snap => {
    S.itens = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    S.itensProntos = true;
    S.modelo = derivar(S.itens);
    if (S.ui.inicializado !== id) { S.ui.inicializado = id; S.ui.abertos = new Set(S.modelo.raiz); S.ui.cronAbertos = null; S.ui.cronFiltro = ""; S.ui.cronEd = null; }
    if (S.aba === "rdo" && S.rdoEd) desenharRdoEditor();
    else if (S.aba === "tarefas" || S.aba === "painel" || document.querySelector("#obra-corpo .go-carregando")) desenhar();
  }, e => { console.error("itens", e); S.itensProntos = true; desenharErro(e); });
  S.unsubRdos = onSnapshot(COL("rdos"), snap => {
    S.rdos = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => b.data.localeCompare(a.data));
    if (S.aba === "painel") desenhar();
    else if (S.aba === "rdo" && S.sub[0] && !(S.rdoEd && S.rdoEd.dirty)) abrirRdoEditor(S.sub[0]);
  }, e => console.error("rdos", e));
}
function fecharObra() {
  S.unsubItens && S.unsubItens(); S.unsubRdos && S.unsubRdos();
  Object.assign(S, { obraId: null, unsubItens: null, unsubRdos: null, itens: [], rdos: [], modelo: null, itensProntos: false, rdoEd: null });
}

function desenharErro(e) {
  const c = $("obra-corpo");
  if (c) c.innerHTML = `<div class="obra-vazio"><div class="obra-vazio-ic">⚠️</div><h3>Não foi possível ler os dados da obra</h3><p>Motivo: ${esc(e && (e.code || e.message) || e)}. Se for “permission-denied”, confira se você é membro da obra e se as regras do Firestore foram publicadas.</p></div>`;
}

const raizHub = () => S.modoHub === "rdo" ? "#rdo" : "#acompanhamento";
function desenhar() {
  const rdo = S.modoHub === "rdo";
  document.querySelector("#obras-app .obra-voltar").setAttribute("href", raizHub());
  const lista = $("obras-lista"), det = $("obra-detalhe");
  const o = obraAtual();
  if (!S.obraId || !o) {
    det.style.display = "none"; lista.style.display = "block";
    if (S.obraId && !o) { lista.innerHTML = `<div class="obra-vazio"><h3>Obra não encontrada ou sem acesso</h3><p><a href="${raizHub()}">Voltar para a lista de obras</a></p></div>`; return; }
    if (rdo) renderRdoHub(); else renderListaObras();
    return;
  }
  soltarHub();
  lista.style.display = "none"; det.style.display = "block";
  const p = papelAtual();
  $("obra-titulo").innerHTML = `${esc(o.nome)} ${o.demo ? '<span class="go-demo">DEMONSTRAÇÃO · dados fictícios</span>' : ""}`;
  $("obra-sub").innerHTML = [o.endereco && esc(o.endereco), `<span class="go-sit s-${o.situacao}">${esc(SITUACOES_OBRA[o.situacao] || "")}</span>`,
    p && `<span class="go-papel">Seu papel: ${esc(PAPEIS[p])}</span>`].filter(Boolean).join(" · ");
  const base = raizHub() + "/" + encodeURIComponent(o.id);
  const blocos = (o.blocos || []).filter(b => b.pagina);
  const abas = o.legado
    ? [["mapa", "Mapa de andamento"]]
    : [["painel", "Painel"], ["tarefas", "Cronograma"], ["mapa", "Mapa"], ...(pode().admin ? [["cadastro", "Cadastro e acesso"]] : [])];
  if (o.legado && !rdo && S.aba !== "mapa") S.aba = "mapa";
  document.querySelector("#obra-detalhe .obra-head").style.display = rdo && !o.legado ? "none" : "";
  $("obra-tabs").style.display = rdo ? "none" : "";
  $("obra-tabs").innerHTML = abas.map(([k, t]) => `<a class="tab ${S.aba === k ? "active" : ""}" href="${base}/${k}${k === "mapa" && blocos[0] ? "/" + (S.sub[0] && S.aba === "mapa" ? S.sub[0] : blocos[0].id) : ""}">${t}</a>`).join("");
  const corpo = $("obra-corpo");
  if (S.aba !== "mapa") corpo.dataset.mapa = "";
  if (rdo && o.legado) { corpo.innerHTML = `<div class="obra-vazio"><h3>Esta obra ainda não tem RDO</h3><p>Primeiro ela precisa ser cadastrada em Gestão de Obras.</p></div>`; return; }
  if (S.aba === "mapa") return renderMapa(o, S.sub[0]);
  if (S.aba === "cadastro") return pode().admin ? renderCadastro() : (corpo.innerHTML = `<div class="obra-vazio"><h3>Somente administradores</h3></div>`);
  if (!S.itensProntos) { corpo.innerHTML = `<div class="go-carregando">Carregando…</div>`; return; }
  if (S.aba === "painel") return renderPainel();
  if (S.aba === "tarefas") return renderTarefas();
  if (S.aba === "rdo") return abrirRdoEditor(S.sub[0]);
  if (S.aba === "cadastro") return pode().admin ? renderCadastro() : (corpo.innerHTML = `<div class="obra-vazio"><h3>Somente administradores</h3></div>`);
  corpo.innerHTML = "";
}

// ---------------------------------------------------------------------
// Lista de obras
// ---------------------------------------------------------------------
/** Nome do cliente da obra: o informado no cadastro ou o que veio do orçamento. */
const clienteDaObra = o => String(o.cliente || (o.origemOrcamento && o.origemOrcamento.cliente) || "").trim();
/** Endereço do cliente no RDO; junta grafias diferentes do mesmo nome. */
const slugCliente = nome => nome ? slug(nome) : "sem-cliente";
/** Clientes com obra que ainda não terminou. Puro — testado separadamente. */
export function clientesAtivos(obras) {
  const m = new Map(), sem = [];
  for (const o of obras) {
    if (o.demo || o.situacao === "concluida") continue;
    const nome = clienteDaObra(o);
    if (!nome) { sem.push(o); continue; }
    const k = slugCliente(nome);
    if (!m.has(k)) m.set(k, { nome, obras: [] });
    m.get(k).obras.push(o);
  }
  return { clientes: [...m.values()].sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR")), sem };
}
/** Clientes do Comercial sem obra aberta, um por nome, com as unidades juntas. Puro — testado separadamente. */
export function clientesSemObra(cadastro, obras) {
  const ativos = new Set(clientesAtivos(obras).clientes.map(c => slugCliente(c.nome))), m = new Map();
  for (const c of cadastro) {
    const nome = String(c.nome || "").trim(), k = slugCliente(nome), un = String(c.unidade || "").trim();
    if (!nome || ativos.has(k)) continue;
    if (!m.has(k)) m.set(k, { chave: k, nome, unidades: [] });
    if (un && !m.get(k).unidades.includes(un)) m.get(k).unidades.push(un);
  }
  return [...m.values()].sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
}
const botaoObraDo = (nome, classe = "btn-sm") => `<button type="button" class="${classe}" data-cli="${esc(nome)}" aria-label="Cadastrar obra de ${esc(nome)}" onclick="GO.novaObra(this.dataset.cli)">+ Obra</button>`;
/** Bloco dos clientes sem obra aberta (Gestão de Obras e RDO). */
const blocoSemObra = l => l.length ? `<section class="ob-sec" id="ob-semobra"><h3>Clientes sem obra aberta <span>${l.length}</span></h3><div class="ob-so">${l.map(c => `<div><p><b>${esc(c.nome)}</b>${c.unidades.length ? `<small>${esc(c.unidades.join(", "))}</small>` : ""}</p>${botaoObraDo(c.nome)}</div>`).join("")}</div></section>` : "";
function renderListaObras() {
  const el = $("obras-lista");
  const admin = C.perfil() === "admin";
  const obras = S.obras;
  const legadas = S.obras.filter(o => o.legado);
  const de = s => obras.filter(o => o.situacao === s);
  const andamento = de("em_andamento"), iniciar = de("nao_iniciada").sort((a, b) => String(a.inicioPrev || "9").localeCompare(String(b.inicioPrev || "9"))), paradas = de("paralisada"), prontas = de("concluida");
  const grade = l => `<div class="obras-grid">${l.map(cardObra).join("")}</div>`;
  const bloco = (id, t, l, vazio = "") => l.length || vazio ? `<section class="ob-sec" id="${id}"><h3>${t} <span>${l.length}</span></h3>${l.length ? grade(l) : `<p class="ob-nada">${vazio}</p>`}</section>` : "";
  const recolhido = (t, l) => l.length ? `<details class="go-mais ob-sec"><summary>${t} <span>${l.length}</span></summary>${grade(l)}</details>` : "";
  const vazio = `<div class="obra-vazio"><div class="obra-vazio-ic">🏗️</div><h3>Nenhuma obra ${admin ? "cadastrada" : "liberada para você"}</h3><p>${admin ? "Cadastre a primeira em Gestão de Obras." : "Peça a um administrador para incluir seu usuário na equipe da obra."}</p></div>`;
  const { clientes, sem } = clientesAtivos(obras), semObra = admin ? clientesSemObra(S.cadastro, obras) : [];
  const quadro = (n, t, id) => `<button class="ob-q" onclick="document.getElementById('${id}').scrollIntoView({behavior:'smooth',block:'start'})"><b>${n}</b><span>${t}</span></button>`;
  el.innerHTML = `
    <div class="obras-intro go-intro"><div><h2>Gestão de Obras</h2></div>
      ${admin ? `<div class="go-acoes"><button class="btn-export" onclick="GO.criarDemo()">Criar obra de demonstração</button><button class="btn-new" onclick="GO.novaObra()">+ Nova obra</button></div>` : ""}
    </div>
    ${admin && legadas.length ? `<div class="migr-banner"><div><b>Cadastrar ${legadas.length === 1 ? "a obra" : "as obras"} do sistema anterior</b>
      <span>${esc(legadas.map(o => o.nome).join(", "))} ainda ${legadas.length === 1 ? "está" : "estão"} só no arquivo obras.json. Ao cadastrar, nada do mapa é apagado — você define quem acessa e libera Painel, Tarefas e RDO.</span></div>
      <button class="btn-migr" onclick="GO.migrarLegadas()">Cadastrar agora</button></div>` : ""}
    ${obras.length ? `<div class="ob-qs">${quadro(andamento.filter(o => !o.demo).length, andamento.filter(o => !o.demo).length === 1 ? "obra em andamento" : "obras em andamento", "ob-and")}${quadro(iniciar.length, "a iniciar", "ob-ini-l")}${admin ? quadro(clientes.length, clientes.length === 1 ? "cliente ativo" : "clientes ativos", "ob-cli") : ""}</div>
      ${bloco("ob-and", "Em andamento", andamento, "Nenhuma obra em andamento.")}
      ${bloco("ob-ini-l", "A iniciar", iniciar, "Nenhuma obra esperando para começar.")}
      ${bloco("ob-par", "Paralisadas", paradas)}
      ${admin ? `<section class="ob-sec" id="ob-cli"><h3>Clientes ativos <span>${clientes.length}</span></h3>
        ${clientes.length ? `<div class="obras-grid">${clientes.map(c => `<div class="ob-cl"><div class="ob-cl-n"><i aria-hidden="true">${esc(c.nome.charAt(0).toUpperCase())}</i><b>${esc(c.nome)}</b>${botaoObraDo(c.nome)}</div>${c.obras.map(o => `<a href="#acompanhamento/${encodeURIComponent(o.id)}"><span>${esc(o.nome)}</span><span class="go-sit s-${o.situacao}">${esc(SITUACOES_OBRA[o.situacao] || "")}</span></a>`).join("")}</div>`).join("")}</div>` : sem.length ? "" : `<p class="ob-nada">Nenhum cliente com obra aberta.</p>`}
        ${sem.length ? `<p class="ob-nada">Falta informar o cliente de ${sem.map(o => o.legado ? esc(o.nome) : `<a href="#acompanhamento/${encodeURIComponent(o.id)}/cadastro">${esc(o.nome)}</a>`).join(", ")}.</p>` : ""}</section>` : ""}
      ${blocoSemObra(semObra)}
      ${recolhido("Concluídas", prontas)}` : vazio + blocoSemObra(semObra)}
    ${admin && S.guardadas.length ? `<details class="go-mais go-guard"><summary>Fora da lista <span>${S.guardadas.length}</span></summary>${S.guardadas.map(o => `<div class="go-membro"><div><b>${esc(o.nome)}</b><span>${o.origemOrcamento && o.origemOrcamento.proposta ? `Orçamento ${esc(o.origemOrcamento.proposta)} · ` : ""}o cadastro está guardado</span></div><button class="btn-export" onclick="GO.trazerObra('${esc(o.id)}')">Trazer de volta</button></div>`).join("")}</details>` : ""}`;
}
function cardObra(o) {
  const p = papelNaObra(o, uid(), C.perfil()), cli = C.perfil() === "admin" ? clienteDaObra(o) : "";
  return `<a class="obra-card ${o.demo ? "go-card-demo" : ""}" href="${raizHub()}/${encodeURIComponent(o.id)}">
    <div class="obra-card-top">${o.demo ? '<span class="go-demo">DEMO</span>' : ""}<span class="go-sit s-${o.situacao}">${esc(SITUACOES_OBRA[o.situacao] || "")}</span></div>
    <div class="obra-nome">${esc(o.nome)}</div>
    <div class="obra-end">${esc(o.endereco || "")}</div>
    <dl class="obra-meta">
      ${cli ? `<dt>Cliente</dt><dd>${esc(cli)}</dd>` : ""}
      <dt>Responsável</dt><dd>${esc(o.responsavelNome || nomeUsuario(o.responsavelUid) || "—")}</dd>
      <dt>Previsto</dt><dd>${o.inicioPrev || o.fimPrev ? `${fmtData(o.inicioPrev)} a ${fmtData(o.fimPrev)}` : "—"}</dd>
      ${o.origemOrcamento && o.origemOrcamento.proposta ? `<dt>Orçamento</dt><dd>${esc(o.origemOrcamento.proposta)}</dd>` : ""}
      ${C.perfil() === "admin" ? "" : `<dt>Seu papel</dt><dd>${esc(PAPEIS[p] || "—")}</dd>`}
      ${o.legado ? `<dt>Situação</dt><dd><span class="obra-sub">Somente mapa — aguardando cadastro</span></dd>` : ""}
    </dl>
    <div class="obra-go">Abrir obra →</div>
  </a>`;
}

// ---------------------------------------------------------------------
// Modal genérico (usa as classes de modal do CRM)
// ---------------------------------------------------------------------
function garantirModal() {
  if ($("go-modal")) return;
  const d = document.createElement("div");
  d.className = "modal-bg"; d.id = "go-modal";
  d.innerHTML = `<div class="modal modal-lg" id="go-modal-box"></div>`;
  document.body.appendChild(d);
  const p = document.createElement("div");
  p.className = "modal-bg"; p.id = "go-pergunta"; p.style.zIndex = 150;
  p.innerHTML = `<div class="modal" style="max-width:440px" id="go-pergunta-box"></div>`;
  document.body.appendChild(p);
}
function abrirModal({ titulo, corpo, rodape, largura }) {
  const box = $("go-modal-box");
  box.style.maxWidth = largura || "";
  box.innerHTML = `<div class="mh"><div class="mt">${titulo}</div><button class="mc" onclick="GO.fecharModal()">×</button></div>
    <div class="fg go-fg">${corpo}</div>${rodape ? `<div class="mf">${rodape}</div>` : ""}`;
  $("go-modal").classList.add("open");
  box.scrollTop = 0;
}
function fecharModal() { $("go-modal").classList.remove("open"); }
/** Pergunta com campo de texto opcional. Resolve com o texto (ou "" sem campo) ou null se cancelar. */
function perguntar(titulo, texto, { campo = false, obrigatorio = false, botao = "Confirmar", perigo = false, placeholder = "" } = {}) {
  return new Promise(res => {
    const box = $("go-pergunta-box");
    box.innerHTML = `<div class="mh"><div class="mt">${esc(titulo)}</div></div>
      <div class="fg"><div style="font-size:13px;color:#434A68;line-height:1.5">${texto}</div>
      ${campo ? `<textarea id="go-perg-txt" placeholder="${esc(placeholder)}"></textarea><div class="go-erro" id="go-perg-err"></div>` : ""}</div>
      <div class="mf"><button class="btn-cancel" id="go-perg-nao">Cancelar</button><button class="${perigo ? "btn-danger" : "btn-save"}" id="go-perg-sim">${esc(botao)}</button></div>`;
    $("go-pergunta").classList.add("open");
    const fim = v => { $("go-pergunta").classList.remove("open"); res(v); };
    $("go-perg-nao").onclick = () => fim(null);
    $("go-perg-sim").onclick = () => {
      const v = campo ? $("go-perg-txt").value.trim() : "";
      if (campo && obrigatorio && v.length < 3) { $("go-perg-err").textContent = "Descreva o motivo (mínimo 3 caracteres)."; return; }
      fim(v);
    };
    if (campo) setTimeout(() => $("go-perg-txt").focus(), 50);
  });
}

// ---------------------------------------------------------------------
// Histórico (auditoria) e série de avanço
// ---------------------------------------------------------------------
function regHist(w, obraId, { alvoTipo, alvoId, acao, campos = null, resumo = "" }) {
  const ref = doc(collection(C.db, "obras", obraId, "historico"));
  w.set(ref, { alvoTipo, alvoId, acao, campos, resumo, autorUid: uid(), autorNome: meuNome(), em: serverTimestamp(), emISO: new Date().toISOString() });
}
function regSerie(w, obraId, itemId, antes, depois, dataRef) {
  if (antes === depois) return;
  const ref = doc(collection(C.db, "obras", obraId, "serie"));
  w.set(ref, { itemId, antes: antes ?? 0, depois: depois ?? 0, dataRef: dataRef || hojeISO(), autorUid: uid(), em: serverTimestamp() });
}
/** Diferenças campo a campo para o histórico. */
function diffCampos(antes, depois, campos) {
  const out = {};
  for (const k of campos) {
    const a = antes ? antes[k] ?? null : null, b = depois[k] ?? null;
    if (JSON.stringify(a) !== JSON.stringify(b)) out[k] = { antes: a, depois: b };
  }
  return Object.keys(out).length ? out : null;
}
const NOMES_CAMPO = { codigo: "Código", descricao: "Descrição", paiId: "Vínculo", responsavelUid: "Responsável", inicioPrev: "Início previsto", fimPrev: "Término previsto",
  inicioReal: "Início real", fimReal: "Término real", modo: "Modo", percentual: "Percentual", qtdPrevista: "Qtd. prevista", unidade: "Unidade", qtdExecutada: "Qtd. executada",
  peso: "Peso", observacoes: "Observações", anexos: "Anexos", nome: "Nome", cliente: "Cliente", endereco: "Endereço", situacao: "Situação", membros: "Equipe", status: "Situação do RDO", avanco: "Avanço (%)" };
function fmtValorHist(k, v) {
  if (v == null || v === "") return "—";
  if (/inicio|fim/i.test(k) && /^\d{4}-\d\d-\d\d$/.test(v)) return fmtData(v);
  if (k === "responsavelUid") return nomeUsuario(v) || v;
  if (k === "paiId") { const it = S.itens.find(x => x.id === v); return it ? it.codigo : v; }
  if (k === "anexos") return `${(v || []).length} arquivo(s)`;
  if (k === "membros") return `${Object.keys(v || {}).length} pessoa(s)`;
  if (k === "situacao") return SITUACOES_OBRA[v] || v;
  if (k === "status") return STATUS_RDO[v] || v;
  if (typeof v === "number") return fmtNum(v);
  return String(v);
}
async function carregarHistorico(obraId, alvoId) {
  const snap = await getDocs(query(collection(C.db, "obras", obraId, "historico"), where("alvoId", "==", alvoId)));
  return snap.docs.map(d => d.data()).sort((a, b) => String(b.emISO).localeCompare(String(a.emISO)));
}
function htmlHistorico(lista) {
  if (!lista.length) return `<div class="go-muted">Sem alterações registradas.</div>`;
  return `<div class="go-hist">${lista.map(h => `<div class="go-hist-i"><div class="go-hist-h"><b>${esc(h.autorNome || "—")}</b> · ${fmtDataHora(h.em || h.emISO)} · ${esc(h.resumo || h.acao)}</div>
    ${h.campos ? `<ul>${Object.entries(h.campos).map(([k, v]) => `<li>${esc(NOMES_CAMPO[k] || k)}: <s>${esc(fmtValorHist(k, v.antes))}</s> → <b>${esc(fmtValorHist(k, v.depois))}</b></li>`).join("")}</ul>` : ""}</div>`).join("")}</div>`;
}

// ---------------------------------------------------------------------
// Mapa de andamento (páginas existentes em iframe) + importação antiga
// ---------------------------------------------------------------------
function renderMapa(obra, blocoId) {
  const corpo = $("obra-corpo");
  const blocos = (obra.blocos || []).filter(b => b.pagina);
  const bloco = blocos.find(b => b.id === blocoId) || blocos[0];
  if (!bloco) { corpo.innerHTML = painelAguardandoMapa(obra); corpo.dataset.mapa = ""; return; }
  const src = bloco.pagina + "?v=" + VERSAO_MAPAS;
  const atual = $("obra-frame");
  if (!(atual && atual.dataset.src === src && corpo.dataset.mapa === "1")) {
    corpo.innerHTML = `<div id="obra-migracao"></div><iframe id="obra-frame" class="obra-frame" data-src="${esc(src)}" src="${esc(src)}" title="Mapa de andamento — ${esc(obra.nome)} ${esc(bloco.nome)}"></iframe>`;
    corpo.dataset.mapa = "1";
  }
  verificarMigracaoMapa(obra);
}
function painelAguardandoMapa(o) {
  const linha = (t, v) => v ? `<dt>${t}</dt><dd>${esc(v)}</dd>` : "";
  return `<div class="obra-vazio go-aguard">
    <div class="obra-vazio-ic">🗺️</div>
    <h3>Mapa de andamento em preparação</h3>
    <p>Coloque os projetos na pasta abaixo e peça ao Claude: <b>“monta o mapa da obra ${esc(o.nome)}”</b>.
    Ele lê as pranchas, faz um bloco piloto para você conferir e depois os demais.</p>
    <dl class="obra-meta go-aguard-meta">
      ${linha("Pasta dos projetos", o.pasta)}
      ${linha("Blocos", (o.blocos || []).map(b => b.nome).join(", "))}
      ${linha("Projeto", [o.projeto, o.revisao].filter(Boolean).join(" · "))}
      ${linha("Escopo V&S", o.escopo || o.descricao)}
      ${linha("Fora do escopo", o.foraEscopo)}
      ${linha("Observações", o.obsMapa)}
    </dl>
    ${pode().admin && !o.pasta ? `<p class="go-dica">Falta informar a pasta dos projetos: <a href="#acompanhamento/${encodeURIComponent(o.id)}/cadastro">Cadastro e acesso</a>.</p>` : ""}
  </div>`;
}
async function verificarMigracaoMapa(obra) {
  const box = $("obra-migracao");
  if (!box) return;
  box.innerHTML = "";
  if (!obra.migracao || C.perfil() !== "admin") return;
  try {
    const flag = await getDoc(doc(C.db, "obras", obra.id, "cfg", "migracao"));
    if (flag.exists()) return;
  } catch (e) {
    box.innerHTML = `<div class="migr-banner erro"><div><b>Não consegui ler o banco desta obra</b><span>Motivo: ${esc(e && (e.code || e.message) || e)}.</span></div></div>`;
    return;
  }
  box.innerHTML = `<div class="migr-banner"><div><b>Importar o andamento já marcado</b>
    <span>${obra.migracao.registros} registros da página antiga deste mapa ainda não foram trazidos para o sistema.</span></div>
    <button class="btn-migr" id="btn-migr">Importar agora</button></div>`;
  $("btn-migr").onclick = () => importarMigracaoMapa(obra);
}
async function importarMigracaoMapa(obra) {
  const btn = $("btn-migr");
  if (!confirm(`Importar ${obra.migracao.registros} registros de andamento para ${obra.nome}?\n\nO que já estiver marcado no sistema é mantido; os registros importados são somados por cima.`)) return;
  btn.disabled = true; btn.textContent = "Importando…";
  try {
    const r = await fetch(obra.migracao.arquivo, { cache: "no-cache" });
    const pacote = await r.json();
    const entradas = Object.entries(pacote.docs);
    for (let i = 0; i < entradas.length; i += 400) {
      const b = writeBatch(C.db);
      entradas.slice(i, i + 400).forEach(([id, data]) => b.set(doc(C.db, "obras", obra.id, pacote.colecao, id), data, { merge: true }));
      await b.commit();
    }
    await setDoc(doc(C.db, "obras", obra.id, "cfg", "migracao"), { feito: true, registros: entradas.length, arquivo: obra.migracao.arquivo, por: uid(), em: serverTimestamp() });
    $("obra-migracao").innerHTML = "";
    toast(`${entradas.length} registros importados`);
  } catch (e) {
    console.error(e); btn.disabled = false; btn.textContent = "Tentar de novo"; toast(erroMsg(e));
  }
}

// ---------------------------------------------------------------------
// Cadastro de obras, equipe e acesso (Administrador)
// ---------------------------------------------------------------------
function optsUsuarios(sel, { vazio = "— sem responsável —", lista = S.usuarios } = {}) {
  return `<option value="">${vazio}</option>` + lista.filter(u => u.role !== "bloqueado" || u.id === sel).map(u => `<option value="${esc(u.id)}" ${u.id === sel ? "selected" : ""}>${esc(u.nome || u.email)}</option>`).join("");
}
// Versão dos mapas: muda a cada publicação de página de mapa → o navegador não usa a antiga do cache.
const VERSAO_MAPAS = "2026-12-06b";

// Blocos salvos no Firestore + páginas de mapa publicadas depois no obras.json (pelo id do bloco)
function mesclarBlocos(fb, jb) {
  if (!fb || !fb.length) return jb || [];
  if (!jb || !jb.length) return fb;
  const out = fb.map(b => { if (b.pagina) return b; const x = jb.find(y => y.id === b.id); return x && x.pagina ? { ...b, pagina: x.pagina } : b; });
  jb.forEach(x => { if (x.pagina && !out.some(b => b.id === x.id)) out.push(x); });
  return out;
}
let _blocosForm = [];
const slugBloco = t => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "bloco";
function formObraHtml(o = {}) {
  _blocosForm = o.blocos || [];
  const pastaPadrao = o.pasta || (o.nome ? "CRM PROJETOS/" + o.nome : "CRM PROJETOS/");
  return `<div class="go-grid2">
    <div class="fgf go-span2"><label class="fl">Nome da obra *</label><input id="ob-nome" value="${esc(o.nome || "")}" maxlength="120"></div>
    <div class="fgf go-span2"><label class="fl">Cliente</label><input id="ob-cliente" list="ob-clientes" value="${esc(clienteDaObra(o))}" autocomplete="off" placeholder="Escolha ou digite"><datalist id="ob-clientes">${(S.clientes || []).map(n => `<option value="${esc(n)}">`).join("")}</datalist></div>
    <div class="fgf go-span2"><label class="fl">Endereço</label><input id="ob-end" value="${esc(o.endereco || "")}"></div>
    <div class="fgf"><label class="fl">Responsável</label><select id="ob-resp">${optsUsuarios(o.responsavelUid)}</select></div>
    <div class="fgf"><label class="fl">Situação</label><select id="ob-sit">${Object.entries(SITUACOES_OBRA).map(([k, v]) => `<option value="${k}" ${k === (o.situacao || "nao_iniciada") ? "selected" : ""}>${v}</option>`).join("")}</select></div>
    <div class="fgf"><label class="fl">Início previsto</label><input type="date" id="ob-ini" value="${esc(o.inicioPrev || "")}"></div>
    <div class="fgf"><label class="fl">Término previsto</label><input type="date" id="ob-fim" value="${esc(o.fimPrev || "")}"></div>
  </div>
  <details class="go-mais"><summary>Descrição, escopo e projetos <span>opcional</span></summary><div class="go-grid2">
    <div class="fgf go-span2"><label class="fl">Descrição</label><textarea id="ob-desc">${esc(o.descricao || o.escopo || "")}</textarea></div>
    <div class="fgf go-span2"><label class="fl">Pasta dos projetos no OneDrive</label><input id="ob-pasta" value="${esc(pastaPadrao)}" data-auto="${o.pasta ? "0" : "1"}">
      <div class="go-dica">Coloque os PDFs das pranchas (técnica, reforma, forro, hidráulica, revestimentos, detalhes e revisões) em OneDrive › CRM - Vieira e Silva › CRM PROJETOS › nome da obra.</div></div>
    <div class="fgf"><label class="fl">Escopo da Vieira &amp; Silva</label><textarea id="ob-escopo" placeholder="Ex.: demolição e construção, forro, revestimentos e pintura, hidrossanitária">${esc(o.escopo || "")}</textarea></div>
    <div class="fgf"><label class="fl">Fora do escopo</label><textarea id="ob-fora" placeholder="Ex.: elétrica, ar-condicionado, esquadrias, marcenaria">${esc(o.foraEscopo || "")}</textarea></div>
    <div class="fgf"><label class="fl">Projeto de arquitetura (escritório)</label><input id="ob-proj" value="${esc(o.projeto || "")}" placeholder="Ex.: Meso Arquitetura"></div>
    <div class="fgf"><label class="fl">Revisão mais recente</label><input id="ob-rev" value="${esc(o.revisao || "")}" placeholder="Ex.: R02 · jul/2023"></div>
    <div class="fgf go-span2"><label class="fl">Blocos / pavimentos (separe por vírgula)</label><input id="ob-blocos" value="${esc((o.blocos || []).map(b => b.nome).join(", "))}" placeholder="Térreo, 1º andar, 2º andar, Fachada"></div>
    <div class="fgf go-span2"><label class="fl">Observações para montar o mapa</label><textarea id="ob-obsmapa" placeholder="Algo que o Claude deve saber ao ler as pranchas">${esc(o.obsMapa || "")}</textarea></div>
  </div></details>`;
}
/** Sugestões do campo Cliente: os nomes do cadastro de Clientes do Comercial. */
async function sugerirClientes() {
  if (!S.clientes) try { S.clientes = [...new Set((await getDocs(collection(C.db, "clientes"))).docs.map(d => String(d.data().nome || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR")); } catch (e) { console.warn("clientes", e); return; }
  if ($("ob-clientes")) $("ob-clientes").innerHTML = S.clientes.map(n => `<option value="${esc(n)}">`).join("");
}
function lerFormObra() {
  const d = {
    nome: $("ob-nome").value.trim(), cliente: $("ob-cliente").value.trim(), descricao: $("ob-desc").value.trim(), endereco: $("ob-end").value.trim(),
    responsavelUid: $("ob-resp").value || null, situacao: $("ob-sit").value, inicioPrev: $("ob-ini").value || null, fimPrev: $("ob-fim").value || null,
    pasta: $("ob-pasta").value.trim(), projeto: $("ob-proj").value.trim(), revisao: $("ob-rev").value.trim(),
    escopo: $("ob-escopo").value.trim(), foraEscopo: $("ob-fora").value.trim(), obsMapa: $("ob-obsmapa").value.trim()
  };
  // blocos: mantém id e página de mapa dos que já existem (ex.: Ita Vilela), cria os novos sem mapa
  const nomes = $("ob-blocos").value.split(/[,;\n]/).map(x => x.trim()).filter(Boolean);
  const usados = new Set();
  d.blocos = nomes.map(nome => {
    const ex = _blocosForm.find(b => !usados.has(b.id) && (b.nome || "").toLowerCase() === nome.toLowerCase());
    if (ex) { usados.add(ex.id); return { ...ex, nome }; }
    let id = slugBloco(nome), n = 2; while (usados.has(id) || _blocosForm.some(b => b.id === id && !nomes.some(x => x.toLowerCase() === (b.nome || "").toLowerCase()))) id = slugBloco(nome) + "-" + n++;
    usados.add(id); return { id, nome, pagina: null };
  });
  // um bloco com mapa publicado nunca some por edição do formulário
  _blocosForm.filter(b => b.pagina && !usados.has(b.id)).forEach(b => d.blocos.push(b));
  d.responsavelNome = d.responsavelUid ? nomeUsuario(d.responsavelUid) : "";
  if (!d.nome) return { erro: "Informe o nome da obra." };
  if (d.inicioPrev && d.fimPrev && d.fimPrev < d.inicioPrev) return { erro: "O término previsto é anterior ao início." };
  return { d };
}
function membrosHtml(o, padraoLegado = false) {
  return `<div class="go-membros">${S.usuarios.filter(u => u.role !== "bloqueado").map(u => {
    const role = u.role || "operador";
    let atual = (o.membros || {})[u.id] || "";
    if (padraoLegado && !o.membros) atual = role === "operador" ? "colaborador" : role === "visualizador" ? "consulta" : "";
    const sel = role === "admin" ? `<span class="go-muted">Administrador (acesso total)</span>`
      : `<select data-membro="${esc(u.id)}"><option value="">Sem acesso</option>${(role === "visualizador" ? ["consulta"] : ["gestor", "colaborador", "consulta"])
        .map(p => `<option value="${p}" ${atual === p ? "selected" : ""}>${PAPEIS[p]}</option>`).join("")}</select>`;
    return `<div class="go-membro"><div><b>${esc(u.nome || u.email)}</b><span>${esc(u.email || "")} · perfil ${esc(role)}</span></div>${sel}</div>`;
  }).join("") || '<div class="go-muted">Nenhum usuário cadastrado.</div>'}</div>
  <div class="go-dica">Gestor edita as tarefas e aprova RDOs. Colaborador registra RDOs e o andamento. Consulta só vê.</div>`;
}
function lerMembros(raiz) {
  const membros = {};
  raiz.querySelectorAll("[data-membro]").forEach(s => { if (s.value) membros[s.dataset.membro] = s.value; });
  return { membros, membrosUids: Object.keys(membros) };
}
/** Etapas do pacote com a primeira e a última semana das suas tarefas. Puro — testado separadamente. */
export function etapasDoPacote(pk) {
  const raiz = c => String(c).trim().split(".")[0].replace(/^0+(?=\d)/, "");
  const et = new Map();
  for (const t of pk.tarefas) if (t.tipo === "etapa") et.set(raiz(t.codigo), { nome: String(t.descricao).trim(), ini: null, fim: null, tarefas: 0 });
  for (const t of pk.tarefas) {
    const e = t.tipo === "etapa" || t.tipo === "subetapa" ? null : et.get(raiz(t.codigo));
    if (!e) continue;
    e.tarefas++;
    const si = Number(t.semIni), sf = t.semFim == null ? si : Number(t.semFim);
    if (si >= 1 && sf >= si) { e.ini = e.ini == null ? si : Math.min(e.ini, si); e.fim = Math.max(e.fim || 0, sf); }
  }
  return [...et.values()];
}
function previaCronograma(pk, inicio) {
  const semanas = Number((pk.cronograma || {}).semanas) || 0, ets = etapasDoPacote(pk);
  if (!semanas) return "";
  const curta = d => fmtData(d).slice(0, 5), nome = t => { const x = t.toLowerCase(); return x.charAt(0).toUpperCase() + x.slice(1); };
  return `<div class="cr-pv">${ets.map(e => `<div class="cr-l"><span title="${esc(nome(e.nome))}">${esc(nome(e.nome))}</span><p>${e.ini == null ? "" : `<i style="left:${(e.ini - 1) / semanas * 100}%;width:${(e.fim - e.ini + 1) / semanas * 100}%" title="${inicio ? `${fmtData(inicioDaSemana(inicio, e.ini))} a ${fmtData(fimDaSemana(inicio, e.fim))}` : `Semanas ${e.ini} a ${e.fim}`}"></i>`}</p></div>`).join("")}
    <div class="cr-l cr-x"><span></span><p><b>${inicio ? curta(inicio) : "Semana 1"}</b><b>${inicio ? curta(fimDaSemana(inicio, semanas)) : `Semana ${semanas}`}</b></p></div></div>`;
}

/** pre (opcional): o nome do cliente ou, vindo do Comercial, { pacote, nomeArquivo, numero, nome, cliente, propostaId, aoCriar(id, nome) }. */
async function novaObra(pre) {
  const doCliente = typeof pre === "string" ? pre : "";
  if (!pre || typeof pre !== "object" || !pre.propostaId) pre = null;
  if (pre) for (let i = 0; i < 30 && !S.usuarios.length; i++) await new Promise(r => setTimeout(r, 100));
  // o formulário tem os mesmos campos da aba Cadastro: só um deles pode existir na página
  if ($("obra-corpo").querySelector("#ob-nome")) $("obra-corpo").innerHTML = "";
  let pacote = null;   // pacote do orçamento carregado (cadastro automático)
  S.clientes = null;
  const doOrcamento = !!(pre && pre.pacote);
  const pkHtml = `<section id="pk-box" class="cad-pk"><div id="pk-escolher" ${doOrcamento ? "hidden" : ""}><h4>Arquivo do orçamento</h4>
    <div class="go-dica">Com ele, a obra já nasce com etapas, tarefas, valores e prazos.</div>
    <label class="btn-export go-upload">Escolher arquivo<input type="file" id="pk-arq" accept=".json,application/json"></label></div><div id="pk-res"></div></section>`;
  const equipe = S.usuarios.some(u => !["admin", "bloqueado"].includes(u.role || "operador"));
  abrirModal({ titulo: "Cadastrar obra", largura: "1080px",
    corpo: `<div class="cad-2"><div class="cad-f">${formObraHtml()}${equipe ? `<h4>Quem acessa a obra</h4><div id="ob-membros">${membrosHtml({ membros: {} })}</div>` : ""}</div>${pkHtml}</div><div class="go-erro" id="ob-err"></div>`,
    rodape: `<button class="btn-cancel" onclick="GO.fecharModal()">Cancelar</button><button class="btn-save" id="ob-salvar">Cadastrar obra</button>` });
  $("ob-nome").addEventListener("input", () => { const pz = $("ob-pasta"); if (pz.dataset.auto === "1") pz.value = "CRM PROJETOS/" + $("ob-nome").value.trim(); });
  $("ob-pasta").addEventListener("input", () => { $("ob-pasta").dataset.auto = "0"; });
  // término previsto sugerido pelas semanas do cronograma (enquanto a pessoa não digitar outro)
  const sugerirFim = () => {
    const sem = pacote && pacote.cronograma && Number(pacote.cronograma.semanas), ini = $("ob-ini").value, fim = $("ob-fim");
    if (!sem || !ini || (fim.value && fim.dataset.auto !== "1")) return;
    fim.value = fimDaSemana(ini, sem); fim.dataset.auto = "1";
  };
  // quem responde pela obra entra como Gestor, se ainda estava sem acesso
  $("ob-resp").addEventListener("change", () => {
    const s = $("ob-membros") && $("ob-membros").querySelector(`[data-membro="${CSS.escape($("ob-resp").value)}"]`);
    if (s && !s.value && s.querySelector('[value="gestor"]')) s.value = "gestor";
  });
  const desenharPrevia = () => { const c = $("pk-cron"); if (c && pacote) c.innerHTML = previaCronograma(pacote, $("ob-ini").value || null); };
  sugerirClientes();
  if (doCliente) $("ob-cliente").value = doCliente;
  $("ob-ini").addEventListener("change", () => { sugerirFim(); desenharPrevia(); });
  $("ob-fim").addEventListener("input", () => { $("ob-fim").dataset.auto = "0"; });
  const carregarPacote = async (nomeArq, ler) => {
    const box = $("pk-res"); pacote = null;
    try {
      const r = lerPacote(JSON.parse(await ler()));
      if (r.erro) throw new Error(r.erro);
      const prev = validarImportacao(pacoteParaLinhas(r.pk, null), { existentes: [], usuarios: S.usuarios });
      if (prev.erroGeral) throw new Error(prev.erroGeral);
      const ruins = prev.linhas.filter(L => L.erros.length);
      if (ruins.length) { box.innerHTML = `<div class="go-erro">${ruins.length} linha(s) do pacote com erro — peça ao Claude para gerar de novo:<br>${esc(ruins.slice(0, 5).map(L => `${L.cod || "linha " + L.n}: ${L.erros.join(" ")}`).join(" · "))}</div>`; $("pk-escolher").hidden = false; return; }
      pacote = r.pk;
      const o = pacote.obra, set = (id, v) => { if (v != null && String(v).trim() !== "") $(id).value = String(v).trim(); };
      set("ob-nome", o.nome); $("ob-nome").dispatchEvent(new Event("input")); set("ob-desc", o.descricao); set("ob-end", o.endereco); set("ob-cliente", (pre && pre.cliente) || doCliente || (pacote.origem || {}).cliente); set("ob-escopo", o.escopo); set("ob-fora", o.foraEscopo);
      if (Array.isArray(o.blocos) && o.blocos.length) $("ob-blocos").value = o.blocos.join(", ");
      sugerirFim();
      const n = t => prev.linhas.filter(L => L.tipo === t).length, valor = prev.linhas.reduce((m, L) => m + (L.tipo === "tarefa" ? (L.pesoN || 0) : 0), 0);
      const cr = pacote.cronograma || {}, og = pacote.origem || {};
      const pico = Array.isArray(cr.efetivo) ? Math.max(0, ...cr.efetivo.map(Number).filter(Number.isFinite)) : 0;
      const num = (v, t) => `<div><b>${v}</b><span>${t}</span></div>`, pl = (q, a, b) => q === 1 ? a : b;
      box.innerHTML = `<div class="pk-t"><b>${og.proposta ? `Orçamento ${esc(og.proposta)}` : esc(nomeArq)}</b><span>${esc(og.cliente || "")}</span></div>
        <div class="pk-v">${BRL.format(valor)}</div>
        <div class="pk-n">${num(n("etapa"), pl(n("etapa"), "etapa", "etapas"))}${num(n("tarefa"), pl(n("tarefa"), "tarefa", "tarefas"))}${cr.semanas ? num(Number(cr.semanas), pl(Number(cr.semanas), "semana", "semanas")) : ""}${pico ? num(pico, "pessoas no pico") : ""}</div>
        ${Number(og.valorGlobal) > 0 && Math.abs(valor - Number(og.valorGlobal)) > 1 ? `<div class="go-erro">A soma das tarefas é diferente do valor global da proposta (${BRL.format(Number(og.valorGlobal))}). Confira antes de cadastrar.</div>` : ""}
        ${cr.semanas ? `<div id="pk-cron"></div>` : `<div class="go-dica">O orçamento não traz cronograma: as tarefas entram sem prazo.</div>`}`;
      desenharPrevia();
    } catch (err) { box.innerHTML = `<div class="go-erro">${esc(err.message || String(err))}</div>`; $("pk-escolher").hidden = false; }
  };
  $("pk-arq").onchange = e => { const f = e.target.files[0]; if (f) carregarPacote(f.name, () => f.text()); };
  if (pre) {
    const chave = v => { const m = String(v || "").match(/(\d{1,4})\s*[\/.-]\s*(\d{2,4})/); return m ? `${Number(m[1])}/${m[2].slice(-2)}` : ""; };
    const ja = chave(pre.numero) && [...S.obras, ...S.guardadas].find(o => !o.legado && o.origemOrcamento && chave(o.origemOrcamento.proposta) === chave(pre.numero));
    if (ja) {
      const av = document.createElement("div"); av.className = "go-ok-box";
      av.innerHTML = `A obra <b>${esc(ja.nome)}</b> ${ja.guardada ? "está guardada fora da lista, com tudo que já foi preenchido" : `já foi cadastrada com a proposta ${esc(pre.numero)}`}.<br><button class="btn-save" id="ob-usar" style="margin-top:8px">${ja.guardada ? "Trazer de volta" : "Usar essa obra"}</button>`;
      $("pk-box").prepend(av);
      $("ob-usar").onclick = async () => {
        $("ob-usar").disabled = true;
        try {
          if (ja.guardada) await mudarGuardada(ja, false, []);
          await pre.aoCriar(ja.id, ja.nome, true); fecharModal(); toast(ja.guardada ? "Obra de volta: confira o início" : "Proposta ligada à obra");
          location.hash = `#acompanhamento/${ja.id}/${ja.guardada ? "cadastro" : "painel"}`;
        }
        catch (e) { $("ob-err").textContent = erroMsg(e); $("ob-usar").disabled = false; }
      };
    } else {
      // o serviço pode ser de uma obra que já existe (um aditivo, por exemplo): as do mesmo cliente vêm primeiro
      const mesmo = o => slugCliente(clienteDaObra(o)) === slugCliente(pre.cliente), obras = S.obras.filter(o => !o.legado && !o.demo).sort((a, b) => mesmo(b) - mesmo(a));
      if (obras.length) {
        const dele = obras.filter(mesmo), lig = document.createElement("div"); lig.className = `cad-lig ${dele.length ? "on" : ""}`;
        lig.innerHTML = `<label for="ob-existe"><b>${dele.length ? "Este cliente já tem obra cadastrada." : "A obra já está cadastrada?"}</b> Se este serviço é dela, ligue aqui em vez de cadastrar outra.</label>
          <div><select id="ob-existe"><option value="">Escolha a obra...</option>${obras.map(o => `<option value="${esc(o.id)}" ${dele.length === 1 && o === dele[0] ? "selected" : ""}>${esc(o.nome)}${clienteDaObra(o) ? ` (${esc(clienteDaObra(o))})` : ""}</option>`).join("")}</select><button class="btn-save" id="ob-ligar">Ligar a esta obra</button></div>`;
        document.querySelector("#go-modal .cad-2").before(lig);
        const bt = $("ob-ligar"), sel = $("ob-existe"), ver = () => { bt.disabled = !sel.value; };
        sel.addEventListener("change", ver); ver();
        bt.onclick = async () => {
          const o = S.obras.find(x => x.id === sel.value); if (!o) return;
          bt.disabled = true;
          try { await pre.aoCriar(o.id, o.nome, true); fecharModal(); toast(`Serviço ligado à obra ${o.nome}`); location.hash = "#comercial"; }
          catch (e) { $("ob-err").textContent = erroMsg(e); bt.disabled = false; }
        };
      }
    }
    if (pre.cliente) $("ob-cliente").value = pre.cliente;
    if (pre.nome) { $("ob-nome").value = pre.nome; $("ob-nome").dispatchEvent(new Event("input")); }
    if (pre.pacote) await carregarPacote(pre.nomeArquivo || "Arquivo do orçamento", async () => pre.pacote);
  }
  $("ob-salvar").onclick = async () => {
    const { d, erro } = lerFormObra();
    if (erro) { $("ob-err").textContent = erro; return; }
    if (pacote && pacote.cronograma && pacote.cronograma.semanas && !d.inicioPrev && !$("ob-salvar").dataset.semData) {
      $("ob-salvar").dataset.semData = "1";
      $("ob-err").textContent = "Falta o início previsto: sem ele, as tarefas ficam sem prazo. Preencha a data ou clique em Cadastrar obra de novo para seguir assim.";
      return;
    }
    let linhasValidas = [];
    if (pacote) {
      const v = validarImportacao(pacoteParaLinhas(pacote, d.inicioPrev), { existentes: [], usuarios: S.usuarios });
      if (v.erroGeral || v.linhas.some(L => L.erros.length)) { $("ob-err").textContent = "O pacote tem linhas com erro: " + (v.erroGeral || v.linhas.filter(L => L.erros.length).slice(0, 5).map(L => `${L.cod}: ${L.erros.join(" ")}`).join(" · ")); return; }
      linhasValidas = v.linhas;
    }
    $("ob-salvar").disabled = true;
    try {
      let id = slug(d.nome), n = 2;
      while ((await getDoc(doc(C.db, "obras", id))).exists()) id = `${slug(d.nome)}-${n++}`;
      const og = (pacote && pacote.origem) || {};
      const origem = pacote ? { origemOrcamento: { proposta: String(og.proposta || ""), cliente: String(og.cliente || ""), arquivo: String(og.arquivo || ""), data: String(og.data || ""), valorGlobal: Number(og.valorGlobal) || null } } : {};
      const b = writeBatch(C.db);
      b.set(doc(C.db, "obras", id), { ...d, ...origem, ...(pre ? { propostaId: pre.propostaId } : {}), ...($("ob-membros") ? lerMembros($("ob-membros")) : { membros: {}, membrosUids: [] }), criadoEm: serverTimestamp(), criadoPor: uid(), atualizadoEm: serverTimestamp() });
      regHist(b, id, { alvoTipo: "obra", alvoId: id, acao: "criar", resumo: pacote ? `Obra cadastrada a partir do orçamento ${og.proposta || ""}`.trim() : "Obra cadastrada" });
      await b.commit();
      let aviso = "";
      if (pacote) {
        const res = await gravarItens(id, linhasValidas, [], (f, proc, tot) => { $("ob-err").innerHTML = `<div class="go-bar"><span style="width:${proc / tot * 100}%"></span></div><div class="go-muted">${f} de ${tot} gravados…</div>`; });
        const cr = pacote.cronograma;
        if (cr && Array.isArray(cr.efetivo)) await setDoc(doc(C.db, "obras", id, "cfg", "cronograma-orcamento"), { semanas: Number(cr.semanas) || cr.efetivo.length, efetivoSemanal: cr.efetivo.map(Number), hhTotal: Number(cr.hhTotal) || null, horasPorSemana: Number(cr.horasPorSemana) || 44, inicioObra: d.inicioPrev || null, proposta: String(og.proposta || ""), criadoEm: serverTimestamp() }).catch(() => {});
        const bh = writeBatch(C.db);
        regHist(bh, id, { alvoTipo: "obra", alvoId: id, acao: "importar", resumo: `Pacote do orçamento ${og.proposta || ""}: ${res.feitos} item(ns) incluído(s)${res.falhas.length ? `, ${res.falhas.length} falha(s)` : ""}`.replace("  ", " ") });
        await bh.commit().catch(() => {});
        aviso = res.falhas.length ? ` — ${res.falhas.length} item(ns) falharam, use Tarefas › Importar` : ` com ${linhasValidas.filter(L => L.tipo === "etapa").length} etapas e ${linhasValidas.filter(L => L.tipo === "tarefa").length} tarefas`;
      }
      if (pre) await pre.aoCriar(id, d.nome).catch(e => { console.error(e); aviso += " (a proposta não foi atualizada)"; });
      fecharModal(); toast(`Obra cadastrada${aviso}`);
      location.hash = `#acompanhamento/${id}/painel`;
    } catch (e) { $("ob-err").textContent = erroMsg(e); $("ob-salvar").disabled = false; }
  };
}
async function migrarLegadas() {
  const legadas = S.obras.filter(o => o.legado);
  abrirModal({
    titulo: "Cadastrar obras do sistema anterior",
    corpo: `<p class="go-dica" style="margin:0">Os dados do mapa (andamento por ambiente) ficam como estão. A equipe abaixo já vem preenchida para que ninguém perca o acesso que tem hoje: operadores como Colaborador e visualizadores como Consulta. Ajuste se quiser.</p>
      ${legadas.map(o => `<div class="go-box" data-obra="${esc(o.id)}"><div class="go-box-t">${esc(o.nome)}</div>${membrosHtml(o, true)}</div>`).join("")}<div class="go-erro" id="mg-err"></div>`,
    rodape: `<button class="btn-cancel" onclick="GO.fecharModal()">Cancelar</button><button class="btn-save" id="mg-ok">Cadastrar</button>`
  });
  $("mg-ok").onclick = async () => {
    $("mg-ok").disabled = true;
    try {
      for (const o of legadas) {
        const raiz = document.querySelector(`[data-obra="${CSS.escape(o.id)}"]`);
        const { membros, membrosUids } = lerMembros(raiz);
        const b = writeBatch(C.db);
        b.set(doc(C.db, "obras", o.id), {
          nome: o.nome, descricao: o.escopo || "", endereco: o.endereco || "", projeto: o.projeto || "", escopo: o.escopo || "",
          situacao: mapSituacaoLegado(o.status), responsavelUid: null, responsavelNome: "", inicioPrev: null, fimPrev: null,
          blocos: o.blocos || [], migracao: o.migracao || null, membros, membrosUids, criadoEm: serverTimestamp(), criadoPor: uid(), atualizadoEm: serverTimestamp()
        }, { merge: true });
        regHist(b, o.id, { alvoTipo: "obra", alvoId: o.id, acao: "criar", resumo: "Obra cadastrada a partir do obras.json" });
        await b.commit();
      }
      fecharModal(); toast("Obras cadastradas");
    } catch (e) { $("mg-err").textContent = erroMsg(e); $("mg-ok").disabled = false; }
  };
}

/** Guarda a obra fora da lista (ou traz de volta) e solta ou religa as propostas. Nenhum dado da obra é apagado. */
async function mudarGuardada(o, guardar, propostas) {
  const b = writeBatch(C.db), hist = txt => [{ txt, ts: new Date().toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) }];
  b.update(doc(C.db, "obras", o.id), { guardada: guardar, propostasGuardadas: guardar ? propostas.map(p => p.id) : [], atualizadoEm: serverTimestamp() });
  for (const p of propostas) b.update(doc(C.db, "propostas", p.id), guardar
    ? { obraId: null, obraNome: null, hist: [...(p.hist || []), ...hist("Obra tirada da lista: " + o.nome)] }
    : { obraId: o.id, obraNome: o.nome, hist: [...(p.hist || []), ...hist("Obra de volta à lista: " + o.nome)] });
  if (guardar) {
    // o robô do WhatsApp deixa de pedir RDO desta obra
    const robo = await getDocs(collection(C.db, "robo_contatos"));
    robo.docs.forEach(d => {
      const c = d.data(), novo = {};
      for (const k of ["obras", "obrasGestor"]) if (Array.isArray(c[k]) && c[k].includes(o.id)) novo[k] = c[k].filter(x => x !== o.id);
      if (Object.keys(novo).length) b.update(doc(C.db, "robo_contatos", d.id), novo);
    });
  }
  regHist(b, o.id, { alvoTipo: "obra", alvoId: o.id, acao: "editar", resumo: guardar ? "Obra tirada da lista" : "Obra de volta à lista" });
  await b.commit();
}
async function tirarObra() {
  const o = obraAtual(); if (!o || o.legado || o.demo || !pode().admin) return;
  const n = S.rdos.length;
  if ((await perguntar("Tirar da lista", `<b>${esc(o.nome)}</b> sai da lista de obras e da proposta, e o robô do WhatsApp para de pedir RDO dela.${n ? ` Ela já tem ${n} ${n === 1 ? "RDO, que continua guardado" : "RDOs, que continuam guardados"}.` : ""} Nada é apagado.`, { botao: "Tirar da lista" })) === null) return;
  try {
    const ps = await getDocs(query(collection(C.db, "propostas"), where("obraId", "==", o.id)));
    await mudarGuardada(o, true, ps.docs.map(d => ({ id: d.id, ...d.data() })));
    toast("Obra tirada da lista"); location.hash = "#acompanhamento";
  } catch (e) { toast(erroMsg(e)); }
}
async function trazerObra(id) {
  const o = S.guardadas.find(x => x.id === id); if (!o || C.perfil() !== "admin") return;
  try {
    const ps = (await Promise.all((o.propostasGuardadas || []).map(p => getDoc(doc(C.db, "propostas", p))))).filter(d => d.exists() && !d.data().obraId).map(d => ({ id: d.id, ...d.data() }));
    await mudarGuardada(o, false, ps); toast("Obra de volta à lista");
  } catch (e) { toast(erroMsg(e)); }
}

/** Novos prazos das tarefas não iniciadas quando o início da obra muda. Puro — testado separadamente. */
export function planoDePrazos(itens, de, para) {
  const dias = de && para ? Math.round((Date.parse(para + "T00:00:00Z") - Date.parse(de + "T00:00:00Z")) / 864e5) : 0;
  if (!dias) return { dias: 0, tarefas: [], iniciadas: 0 };
  const datadas = itens.filter(i => i.tipo === "tarefa" && (i.inicioPrev || i.fimPrev));
  const comecou = i => !!(i.inicioReal || Number(i.percentual) > 0 || Number(i.qtdExecutada) > 0);
  return { dias, iniciadas: datadas.filter(comecou).length, tarefas: datadas.filter(i => !comecou(i)).map(i => ({ id: i.id, inicioPrev: i.inicioPrev ? somaDias(i.inicioPrev, dias) : null, fimPrev: i.fimPrev ? somaDias(i.fimPrev, dias) : null })) };
}
async function renderCadastro() {
  const o = obraAtual();
  const corpo = $("obra-corpo"), caixa = $("go-modal-box");
  if (caixa && caixa.querySelector("#ob-nome")) caixa.innerHTML = "";
  corpo.innerHTML = `<div class="go-cols">
    <section class="go-sec"><h3>Dados da obra</h3>${formObraHtml(o)}<div id="ob-prazos"></div><div class="go-erro" id="ob-err"></div><div class="go-row-end"><button class="btn-save" id="ob-salvar">Salvar dados</button></div></section>
    <section class="go-sec"><h3>Equipe e acesso</h3><div id="ob-membros">${membrosHtml(o)}</div><div class="go-erro" id="mb-err"></div><div class="go-row-end"><button class="btn-save" id="mb-salvar">Salvar equipe</button></div></section>
  </div>
  ${o.demo ? `<section class="go-sec go-perigo"><h3>Obra de demonstração</h3><p class="go-dica">Esta obra tem dados fictícios. Apagar remove a obra, as tarefas, os RDOs, os arquivos e o histórico dela.</p><button class="btn-danger" onclick="GO.apagarDemo()">Apagar obra de demonstração</button></section>` : ""}
  ${o.demo ? "" : `<section class="go-sec go-tirar"><div><h3>Tirar esta obra da lista</h3><p class="go-dica">Para obra que ainda não foi ganha ou entrou por engano. Nada é apagado: dá para trazer de volta depois.</p></div><button class="btn-export" onclick="GO.tirarObra()">Tirar da lista</button></section>`}
  <section class="go-sec"><h3>Histórico do cadastro</h3><div id="ob-hist" class="go-muted">Carregando…</div></section>`;
  sugerirClientes();
  // Mudou o início: as tarefas que ainda não começaram andam junto. Término vazio: sugere o da última tarefa.
  const baseIni = o.inicioPrev || minData(S.itens.filter(i => i.tipo === "tarefa").map(i => i.inicioPrev));
  const aMover = () => planoDePrazos(S.itens, baseIni, $("ob-ini").value);
  const verPrazos = () => {
    const box = $("ob-prazos"), m = aMover(), ultima = maxData(S.itens.filter(i => i.tipo === "tarefa").map(i => i.fimPrev));
    if (m.tarefas.length) {
      const n = m.tarefas.length;
      box.innerHTML = `<label class="cad-mv"><input type="checkbox" id="ob-mover" checked><span><b>Mover junto os prazos de ${n} ${n === 1 ? "tarefa" : "tarefas"}</b>${Math.abs(m.dias)} ${Math.abs(m.dias) === 1 ? "dia" : "dias"} para ${m.dias > 0 ? "frente" : "trás"}.${m.iniciadas ? ` ${m.iniciadas === 1 ? "A tarefa que já começou não muda" : `As ${m.iniciadas} que já começaram não mudam`}.` : ""}</span></label>`;
      if (o.fimPrev && $("ob-fim").value === ($("ob-fim").dataset.auto || o.fimPrev)) { $("ob-fim").value = somaDias(o.fimPrev, m.dias); $("ob-fim").dataset.auto = $("ob-fim").value; }
      return;
    }
    if ($("ob-fim").dataset.auto && $("ob-fim").value === $("ob-fim").dataset.auto) { $("ob-fim").value = o.fimPrev || ""; $("ob-fim").dataset.auto = ""; }
    box.innerHTML = !$("ob-fim").value && ultima ? `<div class="cad-mv"><span><b>Falta o término da obra</b>A última tarefa termina em ${fmtData(ultima)}.</span><button class="btn-export" id="ob-usar-fim">Usar essa data</button></div>` : "";
    if ($("ob-usar-fim")) $("ob-usar-fim").onclick = () => { $("ob-fim").value = ultima; verPrazos(); };
  };
  $("ob-ini").addEventListener("change", verPrazos); $("ob-fim").addEventListener("change", verPrazos); verPrazos();
  $("ob-salvar").onclick = async () => {
    const { d, erro } = lerFormObra();
    if (erro) { $("ob-err").textContent = erro; return; }
    const mv = $("ob-mover") && $("ob-mover").checked ? aMover() : null;
    $("ob-salvar").disabled = true;
    try {
      // no mesmo lote da obra até o limite do banco; o restante segue em lotes
      const LOTE = 400, itens = mv ? mv.tarefas : [];
      const gravar = (b, t) => b.update(doc(C.db, "obras", o.id, "itens", t.id), { inicioPrev: t.inicioPrev, fimPrev: t.fimPrev, atualizadoEm: serverTimestamp(), atualizadoPor: uid() });
      const b = writeBatch(C.db);
      itens.slice(0, LOTE).forEach(t => gravar(b, t));
      if (mv) regHist(b, o.id, { alvoTipo: "obra", alvoId: o.id, acao: "editar", resumo: `Prazos de ${itens.length} tarefa(s) movidos em ${mv.dias} dia(s)` });
      b.update(doc(C.db, "obras", o.id), { ...d, atualizadoEm: serverTimestamp() });
      regHist(b, o.id, { alvoTipo: "obra", alvoId: o.id, acao: "editar", resumo: "Dados da obra alterados", campos: diffCampos(o, d, ["nome", "cliente", "descricao", "endereco", "responsavelUid", "situacao", "inicioPrev", "fimPrev", "pasta", "projeto", "revisao", "escopo", "foraEscopo", "obsMapa"]) });
      await b.commit();
      if (d.situacao !== o.situacao) await window.obraMudou?.(o.id, d).catch(e => console.error("serviço", e));
      for (let i = LOTE; i < itens.length; i += LOTE) { const r = writeBatch(C.db); itens.slice(i, i + LOTE).forEach(t => gravar(r, t)); await r.commit(); }
      toast(itens.length ? `Dados salvos e ${itens.length} ${itens.length === 1 ? "prazo movido" : "prazos movidos"}` : "Dados salvos");
      renderCadastro();
    } catch (e) { $("ob-err").textContent = erroMsg(e); $("ob-salvar").disabled = false; }
  };
  $("mb-salvar").onclick = async () => {
    const m = lerMembros($("ob-membros"));
    try {
      const b = writeBatch(C.db);
      b.update(doc(C.db, "obras", o.id), { ...m, atualizadoEm: serverTimestamp() });
      regHist(b, o.id, { alvoTipo: "obra", alvoId: o.id, acao: "acesso", resumo: "Equipe e acesso alterados", campos: diffCampos({ membros: o.membros || {} }, { membros: m.membros }, ["membros"]) });
      await b.commit(); toast("Equipe salva");
    } catch (e) { $("mb-err").textContent = erroMsg(e); }
  };
  try { $("ob-hist").innerHTML = htmlHistorico(await carregarHistorico(o.id, o.id)); } catch (e) { $("ob-hist").textContent = erroMsg(e); }
}

// ---------------------------------------------------------------------
// Arquivos (fotos comprimidas e anexos pequenos guardados no Firestore)
// ---------------------------------------------------------------------
const MAX_ANEXO = 700 * 1024;
function lerDataUrl(file) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); }); }
function carregarImagem(src) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; }); }
async function reduzir(img, lado, qualidade) {
  const k = Math.min(1, lado / Math.max(img.width, img.height));
  const cv = document.createElement("canvas");
  cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
  const g = cv.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, cv.width, cv.height);
  g.drawImage(img, 0, 0, cv.width, cv.height);
  return cv.toDataURL("image/jpeg", qualidade);
}
async function salvarArquivo(file, contexto) {
  let dados, tipo = file.type || "application/octet-stream", thumb = null, nome = file.name;
  if (/^image\//.test(tipo)) {
    const img = await carregarImagem(await lerDataUrl(file));
    let lado = 1600, q = 0.75;
    dados = await reduzir(img, lado, q);
    while (dados.length > 900000 && lado > 600) { lado -= 300; q = Math.max(0.5, q - 0.08); dados = await reduzir(img, lado, q); }
    thumb = await reduzir(img, 240, 0.6);
    tipo = "image/jpeg"; nome = nome.replace(/\.[a-z0-9]+$/i, "") + ".jpg";
  } else {
    if (file.size > MAX_ANEXO) throw new Error(`“${file.name}” tem ${fmtNum(file.size / 1024 / 1024)} MB. O limite de anexo é 700 KB (fotos são comprimidas automaticamente).`);
    dados = await lerDataUrl(file);
  }
  const ref = doc(COL("arquivos"));
  const meta = { id: ref.id, nome, tipo, tamanho: Math.round(dados.length * 0.75) };
  await setDoc(ref, { ...meta, dados, contexto, autorUid: uid(), autorNome: meuNome(), em: serverTimestamp() });
  return thumb ? { ...meta, thumb } : meta;
}
async function baixarArquivo(id) {
  try {
    const d = await getDoc(R("arquivos", id));
    if (!d.exists()) { toast("Arquivo não encontrado"); return; }
    const a = document.createElement("a"); a.href = d.data().dados; a.download = d.data().nome || "arquivo";
    document.body.appendChild(a); a.click(); a.remove();
  } catch (e) { toast(erroMsg(e)); }
}
const htmlAnexos = (lista, { remover = false, onRemover = "" } = {}) => (lista || []).length
  ? `<div class="go-anexos">${lista.map(a => `<div class="go-anexo">${a.thumb ? `<img src="${a.thumb}" alt="">` : `<span class="go-anexo-ic">📎</span>`}
      <div class="go-anexo-n"><a href="javascript:void 0" onclick="GO.baixarArquivo('${esc(a.id)}')">${esc(a.nome)}</a><span>${fmtNum((a.tamanho || 0) / 1024)} KB${a.legenda ? " · " + esc(a.legenda) : ""}</span></div>
      ${remover ? `<button class="card-btn del" title="Remover" onclick="${onRemover}('${esc(a.id)}')">🗑</button>` : ""}</div>`).join("")}</div>`
  : `<div class="go-muted">Nenhum arquivo.</div>`;

// ---------------------------------------------------------------------
// Lista de tarefas (EAP)
// ---------------------------------------------------------------------
const semAcento = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
function filtroTarefaAtivo() { const u = S.ui; return !!(u.busca || u.situacao || u.resp || u.prazo || u.ocultarConcluidas); }
function casaTarefa(d, hoje = hojeISO()) {
  const u = S.ui;
  if (u.etapa && d.etapaId !== u.etapa) return false;
  if (u.busca) { const b = semAcento(u.busca); if (!semAcento(d.codigo).includes(b) && !semAcento(d.descricao).includes(b)) return false; }
  if (u.situacao) { if (u.situacao === "atrasada" ? !d.atrasada : d.situacao !== u.situacao) return false; }
  if (u.resp) { if (u.resp === "_sem" ? !!d.responsavelUid : d.responsavelUid !== u.resp) return false; }
  if (u.ocultarConcluidas && d.situacao === "concluida") return false;
  if (u.prazo) {
    const f = d.fimPrev;
    if (u.prazo === "sem") { if (f) return false; }
    else if (u.prazo === "atrasadas") { if (!d.atrasada) return false; }
    else { const lim = somaDias(hoje, Number(u.prazo)); if (!f || f < hoje || f > lim || d.situacao === "concluida") return false; }
  }
  return true;
}
function linhasVisiveis() {
  const M = S.modelo, u = S.ui, ativo = filtroTarefaAtivo(), rows = [];
  const hoje = hojeISO();
  const cache = new Map();
  const vis = d => {
    if (cache.has(d.id)) return cache.get(d.id);
    let v;
    if (d.tipo === "tarefa") v = casaTarefa(d, hoje);
    else if (u.etapa && d.etapaId !== u.etapa) v = false;
    else if (!ativo) v = true;
    else {
      v = d.tarefas.some(t => casaTarefa(t, hoje));
      if (!v && u.busca && !u.situacao && !u.resp && !u.prazo) { const b = semAcento(u.busca); v = semAcento(d.codigo).includes(b) || semAcento(d.descricao).includes(b); }
      if (v && u.ocultarConcluidas && d.situacao === "concluida" && !d.tarefas.some(t => casaTarefa(t, hoje))) v = false;
    }
    cache.set(d.id, v); return v;
  };
  const walk = ids => {
    for (const id of ids) {
      const d = M.der.get(id);
      if (!d || !vis(d)) continue;
      if (u.soEtapas && d.tipo === "tarefa") continue;
      rows.push(d);
      if (d.filhos.length && (ativo || u.etapa || S.ui.abertos.has(d.id))) walk(d.filhos);
    }
  };
  walk(M.raiz);
  return rows;
}

// ---------- Cronograma: as tarefas desenhadas nas semanas ----------
const diasEntre = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5);
/** Quanto da obra já deveria estar pronto (0 a 100), pelos prazos; usa os pesos quando todas as tarefas têm. Puro — testado separadamente. */
export function previstoAte(tarefas, hoje = hojeISO()) {
  const ts = tarefas.filter(t => t.inicioPrev && t.fimPrev && t.fimPrev >= t.inicioPrev);
  if (!ts.length || ts.length < tarefas.length) return null;
  const comPeso = ts.every(t => Number(t.peso) > 0);
  let soma = 0, total = 0;
  for (const t of ts) {
    const p = comPeso ? Number(t.peso) : 1, dur = diasEntre(t.inicioPrev, t.fimPrev) + 1;
    total += p; soma += p * Math.max(0, Math.min(1, (diasEntre(t.inicioPrev, hoje) + 1) / dur));
  }
  return soma / total * 100;
}
/** A tarefa tem trabalho previsto entre a segunda e o domingo desta semana. Puro — testado separadamente. */
export function daSemana(t, hoje = hojeISO()) {
  const seg = somaDias(hoje, -((new Date(hoje + "T12:00").getDay() + 6) % 7));
  return t.situacao !== "concluida" && !!t.inicioPrev && !!t.fimPrev && t.inicioPrev <= somaDias(seg, 6) && t.fimPrev >= seg;
}
const trocaVisao = () => `<div class="cg-v" role="group" aria-label="Ver como">${[["cron", "Cronograma"], ["lista", "Lista"]].map(([k, t]) => `<button class="${S.ui.visao === k ? "on" : ""}" aria-pressed="${S.ui.visao === k}" onclick="GO.visaoTarefas('${k}')">${t}</button>`).join("")}</div>`;
function renderCronograma() {
  const M = S.modelo, u = S.ui, P = pode(), hoje = hojeISO(), o = obraAtual();
  if (!M.tarefas.length) {
    $("obra-corpo").innerHTML = `<div class="obra-vazio"><h3>Esta obra ainda não tem cronograma</h3><p>${P.gerir ? "Crie as etapas e as tarefas aqui mesmo, ou importe a planilha da proposta." : "As tarefas aparecem aqui quando forem cadastradas."}</p>
      ${P.gerir ? `<div class="cg-vz"><button class="btn-new" onclick="GO.editarCronograma()">Criar aqui</button><button class="btn-export" onclick="GO.trazerCronograma()">Importar</button></div>` : ""}</div>`;
    return;
  }
  const atrasadas = M.tarefas.filter(t => t.atrasada), semana = M.tarefas.filter(t => daSemana(t, hoje));
  if (!u.cronAbertos) {   // começa aberto só no que importa agora
    const pais = t => { const r = []; for (let d = M.der.get(t.paiId); d; d = M.der.get(d.paiId)) r.push(d.id); return r; };
    u.cronAbertos = new Set((M.tarefas.length <= 20 ? M.tarefas : [...atrasadas, ...semana]).flatMap(pais));
  }
  const filtro = u.cronFiltro === "atrasadas" ? atrasadas : u.cronFiltro === "semana" ? semana : null, ids = filtro && new Set(filtro.map(t => t.id));
  const datas = M.tarefas.flatMap(t => [t.inicioPrev, t.fimPrev]).filter(Boolean).sort();
  const feito = M.cons.ponderado ?? M.cons.mediaSimples, prev = previstoAte(M.tarefas, hoje);
  const fimTarefas = datas[datas.length - 1] || null, fimObra = o.fimPrev || fimTarefas;
  // a régua vai do início da primeira tarefa até o fim da última (ou até hoje, se algo atrasou)
  const ini = datas[0] || hoje, fim = [fimTarefas || hoje, atrasadas.length ? hoje : ""].sort().pop(), total = diasEntre(ini, fim) + 1;
  const pos = d => Math.max(0, Math.min(100, diasEntre(ini, d) / total * 100));
  const semanas = Math.ceil(total / 7), passo = Math.max(1, Math.ceil(semanas / 9));
  const riscos = Array.from({ length: Math.ceil(semanas / passo) }, (_, i) => somaDias(ini, i * passo * 7));
  const temHoje = hoje >= ini && hoje <= fim;
  const faixa = d => {
    const a = d.tipo === "tarefa" ? d.inicioPrev : d.inicioCalc, b = d.tipo === "tarefa" ? d.fimPrev : d.fimCalc;
    if (!a || !b || b < a) return `<em>sem prazo</em>`;
    const av = d.tipo === "tarefa" ? (d.calc.avanco ?? 0) : (d.cons.ponderado ?? d.cons.mediaSimples ?? 0), x = pos(a), w = Math.max(.8, pos(somaDias(b, 1)) - x);
    const atraso = d.tipo === "tarefa" && d.atrasada ? `<s style="left:${x + w}%;width:${Math.max(0, pos(somaDias(hoje, 1)) - x - w)}%"></s>` : "";
    return `<i class="${d.tipo === "tarefa" ? "" : "g"} ${d.tipo === "tarefa" && d.atrasada ? "at" : ""}" style="left:${x}%;width:${w}%"><u style="width:${av}%"></u></i>${atraso}`;
  };
  const linhas = [];
  const andar = lista => {
    for (const id of lista) {
      const d = M.der.get(id); if (!d) continue;
      if (ids && !d.tarefas.some(t => ids.has(t.id))) continue;
      const grupo = d.tipo !== "tarefa", aberto = grupo && (ids || u.cronAbertos.has(id));
      const av = grupo ? (d.cons.ponderado ?? d.cons.mediaSimples) : d.calc.avanco;
      const a = grupo ? d.inicioCalc : d.inicioPrev, b = grupo ? d.fimCalc : d.fimPrev;
      const nAt = grupo ? d.cons.atrasadas : 0, atr = !grupo && d.atrasada ? diasEntre(d.fimPrev, hoje) : 0;
      const sub = grupo ? (nAt && !aberto ? `<small class="r">${nAt} ${nAt === 1 ? "atrasada" : "atrasadas"}</small>` : "")
        : atr ? `<small class="r">Atrasada há ${atr} ${atr === 1 ? "dia" : "dias"}</small>` : a && b ? `<small>${fmtData(a).slice(0, 5)} a ${fmtData(b).slice(0, 5)}</small>` : "";
      linhas.push(`<button class="cg-l ${grupo ? "g" : ""}" style="--n:${d.nivel}" ${grupo ? `aria-expanded="${!!aberto}"` : ""} onclick="${grupo ? `GO.abrirEtapaCron('${esc(id)}')` : `GO.abrirItem('${esc(id)}')`}" title="${esc(`${d.descricao}${a && b ? ` · ${fmtData(a)} a ${fmtData(b)}` : ""}`)}">
        <span class="cg-n">${grupo ? `<b class="cg-c">${aberto ? "▾" : "▸"}</b>` : ""}<span><span class="cg-d">${esc(grupo && d.descricao === d.descricao.toUpperCase() ? d.descricao.charAt(0) + d.descricao.slice(1).toLowerCase() : d.descricao)}</span>${sub}</span></span>
        <span class="cg-b">${faixa(d)}</span><span class="cg-p">${av == null ? "—" : fmtPct(Math.round(av))}</span></button>`);
      if (aberto) andar(d.filhos);
    }
  };
  andar(M.raiz);
  const dif = prev == null ? null : Math.round(feito) - Math.round(prev), falta = fimObra ? diasEntre(hoje, fimObra) : null, semPrazo = M.tarefas.filter(t => !t.inicioPrev || !t.fimPrev).length;
  const botao = (k, n, t) => `<button class="ob-q ${u.cronFiltro === k ? "on" : ""} ${k === "atrasadas" && n ? "r" : ""}" aria-pressed="${u.cronFiltro === k}" onclick="GO.filtroCron('${k}')"><b>${n}</b><span>${t}</span></button>`;
  $("obra-corpo").innerHTML = `
  <div class="ob-qs cg-q">
    <div class="ob-q"><b>${fmtPct(Math.round(feito))}</b><span>${dif == null ? "da obra pronta" : `pronta; o previsto para hoje era ${fmtPct(Math.round(prev))}`}</span></div>
    ${botao("atrasadas", atrasadas.length, atrasadas.length === 1 ? "tarefa atrasada" : "tarefas atrasadas")}
    ${botao("semana", semana.length, semana.length === 1 ? "tarefa nesta semana" : "tarefas nesta semana")}
    <div class="ob-q"><b>${fimObra ? fmtData(fimObra).slice(0, 5) : "—"}</b><span>${falta == null ? "término não informado" : falta > 0 ? `término previsto, ${falta === 1 ? "falta 1 dia" : `faltam ${falta} dias`}` : falta === 0 ? "término previsto, é hoje" : feito >= 100 ? "término previsto" : `término previsto, passou ${-falta} ${falta === -1 ? "dia" : "dias"}`}</span></div>
  </div>
  <section class="go-sec cg">
    <div class="cg-t"><h3>${u.cronFiltro === "atrasadas" ? "Tarefas atrasadas" : u.cronFiltro === "semana" ? "Tarefas desta semana" : "Etapas e tarefas"}</h3>${filtro ? `<button class="fn-link" onclick="GO.filtroCron('')">Ver tudo</button>` : `<button class="fn-link" onclick="GO.abrirTudoCron()">${u.cronAbertos.size ? "Fechar etapas" : "Abrir etapas"}</button>`}<span class="go-flex"></span>${C.perfil() === "admin" && window.temMedicaoObra?.(S.obraId) ? `<button class="btn-export" onclick="medirObra('${esc(S.obraId)}')">Medir a obra</button>` : ""}${P.gerir ? `<button class="btn-export" onclick="GO.atualizarOrcamento()">Orçamento mudou</button><button class="btn-export" onclick="GO.editarCronograma()">Editar cronograma</button><button class="btn-save" onclick="GO.fecharSemana()">Fechar a semana</button>` : ""}${trocaVisao()}</div>
    <div class="cg-g">
      <div class="cg-r"><span></span><span class="cg-b">${riscos.filter(d => !temHoje || Math.abs(pos(d) - pos(hoje)) > (innerWidth <= 760 ? 15 : 8)).map(d => `<small style="left:${pos(d)}%">${fmtData(d).slice(0, 5)}</small>`).join("")}</span><span></span></div>
      <div class="cg-f" aria-hidden="true"><span></span><span class="cg-b">${riscos.map(d => `<i style="left:${pos(d)}%"></i>`).join("")}${temHoje ? `<b style="left:${(pos(hoje) + pos(somaDias(hoje, 1))) / 2}%"><small>hoje</small></b>` : ""}</span><span></span></div>
      ${linhas.join("") || `<p class="ob-nada">Nenhuma tarefa aqui.</p>`}
    </div>
    <div class="cg-lg"><span><i class="f"></i>Feito</span><span><i></i>Previsto</span><span><i class="a"></i>Atraso</span>${semPrazo ? `<span>${semPrazo} ${semPrazo === 1 ? "tarefa sem prazo" : "tarefas sem prazo"}</span>` : ""}</div>
  </section>`;
}
/** Lê a aba Cronograma da planilha de proposta: uma atividade por linha e as semanas pintadas. Puro — testado separadamente. */
export function lerPlanilhaCronograma(wb, XLSX) {
  const nome = wb.SheetNames.find(n => /cronograma/i.test(n));
  if (!nome) return { erro: "Esta planilha não tem a aba Cronograma." };
  const ws = wb.Sheets[nome], area = XLSX.utils.decode_range(ws["!ref"] || "A1"), cel = (l, c) => ws[XLSX.utils.encode_cell({ r: l, c })];
  const txt = (l, c) => { const x = cel(l, c); return x && x.v != null ? String(x.v).trim() : ""; };
  let cab = -1, colDesc = -1;
  for (let l = area.s.r; l <= Math.min(area.e.r, 40) && cab < 0; l++) for (let c = area.s.c; c <= area.e.c; c++) if (/^atividades?$/i.test(txt(l, c))) { cab = l; colDesc = c; break; }
  if (cab < 0) return { erro: "Não encontrei a coluna ATIVIDADE na aba Cronograma." };
  const semanas = []; for (let c = colDesc + 1; c <= area.e.c; c++) if (/^\d{1,3}$/.test(txt(cab, c))) semanas.push([c, Number(txt(cab, c))]);
  if (!semanas.length) return { erro: "Não encontrei as semanas na aba Cronograma." };
  const pintada = x => {
    if (!x) return false; if (x.v != null && String(x.v).trim()) return true;
    const cor = x.s && x.s.patternType && x.s.patternType !== "none" && x.s.fgColor && x.s.fgColor.rgb; if (!cor) return false;
    const n = parseInt(String(cor).slice(-6), 16); return .299 * (n >> 16) + .587 * (n >> 8 & 255) + .114 * (n & 255) < 222;   // cor de fundo bem clara não conta
  };
  const tarefas = [{ codigo: "1", tipo: "etapa", descricao: "Serviços da obra" }], semPrazo = [];
  for (let l = cab + 1; l <= area.e.r; l++) {
    const d = txt(l, colDesc); if (!d) break;
    const s = semanas.filter(([c]) => pintada(cel(l, c))).map(x => x[1]); if (!s.length) semPrazo.push(d);
    tarefas.push({ codigo: `1.${tarefas.length}`, pai: "1", tipo: "tarefa", descricao: d, ...(s.length ? { semIni: Math.min(...s), semFim: Math.max(...s) } : {}) });
  }
  if (tarefas.length < 2) return { erro: "A aba Cronograma não tem atividades." };
  if (semPrazo.length === tarefas.length - 1) return { erro: "Nenhuma semana está pintada na aba Cronograma." };
  const aba = wb.SheetNames.find(n => /^proposta$/i.test(n)), prop = aba && wb.Sheets[aba] && wb.Sheets[aba].F6;
  return { semPrazo, pk: { formato: "vs-pacote-obra", versao: 1, origem: { proposta: prop && prop.v != null ? String(prop.v) : "" }, obra: { nome: "Cronograma" }, cronograma: { semanas: Math.max(...semanas.map(x => x[1])) }, tarefas } };
}
/** Traz etapas, tarefas e prazos do orçamento (arquivo do pacote ou planilha da proposta) para uma obra que ainda não tem tarefas. */
function trazerCronograma() {
  const o = obraAtual(); if (!o || !pode().gerir || S.itens.length) return;
  let pk = null, semPrazo = [];
  abrirModal({ titulo: "Importar cronograma", largura: "640px",
    corpo: `<section class="cad-pk"><h4>Planilha da proposta ou arquivo do orçamento</h4><div class="go-dica">A planilha entra pela aba Cronograma, com as semanas pintadas. O arquivo “pacote-obra” traz também as etapas, as quantidades e os valores.</div>
      <label class="btn-export go-upload">Escolher arquivo<input type="file" id="tc-arq" accept=".json,.xlsx,.xlsm"></label><div id="tc-res"></div></section>
      <div class="fgf" style="margin-top:14px"><label class="fl" for="tc-ini">Início da obra</label><input type="date" id="tc-ini" value="${esc(o.inicioPrev || "")}"></div><div class="go-erro" id="tc-err"></div>`,
    rodape: `<button class="btn-cancel" onclick="GO.fecharModal()">Cancelar</button><button class="btn-save" id="tc-ok" disabled>Importar</button>` });
  const linhas = () => validarImportacao(pacoteParaLinhas(pk, $("tc-ini").value || null), { existentes: [], usuarios: S.usuarios });
  const mostrar = () => {
    if (!pk) return;
    const n = t => pk.tarefas.filter(x => (["etapa", "subetapa"].includes(x.tipo) ? x.tipo : "tarefa") === t).length;
    $("tc-res").innerHTML = `<div class="pk-t"><b>${esc((pk.origem || {}).proposta ? `Orçamento ${pk.origem.proposta}` : pk.obra.nome)}</b><span>${n("etapa") > 1 ? `${n("etapa")} etapas e ` : ""}${n("tarefa")} tarefas</span></div>${n("etapa") > 1 ? previaCronograma(pk, $("tc-ini").value || null) : previaCronograma({ ...pk, tarefas: pk.tarefas.filter(t => t.tipo === "tarefa").flatMap((t, i) => [{ codigo: String(i + 1), tipo: "etapa", descricao: t.descricao }, { ...t, codigo: `${i + 1}.1` }]) }, $("tc-ini").value || null)}${semPrazo.length ? `<div class="go-dica">Sem semana pintada, entram sem prazo: ${esc(semPrazo.join("; "))}.</div>` : ""}`;
  };
  $("tc-arq").onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    pk = null; $("tc-ok").disabled = true; $("tc-err").textContent = ""; $("tc-res").innerHTML = "";
    try {
      const planilha = /\.xls[xm]$/i.test(f.name), XLSX = planilha && await libXlsx();
      const r = planilha ? lerPlanilhaCronograma(XLSX.read(await f.arrayBuffer(), { type: "array", cellStyles: true }), XLSX) : lerPacote(JSON.parse(await f.text()));
      if (r.erro) throw new Error(r.erro);
      semPrazo = r.semPrazo || [];
      pk = r.pk; const v = linhas(), ruim = v.erroGeral || (v.linhas.find(L => L.erros.length) || { erros: [] }).erros[0];
      if (ruim) { pk = null; throw new Error(ruim); }
      mostrar(); $("tc-ok").disabled = false;
    } catch (err) { $("tc-err").textContent = err instanceof SyntaxError ? "Este arquivo não é a planilha da proposta nem o pacote do orçamento." : err.message; }
  };
  $("tc-ini").onchange = () => { $("tc-err").textContent = ""; mostrar(); };
  $("tc-ok").onclick = async () => {
    if (!$("tc-ini").value) { $("tc-err").textContent = "Informe o início da obra: os prazos saem dele."; return; }
    $("tc-ok").disabled = true;
    try {
      const inicio = $("tc-ini").value, v = linhas(), og = pk.origem || {}, cr = pk.cronograma || {};
      const res = await gravarItens(o.id, v.linhas, [], (f, proc, tot) => { $("tc-err").textContent = `${f} de ${tot} gravados…`; });
      const b = writeBatch(C.db);
      if (pode().admin && (!o.inicioPrev || !o.fimPrev)) b.update(doc(C.db, "obras", o.id), { inicioPrev: o.inicioPrev || inicio, fimPrev: o.fimPrev || (Number(cr.semanas) ? fimDaSemana(inicio, Number(cr.semanas)) : null), atualizadoEm: serverTimestamp() });
      regHist(b, o.id, { alvoTipo: "obra", alvoId: o.id, acao: "importar", resumo: `Cronograma do orçamento ${og.proposta || ""}: ${res.feitos} item(ns) incluído(s)`.replace("  ", " ") });
      await b.commit().catch(e => console.error(e));
      S.ui.cronAbertos = null; fecharModal(); toast(res.falhas.length ? `${res.falhas.length} item(ns) não entraram` : "Cronograma pronto"); desenhar();
    } catch (e) { $("tc-err").textContent = erroMsg(e); $("tc-ok").disabled = false; }
  };
}

// ---------- o orçamento mudou: a obra acompanha ----------
const comecou = t => !!(t.inicioReal || Number(t.percentual) > 0 || Number(t.qtdExecutada) > 0);
const parecidas = (a, b) => { const x = palavras(a), y = palavras(b); if (!x.size || !y.size) return 0; let n = 0; for (const p of x) if (y.has(p)) n++; return n / (x.size + y.size - n); };
/**
 * Compara as tarefas da obra com as linhas do orçamento novo (já validadas). O avanço nunca muda de tarefa.
 * remover = false quando não se sabe se a obra veio deste orçamento: nada é apagado.
 * Devolve { novas, mudam, saem, ficam, prazos, par, renum, antes, depois }. Puro — testado separadamente.
 */
export function compararOrcamento(itens, linhas, remover = true) {
  const chave = i => i.codigoKey || codigoKey(i.codigo), igual = t => semAcento(t).replace(/[^a-z0-9]+/g, " ").trim();
  const livres = new Set(itens), par = new Map(), porId = new Map(itens.map(i => [i.id, i])), linhaDe = new Map(linhas.map(L => [codigoKey(L.cod), L]));
  const casar = (L, i) => { par.set(L, i); livres.delete(i); };
  const paiOk = (L, i) => { const P = L.paiCod && linhaDe.get(codigoKey(L.paiCod)); return !P || (par.get(P) || {}).id === i.paiId; };
  // etapas primeiro, para as tarefas saberem de que etapa são
  for (const tipo of ["etapa", "subetapa", "tarefa"]) {
    const ls = linhas.filter(L => L.tipo === tipo), resto = () => ls.filter(L => !par.has(L)), cands = f => [...livres].filter(i => i.tipo === tipo && f(i));
    for (const L of resto()) { const i = cands(i => chave(i) === codigoKey(L.cod) && igual(i.descricao) === igual(L.descricao))[0]; if (i) casar(L, i); }
    for (const L of resto()) { const c = cands(i => igual(i.descricao) === igual(L.descricao)), i = c.find(i => paiOk(L, i)) || (c.length === 1 ? c[0] : null); if (i) casar(L, i); }
    for (const L of resto()) { const i = cands(i => chave(i) === codigoKey(L.cod) && parecidas(i.descricao, L.descricao) >= .4)[0]; if (i) casar(L, i); }
    for (const L of resto()) { const c = cands(i => paiOk(L, i)).map(i => [i, parecidas(i.descricao, L.descricao)]).sort((a, b) => b[1] - a[1]); if (c.length && c[0][1] >= .65 && (c.length < 2 || c[0][1] - c[1][1] > .1)) casar(L, c[0][0]); }
  }
  const novas = linhas.filter(L => !par.has(L));
  const tem = i => itens.some(x => x.paiId === i.id && livres.has(x) && !sai(x));   // ainda guarda alguma tarefa que fica
  function sai(i) { return remover && livres.has(i) && !!i.importado && !i.ultimoLanc && !comecou(i) && !tem(i); }
  const saem = [...livres].filter(sai), ficam = [...livres].filter(i => !sai(i) && i.tipo === "tarefa" && i.importado && remover);
  // quem fica e perdeu o código para uma tarefa do orçamento ganha o próximo número livre
  const usados = new Set(linhas.map(L => codigoKey(L.cod))), renum = new Map(), sobram = [...livres].filter(i => !sai(i));
  sobram.forEach(i => { if (!usados.has(chave(i))) usados.add(chave(i)); else renum.set(i.id, null); });
  for (const id of renum.keys()) {
    const i = porId.get(id), base = i.codigo.includes(".") ? i.codigo.slice(0, i.codigo.lastIndexOf(".") + 1) : ""; let n = 1;
    const largura = i.codigo.slice(base.length).length, cod = () => base + String(n).padStart(largura, "0");
    while (usados.has(codigoKey(cod()))) n++;
    renum.set(id, cod()); usados.add(codigoKey(cod()));
  }
  const mudam = [], prazos = [];
  for (const [L, i] of par) {
    const c = {}, alertas = [], P = L.paiCod && linhaDe.get(codigoKey(L.paiCod)), pai = P ? par.get(P) || null : null;
    if (i.descricao !== L.descricao) c.descricao = L.descricao;
    if (chave(i) !== codigoKey(L.cod)) c.codigo = L.cod;
    if (P ? !pai || pai.id !== i.paiId : !!i.paiId) c.pai = true;
    if (L.tipo === "tarefa") {
      if (L.pesoN != null && Math.abs((Number(i.peso) || 0) - L.pesoN) >= .005) c.peso = L.pesoN;
      const modo = i.modo || "manual", mesma = modo === L.modo && (modo !== "producao" || i.unidade === L.unidade);
      if (!mesma && comecou(i)) alertas.push("A unidade mudou, mas a tarefa já começou: a quantidade ficou como estava.");
      else {
        if (!mesma) { c.modo = L.modo; c.unidade = L.modo === "producao" ? L.unidade : ""; }
        if (L.modo === "producao" ? Math.abs((Number(i.qtdPrevista) || 0) - L.qtdPrevista) > 1e-9 : !mesma) c.qtdPrevista = L.modo === "producao" ? L.qtdPrevista : null;
      }
      if (!comecou(i) && L.inicioPrev && L.fimPrev && (i.inicioPrev !== L.inicioPrev || i.fimPrev !== L.fimPrev)) prazos.push({ i, L });
    }
    if (Object.keys(c).length || alertas.length) mudam.push({ i, L, c, alertas });
  }
  const soma = l => Math.round(l.reduce((a, x) => a + (Number(x) || 0), 0) * 100) / 100, ts = l => l.filter(i => i.tipo === "tarefa");
  return { novas, mudam, saem, ficam, prazos, par, renum, antes: soma(ts(itens).map(i => i.peso)), depois: soma([...linhas.filter(L => L.tipo === "tarefa").map(L => L.pesoN ?? par.get(L)?.peso), ...ts(sobram).map(i => i.peso)]) };
}
const numeroOrc = v => { const m = String(v || "").match(/(\d{1,4})\s*[\/.-]\s*(\d{2,4})/); return m ? `${Number(m[1])}/${m[2].slice(-2)}` : ""; };
/** Abre a comparação. pronto = pacote que já veio do Comercial. */
async function atualizarOrcamento(pronto = null) {
  const o = obraAtual(); if (!o || !pode().gerir) return;
  let pk = null, cmp = null;
  abrirModal({ titulo: "O orçamento mudou", largura: "760px",
    corpo: `<div id="ao-arq-box"><p class="go-dica" style="margin-top:0">Escolha o arquivo “pacote-obra” do orçamento novo. Antes de mudar qualquer coisa, o sistema mostra o que ficou diferente.</p><label class="btn-export go-upload">Escolher arquivo<input type="file" id="ao-arq" accept=".json"></label></div><div id="ao-res"></div>`,
    rodape: `<div class="go-erro" id="ao-err" style="flex:1"></div><button class="btn-cancel" onclick="GO.fecharModal()">Cancelar</button><button class="btn-save" id="ao-ok" disabled>Atualizar a obra</button>` });
  const dinheiro = v => BRL.format(Number(v) || 0), lista = (t, l, f, cls = "") => l.length ? `<details class="ao-g ${cls}" ${l.length <= 12 ? "open" : ""}><summary>${t} <span>${l.length}</span></summary>${l.map(f).join("")}</details>` : "";
  const linha = (cod, desc, det, v = "") => `<div class="ao-l"><b>${esc(cod)}</b><span>${esc(desc)}${det ? `<small>${det}</small>` : ""}</span><em>${v}</em></div>`;
  const abrir = async (txt) => {
    $("ao-err").textContent = ""; $("ao-res").innerHTML = ""; $("ao-ok").disabled = true;
    try {
      const r = lerPacote(typeof txt === "string" ? JSON.parse(txt) : txt); if (r.erro) throw new Error(r.erro);
      const dele = numeroOrc((r.pk.origem || {}).proposta), daObra = numeroOrc((o.origemOrcamento || {}).proposta);
      if (dele && daObra && dele !== daObra) throw new Error(`Este arquivo é do orçamento ${r.pk.origem.proposta}, e as tarefas desta obra vieram do ${o.origemOrcamento.proposta}. Nada foi mudado.`);
      const v = validarImportacao(pacoteParaLinhas(r.pk, o.inicioPrev || null), { existentes: [], usuarios: S.usuarios }), ruim = v.erroGeral || (v.linhas.find(L => L.erros.length) || { erros: [] }).erros[0];
      if (ruim) throw new Error(ruim);
      pk = r.pk; cmp = compararOrcamento(S.itens, v.linhas, !!(dele && dele === daObra));
      mostrar();
    } catch (e) { $("ao-err").textContent = e instanceof SyntaxError ? "Não consegui ler este arquivo. Escolha o que começa com “pacote-obra”." : e.message; }
  };
  const mostrar = () => {
    const C1 = cmp, dif = Math.round((C1.depois - C1.antes) * 100) / 100, so = C1.mudam.filter(m => !m.alertas.length && Object.keys(m.c).every(k => ["codigo", "pai"].includes(k))), reais = C1.mudam.filter(m => !so.includes(m));
    const nada = !C1.novas.length && !C1.mudam.length && !C1.saem.length && !C1.prazos.length;
    $("ao-arq-box").hidden = true; $("ao-ok").disabled = nada;
    const oque = m => { const i = m.i, c = m.c, p = [];
      if (c.descricao) p.push(`Antes: ${esc(i.descricao)}`);
      if ("qtdPrevista" in c) { p.push(`Quantidade: ${i.qtdPrevista ? `${fmtNum(i.qtdPrevista)} ${esc(i.unidade || "")}` : "sem"} → ${c.qtdPrevista ? `${fmtNum(c.qtdPrevista)} ${esc(c.unidade ?? i.unidade ?? "")}` : "sem"}`);
        const a = calcAvanco(i)?.avanco ?? 0, b = calcAvanco({ ...i, ...c })?.avanco ?? 0; if (a > 0 && Math.round(a) !== Math.round(b)) p.push(`O feito é o mesmo; a porcentagem vai de ${fmtPct(Math.round(a))} para ${fmtPct(Math.round(b))}`); }
      if ("peso" in c) p.push(`Valor: ${dinheiro(i.peso)} → ${dinheiro(c.peso)}`);
      return [...p, ...m.alertas].join("<br>"); };
    $("ao-res").innerHTML = `<div class="ao-t"><div><small>Valor na obra</small><b>${dinheiro(C1.antes)}</b></div><i aria-hidden="true">→</i><div><small>Com o orçamento novo</small><b>${dinheiro(C1.depois)}</b></div>${dif ? `<span class="${dif > 0 ? "m" : ""}">${dif > 0 ? "+" : "−"} ${dinheiro(Math.abs(dif))}</span>` : `<span>Mesmo valor</span>`}</div>
      ${nada ? `<p class="ob-nada">Nada mudou nas tarefas. A obra já está igual a este orçamento.</p>` : ""}
      ${lista("Entram na obra", C1.novas, L => linha(L.cod, L.tipo === "tarefa" ? L.descricao : `Etapa: ${L.descricao}`, L.tipo === "tarefa" && L.qtdPrevista ? `${fmtNum(L.qtdPrevista)} ${esc(L.unidade)}` : "", L.pesoN ? dinheiro(L.pesoN) : ""))}
      ${lista("Mudam", reais, m => linha(m.L.cod, m.L.descricao, oque(m)))}
      ${lista("Saem da obra", C1.saem, i => linha(i.codigo, i.tipo === "tarefa" ? i.descricao : `Etapa: ${i.descricao}`, "", i.peso ? dinheiro(i.peso) : ""))}
      ${lista("Saíram do orçamento, mas já têm avanço: ficam na obra", C1.ficam, i => linha(C1.renum.get(i.id) || i.codigo, i.descricao, `${fmtPct(Math.round(calcAvanco(i)?.avanco ?? 0))} pronto`, i.peso ? dinheiro(i.peso) : ""), "av")}
      ${so.length ? `<p class="go-dica">${so.length === 1 ? "1 item só muda" : `${so.length} itens só mudam`} de número ou de etapa.</p>` : ""}
      ${C1.prazos.length ? `<label class="ao-p"><input type="checkbox" id="ao-prazos"><span>Usar também os prazos do orçamento novo<small>${C1.prazos.length === 1 ? "1 tarefa muda" : `${C1.prazos.length} tarefas mudam`} de data. As que já começaram não mudam.</small></span></label>` : ""}
      ${nada ? "" : `<p class="go-dica">O avanço já lançado, os RDOs e as medições continuam guardados.</p>`}`;
    const ch = $("ao-prazos"), soPrazo = !C1.novas.length && !C1.mudam.length && !C1.saem.length;
    if (ch) { if (soPrazo) $("ao-ok").disabled = true; ch.onchange = () => { if (soPrazo) $("ao-ok").disabled = !ch.checked; }; }
  };
  $("ao-arq").onchange = async e => { const f = e.target.files[0]; if (f) await abrir(await f.text()); e.target.value = ""; };
  $("ao-ok").onclick = async () => {
    $("ao-ok").disabled = true; const comPrazos = !!$("ao-prazos")?.checked;
    try {
      await gravarOrcamento(o, pk, cmp, comPrazos, (f, t) => { $("ao-err").textContent = `${f} de ${t} gravados…`; });
      S.ui.cronAbertos = null; fecharModal(); toast("Obra atualizada pelo orçamento"); desenhar();
    } catch (e) { console.error(e); $("ao-err").textContent = `${erroMsg(e)} Abra o arquivo de novo para terminar: o que já entrou não se repete.`; }
  };
  if (pronto) { $("ao-arq-box").hidden = true; await abrir(pronto); }
}
async function gravarOrcamento(o, pk, cmp, comPrazos, aoProgresso) {
  const { novas, mudam, saem, prazos, par, renum } = cmp, por = new Map(S.itens.map(i => [i.id, i])), chave = i => i.codigoKey || codigoKey(i.codigo);
  const muda = new Map(mudam.map(m => [m.i.id, m])), idDe = new Map(), ordens = new Map();
  for (const [L, i] of par) idDe.set(codigoKey(L.cod), i.id);
  for (const L of novas) idDe.set(codigoKey(L.cod), doc(COL("itens")).id);
  const paiDe = L => L.paiCod ? idDe.get(codigoKey(L.paiCod)) : null, prox = p => { const v = (ordens.get(p || "") || 0) + 1000; ordens.set(p || "", v); return v; };
  const ordem = new Map([...par.keys(), ...novas].sort((a, b) => a.n - b.n).map(L => [L, prox(paiDe(L))]));
  const grava = [];   // cada entrada mexe em um item; o código novo entra na mesma gravação do item
  for (const L of novas) grava.push([0, b => { b.set(R("codigos", codigoKey(L.cod)), { itemId: idDe.get(codigoKey(L.cod)), codigo: L.cod }); b.set(R("itens", idDe.get(codigoKey(L.cod))), itemImportado(L, paiDe(L), ordem.get(L))); }]);
  const datas = new Map(comPrazos ? prazos.map(p => [p.i.id, { inicioPrev: p.L.inicioPrev, fimPrev: p.L.fimPrev }]) : []);
  const editar = (i, d) => grava.push([1, b => {
    if (d.codigoKey) b.set(R("codigos", d.codigoKey), { itemId: i.id, codigo: d.codigo });
    b.update(R("itens", i.id), { ...d, atualizadoEm: serverTimestamp(), atualizadoPor: uid() });
    const c = diffCampos(i, { ...i, ...d }, ["codigo", "descricao", "qtdPrevista", "unidade", "peso", "inicioPrev", "fimPrev"]);
    if (c && Object.keys(c).length) regHist(b, o.id, { alvoTipo: "item", alvoId: i.id, acao: "editar", resumo: `Atualizada pelo orçamento ${(pk.origem || {}).proposta || ""}`.trim(), campos: c });
  }]);
  for (const [L, i] of par) {
    const c = muda.get(i.id)?.c || {}, d = { ...datas.get(i.id) };
    for (const k of ["descricao", "peso", "modo", "unidade", "qtdPrevista"]) if (k in c) d[k] = c[k];
    if (c.codigo) Object.assign(d, { codigo: c.codigo, codigoKey: codigoKey(c.codigo) });
    if (c.pai) d.paiId = paiDe(L);
    if ((novas.length || c.pai || c.codigo) && i.ordem !== ordem.get(L)) d.ordem = ordem.get(L);
    if (Object.keys(d).length) editar(i, d);
  }
  for (const [id, cod] of renum) editar(por.get(id), { codigo: cod, codigoKey: codigoKey(cod) });
  // 1º: tira o que saiu e solta os números que trocam de dono; 2º: grava o resto
  const sai = new Set(saem.map(i => i.id)), solta = new Set([...saem.map(chave), ...mudam.filter(m => m.c.codigo).map(m => chave(m.i)), ...[...renum.keys()].map(id => chave(por.get(id)))]);
  const fase1 = [...[...solta].map(k => b => b.delete(R("codigos", k))), ...saem.map(i => b => { b.delete(R("itens", i.id)); regHist(b, o.id, { alvoTipo: "item", alvoId: i.id, acao: "excluir", resumo: `${TIPOS[i.tipo]} ${i.codigo} saiu do orçamento`, campos: { descricao: { antes: i.descricao, depois: null } } }); })];
  const total = fase1.length + grava.length; let feitos = 0;
  const gravarTodos = async l => { for (let k = 0; k < l.length; k += LOTE_IMPORT) { const b = writeBatch(C.db), parte = l.slice(k, k + LOTE_IMPORT); parte.forEach(f => f(b)); await b.commit(); feitos += parte.length; aoProgresso(feitos, total); } };
  await gravarTodos(fase1);
  await gravarTodos(grava.sort((a, b) => a[0] - b[0]).map(g => g[1]));
  const b = writeBatch(C.db), og = pk.origem || {}, cr = pk.cronograma || {};
  regHist(b, o.id, { alvoTipo: "obra", alvoId: o.id, acao: "importar", resumo: `Orçamento ${og.proposta || ""} atualizado: ${novas.length} entram, ${mudam.length} mudam, ${sai.size} saem`.replace("  ", " ") });
  if (pode().admin) b.update(doc(C.db, "obras", o.id), { origemOrcamento: { ...(o.origemOrcamento || {}), proposta: String(og.proposta || (o.origemOrcamento || {}).proposta || ""), cliente: String(og.cliente || (o.origemOrcamento || {}).cliente || ""), arquivo: String(og.arquivo || ""), data: String(og.data || ""), valorGlobal: Number(og.valorGlobal) || null },
    ...(comPrazos && o.inicioPrev && Number(cr.semanas) ? { fimPrev: fimDaSemana(o.inicioPrev, Number(cr.semanas)) } : {}), atualizadoEm: serverTimestamp() });
  await b.commit();
}
/** Chamada pelo Comercial depois de importar o orçamento novo de uma proposta que já tem obra. */
async function obraPeloOrcamento(obraId, texto) {
  location.hash = `#acompanhamento/${encodeURIComponent(obraId)}/tarefas`;
  for (let i = 0; i < 60 && !(S.obraId === obraId && S.itensProntos && S.modelo); i++) await new Promise(r => setTimeout(r, 200));
  if (S.obraId !== obraId || !S.itensProntos) return;
  if (!S.itens.length) { toast("Esta obra ainda não tem tarefas: use Importar"); return; }
  await atualizarOrcamento(texto);
}

// ---------- criar e editar o cronograma ----------
/**
 * Muda as datas de uma ou mais tarefas (grupo) e empurra, ou adianta, os mesmos dias em tudo que começava depois delas.
 * Tarefa que já começou não é empurrada. Devolve Map id → { inicioPrev, fimPrev }, só com o que mudou. Puro — testado separadamente.
 */
export function moverPrazos(tarefas, novas, junto = true) {
  const out = new Map(), por = new Map(tarefas.map(t => [t.id, t]));
  const mudar = (t, a, b) => { if ((t.inicioPrev || null) !== (a || null) || (t.fimPrev || null) !== (b || null)) out.set(t.id, { inicioPrev: a || null, fimPrev: b || null }); };
  for (const [id, n] of novas) mudar(por.get(id), n.inicioPrev, n.fimPrev);
  const antes = maxData([...novas.keys()].map(id => por.get(id).fimPrev)), depois = maxData([...novas.values()].map(n => n.fimPrev));
  const dias = junto && antes && depois ? diasEntre(antes, depois) : 0;
  if (dias) for (const t of tarefas) if (!novas.has(t.id) && !comecou(t) && t.inicioPrev && t.fimPrev && t.inicioPrev > antes) mudar(t, somaDias(t.inicioPrev, dias), somaDias(t.fimPrev, dias));
  return out;
}
/** Grava os prazos novos e, para o administrador, acerta o término da obra. */
async function gravarPrazos(mud, resumo) {
  const o = obraAtual(), lista = [...mud], antigas = new Map(S.itens.map(i => [i.id, i]));
  const ultima = f => maxData(S.itens.filter(i => i.tipo === "tarefa").map(f)), a = ultima(i => i.fimPrev), b = ultima(i => mud.has(i.id) ? mud.get(i.id).fimPrev : i.fimPrev);
  for (let i = 0; i < Math.max(1, lista.length); i += 400) {
    const lote = writeBatch(C.db);
    lista.slice(i, i + 400).forEach(([id, d]) => lote.update(R("itens", id), { ...d, atualizadoEm: serverTimestamp(), atualizadoPor: uid() }));
    if (!i) {
      regHist(lote, o.id, { alvoTipo: "obra", alvoId: o.id, acao: "editar", resumo });
      lista.slice(0, 40).forEach(([id, d]) => regHist(lote, o.id, { alvoTipo: "item", alvoId: id, acao: "editar", resumo: `Prazo da tarefa ${antigas.get(id).codigo} alterado`, campos: diffCampos(antigas.get(id), d, ["inicioPrev", "fimPrev"]) }));
      if (pode().admin && a && b && a !== b && o.fimPrev) lote.update(doc(C.db, "obras", o.id), { fimPrev: somaDias(o.fimPrev, diasEntre(a, b)), atualizadoEm: serverTimestamp() });
    }
    await lote.commit();
  }
}
let _seqEd = 0;
function editarCronograma() {
  if (!pode().gerir) return;
  const M = S.modelo, linhas = [];
  const andar = ids => ids.forEach(id => { const d = M.der.get(id); linhas.push({ id, tipo: d.tipo, codigo: d.codigo, descricao: d.descricao, paiId: d.paiId || null, nivel: d.nivel, inicioPrev: d.inicioPrev || null, fimPrev: d.fimPrev || null, inicioReal: d.inicioReal, percentual: d.percentual, qtdExecutada: d.qtdExecutada, lancada: !!d.ultimoLanc }); andar(d.filhos); });
  andar(M.raiz);
  S.ui.cronEd = { linhas, junto: true, inicio: obraAtual().inicioPrev || minData(linhas.map(l => l.inicioPrev)) || hojeISO(), antes: linhas.map(l => ({ ...l })), passos: [] };
  if (!linhas.length) { novaLinhaEd("etapa"); return; }
  renderEditorCron();
}
const mudouEd = () => { const m = mudancasEd(); return m.novas.some(l => l.descricao.trim()) || m.tiradas.length + m.nomes.length + m.prazos.length > 0; };
const tarefasEd = () => S.ui.cronEd.linhas.filter(l => l.tipo === "tarefa");
const guardarPasso = () => { const e = S.ui.cronEd; e.passos.push(e.linhas.map(l => ({ ...l }))); if (e.passos.length > 50) e.passos.shift(); };
/** Linhas de dentro de uma etapa ou subetapa, em qualquer nível. */
const dentroEd = id => { const L = S.ui.cronEd.linhas, r = []; const v = p => L.forEach(l => { if (l.paiId === p) { r.push(l); v(l.id); } }); v(id); return r; };
const diaUtil = d => new Date(d + "T12:00").getDay() === 0 ? somaDias(d, 1) : d;
function novaLinhaEd(tipo, paiId = null) {
  const e = S.ui.cronEd, L = e.linhas; guardarPasso();
  const nova = { id: `novo-${++_seqEd}`, novo: true, tipo, paiId, nivel: 0, descricao: "", inicioPrev: null, fimPrev: null };
  if (tipo === "tarefa") {
    const pai = L.find(l => l.id === paiId), dentro = dentroEd(paiId), fim = maxData(dentro.map(l => l.fimPrev)) || maxData(L.map(l => l.fimPrev));
    nova.nivel = pai.nivel + 1; nova.inicioPrev = fim ? diaUtil(somaDias(fim, 1)) : e.inicio; nova.fimPrev = somaDias(nova.inicioPrev, 5);
    L.splice(L.indexOf(dentro[dentro.length - 1] || pai) + 1, 0, nova);
  } else L.push(nova);
  renderEditorCron(`${nova.id}|descricao`);
}
function mudancasEd() {
  const e = S.ui.cronEd, antes = new Map(e.antes.map(l => [l.id, l])), agora = new Set(e.linhas.map(l => l.id));
  return { novas: e.linhas.filter(l => l.novo), tiradas: e.antes.filter(l => !agora.has(l.id)),
    nomes: e.linhas.filter(l => !l.novo && l.descricao.trim() !== antes.get(l.id).descricao),
    prazos: e.linhas.filter(l => !l.novo && l.tipo === "tarefa" && (l.inicioPrev !== antes.get(l.id).inicioPrev || l.fimPrev !== antes.get(l.id).fimPrev)) };
}
function mudarDataEd(id, campo, valor) {
  const e = S.ui.cronEd, chave = `${id}|${campo}`, novas = new Map(); let aviso = "";
  // enquanto a pessoa ainda está no mesmo campo (digitando a data), a conta sai sempre das datas de antes
  if (e.base && e.base.chave === chave) e.linhas.forEach((x, i) => Object.assign(x, e.base.datas[i]));
  else { guardarPasso(); e.base = { chave, datas: e.linhas.map(x => ({ inicioPrev: x.inicioPrev, fimPrev: x.fimPrev })) }; }
  const l = e.linhas.find(x => x.id === id);
  if (l.tipo === "tarefa") {
    let a = l.inicioPrev, b = l.fimPrev; const dur = a && b ? diasEntre(a, b) : 5;
    if (campo === "inicioPrev") { a = valor || null; b = a && somaDias(a, dur); }
    else if (campo === "fimPrev") { b = valor || null; if (b && !a) a = b; }
    else { const n = Math.round(Number(valor)); if (n >= 1 && n <= 3650) { a = a || e.inicio; b = somaDias(a, n - 1); } }
    if (a && b && b < a) { aviso = "O término não pode ser antes do começo."; } else novas.set(id, { inicioPrev: a, fimPrev: b });
  } else {   // a etapa inteira anda junto
    const ts = dentroEd(id).filter(t => t.tipo === "tarefa" && t.inicioPrev && t.fimPrev), ini = minData(ts.map(t => t.inicioPrev));
    if (ini && valor) { const n = diasEntre(ini, valor); ts.filter(t => !comecou(t)).forEach(t => novas.set(t.id, { inicioPrev: somaDias(t.inicioPrev, n), fimPrev: somaDias(t.fimPrev, n) })); if (ts.some(comecou)) aviso = "As tarefas que já começaram ficaram na mesma data."; }
  }
  if (novas.size) { const m = moverPrazos(tarefasEd(), novas, e.junto); for (const x of e.linhas) if (m.has(x.id)) Object.assign(x, m.get(x.id)); }
  e.aviso = aviso;
  renderEditorCron();
}
/** Atualiza a tela sem recriar o que não mudou, para não atrapalhar quem está digitando. */
function casar(velho, novo) {
  if (velho.nodeName !== novo.nodeName || velho.childNodes.length !== novo.childNodes.length) { velho.replaceWith(novo); return; }
  if (velho.nodeType === 3) { if (velho.data !== novo.data) velho.data = novo.data; return; }
  for (const a of [...velho.attributes]) if (!novo.hasAttribute(a.name)) velho.removeAttribute(a.name);
  if (velho.nodeName === "INPUT" && velho !== document.activeElement && velho.type !== "checkbox" && velho.value !== novo.value) velho.value = novo.value;
  for (const a of novo.attributes) if (velho.getAttribute(a.name) !== a.value && !(velho === document.activeElement && a.name === "value")) velho.setAttribute(a.name, a.value);
  const filhos = [...novo.childNodes]; [...velho.childNodes].forEach((v, i) => casar(v, filhos[i]));
}
function renderEditorCron(foco) {
  const e = S.ui.cronEd, o = obraAtual(), L = e.linhas;
  const datas = tarefasEd().flatMap(t => [t.inicioPrev, t.fimPrev]).filter(Boolean).sort(), ini = datas[0] || e.inicio, total = Math.max(14, diasEntre(ini, datas[datas.length - 1] || ini) + 1);
  const m = mudancasEd(), mudou = new Set(m.prazos.map(l => l.id)), n = m.novas.length + m.tiradas.length + m.nomes.length + m.prazos.length;
  const f1 = maxData(e.antes.map(l => l.tipo === "tarefa" ? l.fimPrev : null)), f2 = datas.length ? maxData(tarefasEd().map(t => t.fimPrev)) : null;
  const partes = [[m.novas.length, "linha nova", "linhas novas"], [m.prazos.length, "prazo mudou", "prazos mudaram"], [m.nomes.length, "nome mudou", "nomes mudaram"], [m.tiradas.length, "linha sai", "linhas saem"]].filter(x => x[0]).map(([q, a, b]) => `${q} ${q === 1 ? a : b}`);
  const linha = l => {
    const grupo = l.tipo !== "tarefa", ts = grupo ? dentroEd(l.id).filter(t => t.tipo === "tarefa") : [l];
    const a = minData(ts.map(t => t.inicioPrev)), b = maxData(ts.map(t => t.fimPrev)), k = esc(l.id);
    const x = a && b ? diasEntre(ini, a) / total * 100 : 0, w = a && b ? (diasEntre(a, b) + 1) / total * 100 : 0, trava = !grupo && comecou(l);
    return `<div class="ce-l ${grupo ? "g" : ""} ${mudou.has(l.id) ? "m" : ""}" style="--n:${l.nivel}">
      <input class="ce-n" data-ed="${k}|descricao" maxlength="300" value="${esc(l.descricao)}" placeholder="${grupo ? "Nome da etapa" : "Nome da tarefa"}" aria-label="${grupo ? "Nome da etapa" : "Nome da tarefa"}">
      <input type="date" data-ed="${k}|inicioPrev" value="${a || ""}" aria-label="Começa" ${grupo && !a ? "disabled" : ""}>
      ${grupo ? `<span class="ce-d">${a && b ? diasEntre(a, b) + 1 : ""}</span><span class="ce-f">${b ? fmtData(b) : ""}</span>` : `<input type="number" min="1" max="3650" data-ed="${k}|dias" value="${a && b ? diasEntre(a, b) + 1 : ""}" aria-label="Dias"><input type="date" data-ed="${k}|fimPrev" value="${b || ""}" aria-label="Termina">`}
      <span class="cg-b">${w ? `<i class="${grupo ? "g" : ""}" style="left:${x}%;width:${Math.max(.8, w)}%">${grupo ? "" : `<u style="width:${trava ? 100 : 0}%"></u>`}</i>` : ""}</span>
      <span class="ce-x">${grupo ? `<button class="fn-link" onclick="GO.novaLinhaEd('tarefa','${k}')">+ Tarefa</button>` : ""}${l.lancada || (grupo && dentroEd(l.id).some(t => t.lancada || comecou(t))) || trava ? "" : `<button class="ce-r" title="Tirar" aria-label="Tirar ${esc(l.descricao)}" onclick="GO.tirarLinhaEd('${k}')">×</button>`}</span></div>`;
  };
  const caixa = document.createElement("div");
  caixa.innerHTML = `<section class="go-sec ce">
    <div class="cg-t"><h3>${e.antes.length ? "Editar cronograma" : "Criar cronograma"}</h3><span class="go-flex"></span><label class="go-chk"><input type="checkbox" id="ce-junto" ${e.junto ? "checked" : ""}> Mover junto o que vem depois</label></div>
    <div class="ce-g"><div class="ce-l ce-h"><span>Etapa ou tarefa</span><span>Começa</span><span>Dias</span><span>Termina</span><span></span><span></span></div>${L.map(linha).join("")}</div>
    <button class="btn-export" onclick="GO.novaLinhaEd('etapa')">+ Etapa</button>
    <div class="go-erro" id="ce-err">${esc(e.aviso || "")}</div>
    <div class="ce-b"><div><b>${n ? partes.join(", ") : "Nada mudou ainda"}</b>${f2 && f1 !== f2 ? `<span>${f1 ? `A última tarefa passa de ${fmtData(f1)} para ${fmtData(f2)}` : `Termina em ${fmtData(f2)}`}</span>` : ""}</div>
      ${e.passos.length ? `<button class="btn-export" onclick="GO.desfazerEd()">Desfazer</button>` : ""}<button class="btn-cancel" onclick="GO.sairEd()">${n ? "Descartar" : "Fechar"}</button><button class="btn-save" id="ce-ok" onclick="GO.salvarEd()">Salvar</button></div></section>`;
  const tela = $("obra-corpo").querySelector(".ce");
  if (tela && $("obra-corpo").children.length === 1) casar(tela, caixa.firstElementChild); else $("obra-corpo").replaceChildren(caixa.firstElementChild);
  $("ce-junto").onchange = ev => { e.junto = ev.target.checked; };
  const corpo = $("obra-corpo").querySelector(".ce-g");
  corpo.onchange = ev => {
    const [id, campo] = (ev.target.dataset.ed || "").split("|"); if (!campo) return;
    if (campo === "descricao") { const l = L.find(x => x.id === id); if (l.descricao !== ev.target.value) { guardarPasso(); l.descricao = ev.target.value; renderEditorCron(); } }
    else if (ev.target.value && (campo === "dias" || ev.target.value > "2000")) mudarDataEd(id, campo, ev.target.value);
  };
  if (!corpo.dataset.ok) { corpo.dataset.ok = "1"; corpo.addEventListener("focusout", () => { if (S.ui.cronEd) S.ui.cronEd.base = null; setTimeout(() => S.ui.cronEd && $("ce-ok") && renderEditorCron(), 0); }); }
  corpo.onkeydown = ev => {   // Enter no nome da tarefa abre a próxima
    if (ev.key !== "Enter") return;
    const [id, campo] = (ev.target.dataset.ed || "").split("|"), l = L.find(x => x.id === id); if (campo !== "descricao" || !l) return;
    ev.preventDefault(); if (!ev.target.value.trim()) return;
    if (l.descricao !== ev.target.value) { guardarPasso(); l.descricao = ev.target.value; }
    novaLinhaEd("tarefa", l.tipo === "tarefa" ? l.paiId : l.id);
  };
  const alvo = foco && corpo.querySelector(`[data-ed="${CSS.escape(foco)}"]`); if (alvo) alvo.focus();
}
async function salvarEd() {
  const e = S.ui.cronEd, m = mudancasEd(), erro = t => { $("ce-err").textContent = t; };
  if (!(m.novas.length + m.tiradas.length + m.nomes.length + m.prazos.length)) { S.ui.cronEd = null; desenhar(); return; }
  if (e.linhas.some(l => !l.descricao.trim())) { erro("Há linha sem nome. Escreva o nome ou tire a linha."); return; }
  if (m.tiradas.length) {
    const ok = await perguntar("Tirar do cronograma", `${m.tiradas.length === 1 ? `<b>${esc(m.tiradas[0].descricao)}</b> será apagada` : `<b>${m.tiradas.length} linhas</b> serão apagadas`}. Isso não pode ser desfeito depois de salvar.`, { botao: "Apagar e salvar", perigo: true });
    if (ok === null) return;
  }
  $("ce-ok").disabled = true; const o = obraAtual();
  try {
    // linhas novas ganham o próximo código livre da etapa
    if (m.novas.length) {
      const usados = new Set(S.itens.map(i => codigoKey(i.codigo))), cod = new Map(e.linhas.filter(l => !l.novo).map(l => [l.id, l.codigo]));
      const livre = base => { let k = 1; while (usados.has(codigoKey(base + k)) || usados.has(codigoKey(base + pad(k)))) k++; usados.add(codigoKey(base + k)); return base + k; };
      const linhas = m.novas.map((l, i) => { const c = livre(l.paiId ? cod.get(l.paiId) + "." : ""); cod.set(l.id, c); return { n: i, cod: c, tipo: l.tipo, descricao: l.descricao.trim(), paiCod: l.paiId ? cod.get(l.paiId) : null, inicioPrev: l.inicioPrev, fimPrev: l.fimPrev, modo: "manual", pesoN: null, obs: "" }; });
      const r = await gravarItens(o.id, linhas, S.itens); if (r.falhas.length) throw new Error(`${r.falhas.length} linha(s) não foram gravadas: ${r.falhas[0]}`);
    }
    for (let i = 0; i < m.nomes.length; i += 100) {
      const b = writeBatch(C.db);
      m.nomes.slice(i, i + 100).forEach(l => { b.update(R("itens", l.id), { descricao: l.descricao.trim(), atualizadoEm: serverTimestamp(), atualizadoPor: uid() }); regHist(b, o.id, { alvoTipo: "item", alvoId: l.id, acao: "editar", resumo: `${TIPOS[l.tipo]} ${l.codigo} alterada` }); });
      await b.commit();
    }
    for (let i = 0; i < m.tiradas.length; i += 100) {
      const b = writeBatch(C.db);
      m.tiradas.slice(i, i + 100).forEach(l => { b.delete(R("itens", l.id)); b.delete(R("codigos", codigoKey(l.codigo))); regHist(b, o.id, { alvoTipo: "item", alvoId: l.id, acao: "excluir", resumo: `${TIPOS[l.tipo]} ${l.codigo} excluída`, campos: { descricao: { antes: l.descricao, depois: null } } }); });
      await b.commit();
    }
    if (m.prazos.length) await gravarPrazos(new Map(m.prazos.map(l => [l.id, { inicioPrev: l.inicioPrev, fimPrev: l.fimPrev }])), `Cronograma: ${m.prazos.length} prazo(s) alterado(s)`);
    const ts = tarefasEd();
    if (pode().admin && ts.length && (!o.inicioPrev || !o.fimPrev)) await updateDoc(doc(C.db, "obras", o.id), { inicioPrev: o.inicioPrev || minData(ts.map(t => t.inicioPrev)), fimPrev: o.fimPrev || maxData(ts.map(t => t.fimPrev)), atualizadoEm: serverTimestamp() });
    S.ui.cronEd = null; S.ui.cronAbertos = null; S.ui.visao = "cron"; toast("Cronograma salvo"); desenhar();
  } catch (x) { console.error(x); if ($("ce-err")) { erro(erroMsg(x)); $("ce-ok").disabled = false; } }
}

function renderTarefas() {
  if (S.ui.cronEd) return renderEditorCron();
  if ((S.ui.visao ||= "cron") === "cron") return renderCronograma();
  const P = pode(), u = S.ui, M = S.modelo;
  const etapas = M.raiz.map(id => M.der.get(id)).filter(d => d.tipo === "etapa");
  const resps = [...new Set(S.itens.map(i => i.responsavelUid).filter(Boolean))];
  $("obra-corpo").innerHTML = `
  <div class="go-toolbar">
    <input class="go-busca" id="tf-busca" placeholder="🔎 Buscar por código ou descrição" value="${esc(u.busca)}">
    <select id="tf-sit"><option value="">Todas as situações</option>${Object.entries(SITUACOES_TAREFA).map(([k, v]) => `<option value="${k}" ${u.situacao === k ? "selected" : ""}>${v}</option>`).join("")}<option value="atrasada" ${u.situacao === "atrasada" ? "selected" : ""}>Atrasadas</option></select>
    <select id="tf-resp"><option value="">Todos os responsáveis</option><option value="_sem" ${u.resp === "_sem" ? "selected" : ""}>Sem responsável</option>${resps.map(r => `<option value="${esc(r)}" ${u.resp === r ? "selected" : ""}>${esc(nomeUsuario(r) || r)}</option>`).join("")}</select>
    <select id="tf-etapa"><option value="">Todas as etapas</option>${etapas.map(e => `<option value="${esc(e.id)}" ${u.etapa === e.id ? "selected" : ""}>${esc(e.codigo + " · " + e.descricao)}</option>`).join("")}</select>
    <select id="tf-prazo"><option value="">Qualquer prazo</option><option value="atrasadas" ${u.prazo === "atrasadas" ? "selected" : ""}>Prazo vencido</option><option value="7" ${u.prazo === "7" ? "selected" : ""}>Vence em 7 dias</option><option value="30" ${u.prazo === "30" ? "selected" : ""}>Vence em 30 dias</option><option value="sem" ${u.prazo === "sem" ? "selected" : ""}>Sem prazo</option></select>
    <label class="go-chk"><input type="checkbox" id="tf-soetapas" ${u.soEtapas ? "checked" : ""}> Somente etapas</label>
    <label class="go-chk"><input type="checkbox" id="tf-ocultar" ${u.ocultarConcluidas ? "checked" : ""}> Ocultar concluídas</label>
  </div>
  <div class="go-toolbar go-toolbar2">
    <button class="btn-sm" onclick="GO.expandir(true)">⊞ Expandir tudo</button><button class="btn-sm" onclick="GO.expandir(false)">⊟ Recolher tudo</button>
    <button class="btn-sm" onclick="GO.limparFiltros()">Limpar filtros</button>
    <span class="go-flex"></span>${trocaVisao()}
    ${P.gerir ? `<button class="btn-export" onclick="GO.importar()">⬆️ Importar planilha</button>` : ""}
    <button class="btn-export" onclick="GO.exportarXlsx()">⬇️ Excel</button>
    <button class="btn-export" onclick="GO.exportarPdf()">⬇️ PDF</button>
    ${P.gerir ? `<button class="btn-export" onclick="GO.abrirItem(null,'etapa')">+ Etapa</button><button class="btn-new" onclick="GO.abrirItem(null,'tarefa')">+ Tarefa</button>` : ""}
  </div>
  <div class="go-tabela">
    <div class="go-tr go-th"><div>Código</div><div>Descrição</div><div>Responsável</div><div>Previsto</div><div>Real</div><div>Avanço</div><div>Produção</div><div>Situação</div><div></div></div>
    <div id="tf-linhas"></div>
  </div>
  <div class="go-rodape-lista" id="tf-rodape"></div>`;
  const on = (id, ev, fn) => $(id).addEventListener(ev, fn);
  let t = null;
  on("tf-busca", "input", e => { clearTimeout(t); t = setTimeout(() => { u.busca = e.target.value.trim(); u.limite = 600; renderLinhas(); }, 180); });
  on("tf-sit", "change", e => { u.situacao = e.target.value; u.limite = 600; renderLinhas(); });
  on("tf-resp", "change", e => { u.resp = e.target.value; u.limite = 600; renderLinhas(); });
  on("tf-etapa", "change", e => { u.etapa = e.target.value; u.limite = 600; renderLinhas(); });
  on("tf-prazo", "change", e => { u.prazo = e.target.value; u.limite = 600; renderLinhas(); });
  on("tf-soetapas", "change", e => { u.soEtapas = e.target.checked; renderLinhas(); });
  on("tf-ocultar", "change", e => { u.ocultarConcluidas = e.target.checked; renderLinhas(); });
  renderLinhas();
}

function badgeSit(d) {
  const s = `<span class="go-chip c-${d.situacao}">${SITUACOES_TAREFA[d.situacao]}</span>`;
  return d.atrasada ? s + `<span class="go-chip c-atraso" title="Término previsto vencido e avanço abaixo de 100%">${d.tipo === "tarefa" ? "Atrasada" : d.cons.atrasadas + " atras."}</span>` : s;
}
function barra(av, extra = "") {
  const v = av == null ? 0 : av;
  return `<div class="go-bar ${extra}"><span style="width:${Math.max(0, Math.min(100, v))}%"></span></div>`;
}
function celAvanco(d) {
  if (d.tipo !== "tarefa") {
    const c = d.cons, av = c.ponderado ?? c.mediaSimples;
    if (!c.total) return `<span class="go-muted">sem tarefas</span>`;
    return `${barra(av)}<span class="go-pct" title="${c.ponderado != null ? "Avanço ponderado pelos pesos das tarefas" : "Média simples do avanço das tarefas (há tarefas sem peso)"}">${fmtPct(av)}${c.ponderado != null ? "" : "*"}</span>`;
  }
  const k = d.calc;
  if (k.semPrevisto && k.exe > 0) return `<span class="go-alerta" title="Quantidade prevista igual a zero — não é possível calcular o avanço">⚠️ sem previsto</span>`;
  return `${barra(k.avanco, k.acima ? "acima" : "")}<span class="go-pct">${fmtPct(k.acima ? k.real : k.avanco)}</span>${k.acima ? `<span class="go-alerta" title="Produção acima da quantidade prevista">▲</span>` : ""}`;
}
function celProducao(d) {
  if (d.tipo !== "tarefa") return `<span class="go-muted">${d.cons.concluida}/${d.cons.total} concl.</span>`;
  if ((d.modo || "manual") !== "producao") return `<span class="go-muted">% manual</span>`;
  return `<span class="${d.calc.acima ? "go-acima" : ""}">${fmtNum(d.qtdExecutada || 0)} / ${fmtNum(d.qtdPrevista || 0)} ${esc(d.unidade || "")}</span>`;
}
function linhaHtml(d, P) {
  const tem = d.filhos.length, aberto = S.ui.abertos.has(d.id) || filtroTarefaAtivo() || S.ui.etapa;
  const ini = d.tipo === "tarefa" ? d.inicioPrev : d.inicioCalc, fim = d.tipo === "tarefa" ? d.fimPrev : d.fimCalc;
  return `<div class="go-tr t-${d.tipo}" data-id="${esc(d.id)}" onclick="GO.abrirItem('${esc(d.id)}')">
    <div class="go-cod" style="padding-left:${d.nivel * 16}px">${tem ? `<button class="go-caret" onclick="event.stopPropagation();GO.alternar('${esc(d.id)}')">${aberto ? "▾" : "▸"}</button>` : `<span class="go-caret-v"></span>`}<span>${esc(d.codigo)}</span></div>
    <div class="go-desc"><span class="go-tipo">${TIPOS[d.tipo]}</span>${esc(d.descricao)}${(d.anexos || []).length ? ` <span class="go-muted" title="Anexos">📎${d.anexos.length}</span>` : ""}</div>
    <div class="go-resp" data-l="Responsável">${esc(d.responsavelNome || nomeUsuario(d.responsavelUid) || "—")}</div>
    <div class="go-dt" data-l="Previsto">${fmtData(ini)} – ${fmtData(fim)}</div>
    <div class="go-dt" data-l="Real">${d.tipo === "tarefa" ? `${fmtData(d.inicioReal)} – ${fmtData(d.fimReal)}` : ""}</div>
    <div class="go-av" data-l="Avanço">${celAvanco(d)}</div>
    <div class="go-prod" data-l="Produção">${celProducao(d)}</div>
    <div class="go-sitc">${badgeSit(d)}</div>
    <div class="go-acoes-l" onclick="event.stopPropagation()">${P.gerir ? `<button class="card-btn" title="Subir" onclick="GO.mover('${esc(d.id)}',-1)">↑</button><button class="card-btn" title="Descer" onclick="GO.mover('${esc(d.id)}',1)">↓</button>${d.tipo !== "tarefa" ? `<button class="card-btn" title="Incluir dentro" onclick="GO.abrirItem(null,'${d.tipo === "etapa" ? "subetapa" : "tarefa"}','${esc(d.id)}')">＋</button>` : ""}` : ""}</div>
  </div>`;
}
function renderLinhas() {
  const box = $("tf-linhas"); if (!box) return;
  const P = pode(), rows = linhasVisiveis(), lim = S.ui.limite;
  const M = S.modelo;
  box.innerHTML = rows.length ? rows.slice(0, lim).map(d => linhaHtml(d, P)).join("")
    : `<div class="go-vazio-l">${S.itens.length ? "Nenhum item atende aos filtros." : (P.gerir ? "A obra ainda não tem etapas. Use “+ Etapa” ou importe uma planilha." : "A obra ainda não tem etapas cadastradas.")}</div>`;
  const nt = rows.filter(r => r.tipo === "tarefa").length;
  $("tf-rodape").innerHTML = `${rows.length > lim ? `<button class="btn-sm" onclick="GO.maisLinhas()">Mostrar mais ${Math.min(600, rows.length - lim)} de ${rows.length - lim} restantes</button>` : ""}
    <span>${nt} de ${M.tarefas.length} tarefas exibidas · ${S.itens.length - M.tarefas.length} etapas/subetapas · * média simples (sem pesos em todas as tarefas)</span>`;
}

// ---------------------------------------------------------------------
// Cadastro/edição de etapa, subetapa e tarefa
// ---------------------------------------------------------------------
const CAMPOS_COLAB = ["percentual", "inicioReal", "fimReal", "observacoes", "anexos"];
const CAMPOS_ITEM = ["tipo", "codigo", "descricao", "paiId", "responsavelUid", "inicioPrev", "fimPrev", "inicioReal", "fimReal", "modo", "percentual", "qtdPrevista", "unidade", "peso", "observacoes"];
function opcoesPai(tipo, sel, proprioId) {
  if (tipo === "etapa") return `<option value="">— (nível principal)</option>`;
  const M = S.modelo, ok = tipo === "subetapa" ? ["etapa"] : ["etapa", "subetapa"];
  const proibidos = new Set();
  if (proprioId && M.der.get(proprioId)) { const marca = id => { proibidos.add(id); (M.der.get(id)?.filhos || []).forEach(marca); }; marca(proprioId); }
  const lista = []; const walk = ids => ids.forEach(id => { const d = M.der.get(id); if (!d || d.tipo === "tarefa") return; if (ok.includes(d.tipo) && !proibidos.has(id)) lista.push(d); walk(d.filhos); });
  walk(M.raiz);
  return `<option value="">— escolha —</option>` + lista.map(d => `<option value="${esc(d.id)}" ${d.id === sel ? "selected" : ""}>${"  ".repeat(d.nivel)}${esc(d.codigo + " · " + d.descricao)}</option>`).join("");
}
function sugerirCodigo(paiId) {
  const M = S.modelo, irmaos = paiId ? (M.der.get(paiId)?.filhos || []).map(id => M.der.get(id)) : M.raiz.map(id => M.der.get(id));
  const base = paiId ? M.der.get(paiId).codigo + "." : "";
  let n = irmaos.length + 1;
  const usados = new Set(S.itens.map(i => i.codigoKey));
  while (usados.has(codigoKey(base + n))) n++;
  return base + n;
}

function abrirItem(id, tipoNovo = "tarefa", paiNovo = "") {
  const P = pode();
  const it = id ? S.itens.find(i => i.id === id) : null;
  if (id && !it) return;
  if (!id && !P.gerir) return;
  const d = it ? S.modelo.der.get(id) : null;
  const tipo = it ? it.tipo : tipoNovo;
  const v = it || { tipo, paiId: paiNovo || "", modo: "manual", percentual: 0, codigo: sugerirCodigo(paiNovo || null) };
  const ger = P.gerir, reg = P.registrar;
  const dis = campo => (ger || (reg && CAMPOS_COLAB.includes(campo))) ? "" : "disabled";
  const modo = v.modo || "manual";
  const calc = it && tipo === "tarefa" ? calcAvanco(it) : null;
  const corpo = `
    <div class="go-grid2">
      ${!it ? `<div class="fgf"><label class="fl">Tipo</label><select id="it-tipo">${Object.entries(TIPOS).map(([k, t]) => `<option value="${k}" ${k === tipo ? "selected" : ""}>${t}</option>`).join("")}</select></div>` : `<div class="fgf"><label class="fl">Tipo</label><input value="${TIPOS[tipo]}" disabled></div>`}
      <div class="fgf"><label class="fl">Vinculado a ${tipo === "etapa" ? "" : "*"}</label><select id="it-pai" ${dis("paiId")}>${opcoesPai(tipo, v.paiId, id)}</select></div>
      <div class="fgf"><label class="fl">Código *</label><input id="it-cod" value="${esc(v.codigo || "")}" maxlength="40" ${dis("codigo")}></div>
      <div class="fgf"><label class="fl">Responsável</label><select id="it-resp" ${dis("responsavelUid")}>${optsUsuarios(v.responsavelUid)}</select></div>
      <div class="fgf go-span2"><label class="fl">Descrição *</label><input id="it-desc" value="${esc(v.descricao || "")}" maxlength="300" ${dis("descricao")}></div>
      <div class="fgf"><label class="fl">Início previsto</label><input type="date" id="it-ini" value="${esc(v.inicioPrev || "")}" ${dis("inicioPrev")}></div>
      <div class="fgf"><label class="fl">Término previsto</label><input type="date" id="it-fim" value="${esc(v.fimPrev || "")}" ${dis("fimPrev")}></div>
      ${tipo === "tarefa" ? `
      <div class="fgf"><label class="fl">Início real</label><input type="date" id="it-inir" value="${esc(v.inicioReal || "")}" ${dis("inicioReal")}></div>
      <div class="fgf"><label class="fl">Término real</label><input type="date" id="it-fimr" value="${esc(v.fimReal || "")}" ${dis("fimReal")}></div>` : ""}
    </div>
    ${tipo === "tarefa" ? `
    <div class="go-box"><div class="go-box-t">Acompanhamento</div>
      <div class="go-radios"><label><input type="radio" name="it-modo" value="manual" ${modo === "manual" ? "checked" : ""} ${dis("modo")}> Percentual informado</label>
      <label><input type="radio" name="it-modo" value="producao" ${modo === "producao" ? "checked" : ""} ${dis("modo")}> Produção (quantidade)</label></div>
      <div id="it-manual" class="go-grid2" style="${modo === "manual" ? "" : "display:none"}">
        <div class="fgf"><label class="fl">Percentual executado (0 a 100%)</label><input id="it-pct" inputmode="decimal" value="${esc(String(v.percentual ?? 0).replace(".", ","))}" ${dis("percentual")}></div>
      </div>
      <div id="it-prod" style="${modo === "producao" ? "" : "display:none"}">
        <div class="go-grid3">
          <div class="fgf"><label class="fl">Quantidade prevista *</label><input id="it-qprev" inputmode="decimal" value="${v.qtdPrevista != null ? esc(String(v.qtdPrevista).replace(".", ",")) : ""}" ${dis("qtdPrevista")}></div>
          <div class="fgf"><label class="fl">Unidade *</label><input id="it-un" list="go-unidades" value="${esc(v.unidade || "")}" maxlength="10" ${dis("unidade")}></div>
          <div class="fgf"><label class="fl">Executado acumulado</label><input value="${fmtNum(v.qtdExecutada || 0)}" disabled></div>
        </div>
        <datalist id="go-unidades">${UNIDADES.map(u => `<option value="${u}">`).join("")}</datalist>
        <div class="go-dica">A quantidade executada vem dos RDOs aprovados${ger ? " e dos ajustes do gestor" : ""}. Avanço = executado ÷ previsto × 100.</div>
        ${calc && calc.semPrevisto ? `<div class="go-alerta-box">⚠️ Quantidade prevista igual a zero: o avanço não pode ser calculado. Executado até agora: ${fmtNum(calc.exe)} ${esc(v.unidade || "")}.</div>` : ""}
        ${calc && calc.acima ? `<div class="go-alerta-box">▲ Produção acima do previsto: ${fmtNum(calc.exe)} de ${fmtNum(calc.prev)} ${esc(v.unidade || "")} (${fmtPct(calc.real)}). Para situação e consolidação a tarefa conta como 100%.</div>` : ""}
        ${it && ger && modo === "producao" ? `<button class="btn-sm" style="margin-top:6px" onclick="GO.ajustarProducao('${esc(id)}')">± Lançar ou ajustar produção</button>` : ""}
      </div>
      <div class="go-grid2" style="margin-top:8px"><div class="fgf"><label class="fl">Peso para o avanço físico (opcional)</label><input id="it-peso" inputmode="decimal" value="${v.peso != null ? esc(String(v.peso).replace(".", ",")) : ""}" placeholder="ex.: valor orçado ou % da obra" ${dis("peso")}></div>
      ${calc ? `<div class="fgf"><label class="fl">Avanço atual</label><div class="go-av-atual">${barra(calc.avanco, calc.acima ? "acima" : "")} <b>${calc.avanco == null ? "—" : fmtPct(calc.acima ? calc.real : calc.avanco)}</b> · ${SITUACOES_TAREFA[d.situacao]}${d.atrasada ? ' · <span class="go-chip c-atraso">Atrasada</span>' : ""}</div></div>` : ""}</div>
    </div>` : (d ? `<div class="go-box"><div class="go-box-t">Consolidado</div>${resumoCons(d.cons)}</div>` : "")}
    ${it && tipo === "tarefa" && ger ? `<label class="cad-mv" id="it-junto-l" hidden><input type="checkbox" id="it-junto" checked><span></span></label>` : ""}
    <div class="fgf"><label class="fl">Observações</label><textarea id="it-obs" ${dis("observacoes")}>${esc(v.observacoes || "")}</textarea></div>
    ${it ? `<div class="go-box"><div class="go-box-t">Anexos</div><div id="it-anexos">${htmlAnexos(it.anexos, { remover: reg, onRemover: "GO.removerAnexoItem" })}</div>
      ${reg ? `<label class="btn-sm go-upload">📎 Anexar arquivo<input type="file" multiple onchange="GO.anexarItem('${esc(id)}',this)"></label>` : ""}</div>
      <details class="go-box" ontoggle="GO.carregarHistItem(this,'${esc(id)}')"><summary class="go-box-t">Histórico de alterações${tipo === "tarefa" && modo === "producao" ? " e lançamentos" : ""}</summary><div class="go-muted">Carregando…</div></details>` : ""}
    <div class="go-erro" id="it-err"></div>`;
  const podeSalvar = ger || reg;
  abrirModal({
    titulo: it ? `${TIPOS[tipo]} ${esc(it.codigo)}` : `Nova ${TIPOS[tipo].toLowerCase()}`,
    corpo,
    rodape: `${it && ger ? `<button class="btn-danger" style="margin-right:auto" onclick="GO.excluirItem('${esc(id)}')">Excluir</button>` : ""}
      <button class="btn-cancel" onclick="GO.fecharModal()">${podeSalvar ? "Cancelar" : "Fechar"}</button>
      ${podeSalvar ? `<button class="btn-save" id="it-salvar">Salvar</button>` : ""}`
  });
  if (!it) $("it-tipo").onchange = e => { fecharModal(); abrirItem(null, e.target.value, ""); };
  if (!it && tipo !== "etapa") $("it-pai").onchange = e => { $("it-cod").value = sugerirCodigo(e.target.value || null); };
  document.querySelectorAll('input[name="it-modo"]').forEach(r => r.onchange = () => {
    const m = document.querySelector('input[name="it-modo"]:checked').value;
    $("it-manual").style.display = m === "manual" ? "" : "none"; $("it-prod").style.display = m === "producao" ? "" : "none";
  });
  if ($("it-junto-l")) $("it-ini").onchange = $("it-fim").onchange = () => {
    const n = seguintesDoItem(id).size;
    $("it-junto-l").hidden = !n; $("it-junto-l").querySelector("span").innerHTML = `<b>Mover junto o que vem depois</b>${n} ${n === 1 ? "tarefa muda" : "tarefas mudam"} de prazo.`;
  };
  if (podeSalvar) $("it-salvar").onclick = () => salvarItem(id, tipo);
}
function resumoCons(c) {
  if (!c.total) return `<div class="go-muted">Sem tarefas.</div>`;
  return `<div class="go-resumo"><div><b>${c.total}</b> tarefas</div><div><b>${c.concluida}</b> concluídas (${fmtPct(c.pctConcluidas)})</div><div><b>${c.atrasadas}</b> atrasadas</div>
    <div>${c.ponderado != null ? `Avanço físico ponderado: <b>${fmtPct(c.ponderado)}</b>` : `Média simples do avanço: <b>${fmtPct(c.mediaSimples)}</b> <span class="go-muted">(${c.semPeso} tarefa(s) sem peso)</span>`}</div></div>`;
}

function lerFormItem(tipo) {
  const g = id => $(id) ? $(id).value : undefined;
  const d = {
    tipo, paiId: g("it-pai") || null, codigo: normCodigo(g("it-cod")), descricao: (g("it-desc") || "").trim(),
    responsavelUid: g("it-resp") || null, inicioPrev: g("it-ini") || null, fimPrev: g("it-fim") || null, observacoes: (g("it-obs") || "").trim()
  };
  d.responsavelNome = d.responsavelUid ? nomeUsuario(d.responsavelUid) : "";
  const erros = [];
  const ec = validaCodigo(d.codigo); if (ec) erros.push(ec);
  if (!d.descricao) erros.push("Informe a descrição.");
  if (tipo !== "etapa" && !d.paiId) erros.push(`Escolha a ${tipo === "subetapa" ? "etapa" : "etapa ou subetapa"} vinculada.`);
  if (d.inicioPrev && d.fimPrev && d.fimPrev < d.inicioPrev) erros.push("Término previsto anterior ao início previsto.");
  if (tipo === "tarefa") {
    d.inicioReal = g("it-inir") || null; d.fimReal = g("it-fimr") || null;
    if (d.inicioReal && d.fimReal && d.fimReal < d.inicioReal) erros.push("Término real anterior ao início real.");
    d.modo = document.querySelector('input[name="it-modo"]:checked').value;
    const pct = parseNum(g("it-pct")); d.percentual = pct == null ? 0 : pct;
    if (isNaN(d.percentual) || d.percentual < 0 || d.percentual > 100) erros.push("Percentual deve estar entre 0 e 100.");
    const q = parseNum(g("it-qprev")); d.qtdPrevista = q;
    d.unidade = (g("it-un") || "").trim();
    if (d.modo === "producao") {
      if (q == null || isNaN(q) || q < 0) erros.push("Informe a quantidade prevista (zero ou mais).");
      if (!d.unidade) erros.push("Informe a unidade de medida.");
    } else if (q != null && (isNaN(q) || q < 0)) erros.push("Quantidade prevista inválida.");
    const p = parseNum(g("it-peso")); d.peso = p;
    if (p != null && (isNaN(p) || p < 0)) erros.push("Peso inválido.");
  }
  return { d, erros };
}
/** Preenche início/término reais automaticamente quando o avanço muda. */
function autoDatasReais(atual, novo, dataRef) {
  const ant = calcAvanco({ ...atual, tipo: "tarefa" }), dep = calcAvanco({ ...atual, ...novo, tipo: "tarefa" });
  const a = ant?.avanco ?? 0, b = dep?.avanco ?? (dep?.exe > 0 ? 1 : 0), patch = {};
  const ir = "inicioReal" in novo ? novo.inicioReal : atual.inicioReal, fr = "fimReal" in novo ? novo.fimReal : atual.fimReal;
  if (b > 0 && !ir) patch.inicioReal = dataRef;
  if (b >= 100 && !fr) patch.fimReal = dataRef;
  if (b < 100 && a >= 100 && fr && !("fimReal" in novo && novo.fimReal !== atual.fimReal)) patch.fimReal = null;
  return patch;
}

/** Tarefas empurradas pela mudança de término que está no formulário aberto. */
function seguintesDoItem(id) {
  const ini = $("it-ini").value, fim = $("it-fim").value, t = S.itens.find(i => i.id === id);
  if (!ini || !fim || ini < "2000" || fim < ini || !t.fimPrev) return new Map();
  const m = moverPrazos(S.itens.filter(i => i.tipo === "tarefa"), new Map([[id, { inicioPrev: ini, fimPrev: fim }]])); m.delete(id); return m;
}
async function salvarItem(id, tipo) {
  const P = pode(), errBox = $("it-err");
  const { d, erros } = lerFormItem(tipo);
  if (erros.length) { errBox.innerHTML = erros.map(esc).join("<br>"); return; }
  const key = codigoKey(d.codigo);
  const dup = S.itens.find(i => i.codigoKey === key && i.id !== id);
  if (dup) { errBox.textContent = `O código ${d.codigo} já é usado por “${dup.descricao}”.`; return; }
  const pai = d.paiId ? S.itens.find(i => i.id === d.paiId) : null;
  if (tipo === "subetapa" && (!pai || pai.tipo !== "etapa")) { errBox.textContent = "Subetapa precisa estar dentro de uma etapa."; return; }
  if (tipo === "tarefa" && (!pai || pai.tipo === "tarefa")) { errBox.textContent = "Tarefa precisa estar dentro de uma etapa ou subetapa."; return; }
  const junto = $("it-junto") && $("it-junto").checked && !$("it-junto-l").hidden ? seguintesDoItem(id) : new Map();
  $("it-salvar").disabled = true;
  try {
    const obraId = S.obraId;
    if (!id) {
      const ref = doc(COL("itens"));
      const irmaos = S.itens.filter(i => (i.paiId || null) === (d.paiId || null));
      const ordem = (irmaos.reduce((m, i) => Math.max(m, i.ordem || 0), 0)) + 1000;
      await runTransaction(C.db, async tx => {
        const cod = await tx.get(R("codigos", key));
        if (cod.exists()) throw new Error(`O código ${d.codigo} já existe nesta obra.`);
        tx.set(R("codigos", key), { itemId: ref.id, codigo: d.codigo });
        const dados = { ...d, codigoKey: key, ordem, anexos: [], qtdExecutada: 0, criadoEm: serverTimestamp(), criadoPor: uid(), atualizadoEm: serverTimestamp(), atualizadoPor: uid() };
        if (tipo === "tarefa") Object.assign(dados, autoDatasReais({ qtdExecutada: 0, percentual: 0 }, d, hojeISO()));
        tx.set(ref, dados);
        regHist(tx, obraId, { alvoTipo: "item", alvoId: ref.id, acao: "criar", resumo: `${TIPOS[tipo]} ${d.codigo} criada` });
        if (tipo === "tarefa") { const av = calcAvanco({ ...dados }).avanco ?? 0; regSerie(tx, obraId, ref.id, 0, av, hojeISO()); }
      });
      toast(`${TIPOS[tipo]} criada`);
      if (d.paiId) S.ui.abertos.add(d.paiId);
      fecharModal();
      return;
    }
    await runTransaction(C.db, async tx => {
      const snap = await tx.get(R("itens", id));
      if (!snap.exists()) throw new Error("O item foi excluído por outra pessoa.");
      const atual = snap.data();
      let novo = { ...d };
      if (!P.gerir) novo = Object.fromEntries(CAMPOS_COLAB.filter(k => k in d).map(k => [k, d[k]]));
      if (tipo === "tarefa") Object.assign(novo, autoDatasReais(atual, novo, hojeISO()));
      const patch = {};
      for (const [k, v] of Object.entries(novo)) if (JSON.stringify(atual[k] ?? null) !== JSON.stringify(v ?? null)) patch[k] = v ?? null;
      if (!Object.keys(patch).length) return;
      if (P.gerir && atual.codigoKey !== key) {
        const cod = await tx.get(R("codigos", key));
        if (cod.exists()) throw new Error(`O código ${d.codigo} já existe nesta obra.`);
        tx.set(R("codigos", key), { itemId: id, codigo: d.codigo });
        tx.delete(R("codigos", atual.codigoKey));
        patch.codigoKey = key;
      }
      tx.update(R("itens", id), { ...patch, atualizadoEm: serverTimestamp(), atualizadoPor: uid() });
      const campos = diffCampos(atual, patch, Object.keys(patch).filter(k => k !== "codigoKey" && k !== "responsavelNome"));
      if (tipo === "tarefa") {
        const a = calcAvanco(atual)?.avanco ?? 0, b = calcAvanco({ ...atual, ...patch })?.avanco ?? 0;
        if (a !== b) { if (campos) campos.avanco = { antes: a, depois: b }; regSerie(tx, obraId, id, a, b, hojeISO()); }
      }
      regHist(tx, obraId, { alvoTipo: "item", alvoId: id, acao: "editar", resumo: `${TIPOS[tipo]} ${d.codigo || atual.codigo} alterada`, campos });
    });
    if (junto.size) await gravarPrazos(junto, `Prazo da tarefa ${d.codigo} mudou: ${junto.size} tarefa(s) andaram junto`);
    toast(junto.size ? `Alterações salvas e ${junto.size} ${junto.size === 1 ? "prazo movido" : "prazos movidos"}` : "Alterações salvas"); fecharModal();
  } catch (e) {
    console.error(e); errBox.textContent = erroMsg(e); $("it-salvar").disabled = false;
  }
}

async function excluirItem(id) {
  const M = S.modelo, d = M.der.get(id);
  const ids = []; const marca = x => { ids.push(x); (M.der.get(x)?.filhos || []).forEach(marca); }; marca(id);
  const itens = ids.map(x => S.itens.find(i => i.id === x)).filter(Boolean);
  const comProd = itens.filter(i => i.ultimoLanc);
  if (comProd.length) {
    await perguntar("Não é possível excluir", `${comProd.length === 1 ? "A tarefa" : "As tarefas"} ${esc(comProd.slice(0, 5).map(i => i.codigo).join(", "))}${comProd.length > 5 ? "…" : ""} já ${comProd.length === 1 ? "tem" : "têm"} produção lançada. Para preservar o histórico, a exclusão é bloqueada. Você pode ajustar a descrição ou o vínculo.`, { botao: "Entendi" });
    return;
  }
  const ok = await perguntar("Excluir item", `Excluir <b>${esc(d.codigo)} · ${esc(d.descricao)}</b>${ids.length > 1 ? ` e os <b>${ids.length - 1}</b> itens dentro dele` : ""}? Os RDOs que citam essas tarefas continuam guardados.`, { botao: "Excluir", perigo: true });
  if (ok === null) return;
  try {
    for (let i = 0; i < itens.length; i += 100) {
      const b = writeBatch(C.db);
      for (const it of itens.slice(i, i + 100)) {
        b.delete(R("itens", it.id));
        if (it.codigoKey) b.delete(R("codigos", it.codigoKey));
        regHist(b, S.obraId, { alvoTipo: "item", alvoId: it.id, acao: "excluir", resumo: `${TIPOS[it.tipo]} ${it.codigo} excluída`, campos: { descricao: { antes: it.descricao, depois: null } } });
      }
      await b.commit();
    }
    fecharModal(); toast(`${itens.length} item(ns) excluído(s)`);
  } catch (e) { toast(erroMsg(e)); }
}

async function mover(id, dir) {
  const it = S.itens.find(i => i.id === id); if (!it) return;
  const irmaos = S.itens.filter(i => (i.paiId || null) === (it.paiId || null)).sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0) || cmpCodigo(a.codigo, b.codigo));
  const k = irmaos.findIndex(i => i.id === id), j = k + dir;
  if (j < 0 || j >= irmaos.length) return;
  [irmaos[k], irmaos[j]] = [irmaos[j], irmaos[k]];
  try {
    const b = writeBatch(C.db); let n = 0;
    irmaos.forEach((x, i) => { const o = (i + 1) * 1000; if (x.ordem !== o) { b.update(R("itens", x.id), { ordem: o }); n++; } });
    if (n) await b.commit();
  } catch (e) { toast(erroMsg(e)); }
}

// ---------- Fechar a semana: uma vez por semana, quanto cada tarefa já tem de pronto ----------
const segundaDe = d => somaDias(d, -((new Date(d + "T12:00").getDay() + 6) % 7));
/** Junta o que os RDOs da semana contaram, por tarefa. Puro — testado separadamente. */
export function rdosPorTarefa(rdos, tarefas, seg) {
  const fim = somaDias(seg, 6), por = new Map(), soltos = [];
  for (const r of rdos.filter(r => r.status !== "cancelado" && r.data >= seg && r.data <= fim).sort((a, b) => a.data.localeCompare(b.data))) for (const a of r.atividades || []) {
    const texto = String(a.descricao || "").trim(); if (!texto) continue;
    const id = tarefas.some(t => t.id === a.itemId) ? a.itemId : sugerirTarefa(texto, tarefas)?.id;
    const nota = { data: r.data, texto };
    if (id) por.set(id, [...(por.get(id) || []), nota]); else soltos.push(nota);
  }
  return { por, soltos };
}
function fecharSemana(semana) {
  // na segunda-feira o que se fecha é a semana que acabou
  const hoje = hojeISO(), seg = segundaDe(hoje) === hoje ? somaDias(hoje, -7) : segundaDe(hoje);
  S.semana = { seg: semana || seg, novos: new Map(), antes: new Map(), extras: new Set() };
  desenharSemana();
}
const podeFechar = t => (t.modo || "manual") !== "producao" || Number(t.qtdPrevista) > 0;
function desenharSemana() {
  const W = S.semana, M = S.modelo, fim = somaDias(W.seg, 6), hoje = hojeISO();
  const paraCasar = M.tarefas.map(t => ({ id: t.id, descricao: t.descricao, etapa: M.der.get(t.paiId)?.descricao, concluida: t.situacao === "concluida" }));
  const { por, soltos } = rdosPorTarefa(S.rdos, paraCasar, W.seg);
  const vistos = new Set(), pega = f => M.tarefas.filter(t => !vistos.has(t.id) && (f(t) || false)).map(t => (vistos.add(t.id), t));
  const abertas = t => t.situacao !== "concluida" || W.novos.has(t.id);
  const grupos = [
    ["Com trabalho nos RDOs da semana", pega(t => por.has(t.id) && abertas(t))],
    ["Previstas para a semana, sem registro nos RDOs", pega(t => daSemana(t, W.seg))],
    ["Atrasadas de antes", pega(t => t.situacao !== "concluida" && t.fimPrev && t.fimPrev < W.seg)],
    ["Incluídas por você", pega(t => W.extras.has(t.id) || W.novos.has(t.id))]
  ].filter(([, l]) => l.length);
  const linha = t => {
    const av = Math.round((t.calc.avanco ?? 0) * 10) / 10, v = W.novos.get(t.id) ?? av, n = por.get(t.id) || [];
    return `<div class="fs-t" data-id="${esc(t.id)}"><div class="fs-n"><b>${esc(t.codigo)}</b> ${esc(t.descricao)}</div>
      ${n.length ? `<ul>${n.slice(0, 5).map(x => `<li><b>${fmtData(x.data).slice(0, 5)}</b> ${esc(x.texto)}</li>`).join("")}${n.length > 5 ? `<li>e mais ${n.length - 5}</li>` : ""}</ul>` : ""}
      ${podeFechar(t) ? `<div class="fs-c"><input type="range" min="0" max="100" step="5" value="${v}" aria-label="Quanto está pronto: ${esc(t.descricao)}" style="--v:${v}%;--a:${av}%">
        <label><input type="number" inputmode="decimal" min="0" max="100" value="${v}" aria-label="Porcentagem pronta">%</label><button class="btn-sm">Pronto</button></div><small>${v > av ? `Era ${fmtPct(av)}` : `Está em ${fmtPct(av)}`}</small>` : `<small class="r">Falta a quantidade prevista desta tarefa. Informe em Editar tarefa.</small>`}</div>`;
  };
  abrirModal({
    titulo: "Fechar a semana", largura: "760px",
    corpo: `<div class="fs-s"><button class="btn-sm" id="fs-ant" aria-label="Semana anterior">‹</button><b>${fmtData(W.seg).slice(0, 5)} a ${fmtData(fim).slice(0, 5)}</b><button class="btn-sm" id="fs-prox" aria-label="Próxima semana" ${somaDias(W.seg, 7) > hoje ? "disabled" : ""}>›</button></div>
      <p class="fs-e">Marque mais ou menos quanto de cada tarefa já está pronto. O que você não mexer fica como está.</p>
      ${grupos.map(([n, l]) => `<h4 class="fs-g">${n} <span class="go-muted">(${l.length})</span></h4>${l.map(linha).join("")}`).join("") || `<p class="ob-nada">Nenhuma tarefa nesta semana. Use a busca abaixo para escolher uma.</p>`}
      ${soltos.length ? `<h4 class="fs-g">Nos RDOs, sem tarefa parecida</h4><ul class="fs-x">${soltos.map(x => `<li><b>${fmtData(x.data).slice(0, 5)}</b> ${esc(x.texto)}</li>`).join("")}</ul>` : ""}
      <div class="go-picker"><input id="fs-busca" placeholder="Incluir outra tarefa: digite o código ou o nome" autocomplete="off"><div id="fs-sug" class="go-sug"></div></div>`,
    rodape: `<div class="go-erro" id="fs-err" style="flex:1"></div><button class="btn-cancel" onclick="GO.fecharModal()">Cancelar</button><button class="btn-save" id="fs-ok"></button>`
  });
  const botao = () => { const n = W.novos.size; $("fs-ok").textContent = n ? `Salvar ${n} ${n === 1 ? "tarefa" : "tarefas"}` : "Salvar"; $("fs-ok").disabled = !n; };
  document.querySelectorAll(".fs-t").forEach(el => {
    const t = M.der.get(el.dataset.id), barra = el.querySelector("[type=range]"), num = el.querySelector("[type=number]"); if (!barra) return;
    const av = Math.round((t.calc.avanco ?? 0) * 10) / 10;
    const por = (v, origem) => {
      v = Math.min(100, v); const menos = v < av || isNaN(v); if (menos) v = av;   // a semana só soma; correção para menos é na própria tarefa
      if (v > av) { W.novos.set(t.id, v); W.antes.set(t.id, t.calc.avanco ?? 0); } else W.novos.delete(t.id);
      barra.value = v; barra.style.setProperty("--v", v + "%"); if (origem !== num) num.value = v;
      el.querySelector("small").textContent = menos && origem === num ? `Já estava em ${fmtPct(av)}. Para diminuir, abra a tarefa.` : v > av ? `Era ${fmtPct(av)}` : `Está em ${fmtPct(av)}`;
      el.classList.toggle("on", v > av); botao();
    };
    if (W.novos.has(t.id)) el.classList.add("on");
    barra.addEventListener("input", () => por(Number(barra.value), barra));
    num.addEventListener("input", () => por(num.value === "" ? NaN : Number(num.value), num));
    num.addEventListener("blur", () => { num.value = W.novos.get(t.id) ?? av; });
    el.querySelector("button").onclick = () => por(100);
  });
  const mudar = n => { W.seg = somaDias(W.seg, n); desenharSemana(); };
  $("fs-ant").onclick = () => mudar(-7); $("fs-prox").onclick = () => mudar(7);
  const busca = $("fs-busca"), sug = $("fs-sug");
  const procurar = () => {
    const b = semAcento(busca.value.trim());
    const l = M.tarefas.filter(t => !vistos.has(t.id) && t.situacao !== "concluida" && (!b || semAcento(t.codigo).includes(b) || semAcento(t.descricao).includes(b))).slice(0, 30);
    sug.innerHTML = l.map(t => `<div class="go-sug-i" data-id="${esc(t.id)}"><b>${esc(t.codigo)}</b> ${esc(t.descricao)} <span class="go-muted">${fmtPct(t.calc.avanco)}</span></div>`).join("") || `<div class="go-sug-i go-muted">Nenhuma tarefa encontrada.</div>`;
    sug.style.display = "block";
  };
  busca.addEventListener("input", procurar); busca.addEventListener("focus", procurar);
  busca.addEventListener("blur", () => setTimeout(() => sug.style.display = "none", 150));
  sug.onmousedown = e => { const id = e.target.closest("[data-id]")?.dataset.id; if (!id) return; e.preventDefault(); W.extras.add(id); desenharSemana(); document.querySelector(`.fs-t[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center" }); };
  $("fs-ok").onclick = salvarSemana; botao();
}
async function salvarSemana() {
  const W = S.semana, hoje = hojeISO(), fim = somaDias(W.seg, 6), data = fim < hoje ? fim : hoje, ids = [...W.novos.keys()];
  const motivo = `Fechamento da semana de ${fmtData(W.seg).slice(0, 5)} a ${fmtData(fim).slice(0, 5)}`;
  if (ids.length > 90) { $("fs-err").textContent = "Salve no máximo 90 tarefas por vez."; return; }
  $("fs-ok").disabled = true;
  try {
    await runTransaction(C.db, async tx => {
      const lidos = [];
      for (const id of ids) { const s = await tx.get(R("itens", id)); if (!s.exists()) throw new Error("Uma das tarefas não existe mais. Abra a semana de novo."); lidos.push([id, s.data()]); }
      for (const [id, it] of lidos) {
        const a = calcAvanco(it)?.avanco ?? 0, alvo = W.novos.get(id);
        if (Math.abs(a - W.antes.get(id)) > 1e-6) throw new Error(`O avanço da tarefa ${it.codigo} mudou enquanto você preenchia. Abra a semana de novo.`);
        const patch = {}, campos = {};
        if ((it.modo || "manual") === "producao") {
          const antes = Number(it.qtdExecutada) || 0, depois = arred(Number(it.qtdPrevista) * alvo / 100), lref = doc(COL("lancamentos"));
          tx.set(lref, { tipo: "ajuste", itemId: id, codigo: it.codigo, qtd: arred(depois - antes), antes, depois, unidade: it.unidade || "", data, motivo, autorUid: uid(), autorNome: meuNome(), em: serverTimestamp() });
          Object.assign(patch, { qtdExecutada: depois, ultimoLanc: lref.id }); campos.qtdExecutada = { antes, depois };
        } else { patch.percentual = alvo; campos.percentual = { antes: Number(it.percentual) || 0, depois: alvo }; }
        Object.assign(patch, autoDatasReais(it, patch, data));
        tx.update(R("itens", id), { ...patch, atualizadoEm: serverTimestamp(), atualizadoPor: uid() });
        const b = calcAvanco({ ...it, ...patch })?.avanco ?? 0;
        regHist(tx, S.obraId, { alvoTipo: "item", alvoId: id, acao: "producao", resumo: motivo, campos: { ...campos, avanco: { antes: a, depois: b } } });
        regSerie(tx, S.obraId, id, a, b, data);
      }
    });
    fecharModal(); toast(ids.length === 1 ? "Semana fechada: 1 tarefa atualizada" : `Semana fechada: ${ids.length} tarefas atualizadas`);
  } catch (e) { console.error(e); $("fs-err").textContent = erroMsg(e); $("fs-ok").disabled = false; }
}
async function ajustarProducao(id) {
  const it = S.itens.find(i => i.id === id); if (!it) return;
  const box = $("go-pergunta-box");
  box.innerHTML = `<div class="mh"><div class="mt">Lançar ou ajustar produção · ${esc(it.codigo)}</div></div>
    <div class="fg"><div class="go-dica">Acumulado atual: <b>${fmtNum(it.qtdExecutada || 0)} ${esc(it.unidade || "")}</b> de ${fmtNum(it.qtdPrevista || 0)}. Use valor negativo para corrigir para menos. O ajuste fica registrado com o motivo; a produção diária normal deve vir pelo RDO.</div>
      <div class="go-grid2"><div class="fgf"><label class="fl">Quantidade (${esc(it.unidade || "")}) *</label><input id="aj-q" inputmode="decimal" placeholder="ex.: 12,5 ou -3"></div>
      <div class="fgf"><label class="fl">Data de referência</label><input type="date" id="aj-d" value="${hojeISO()}"></div></div>
      <div class="fgf"><label class="fl">Motivo *</label><textarea id="aj-m"></textarea></div><div class="go-erro" id="aj-err"></div></div>
    <div class="mf"><button class="btn-cancel" id="aj-n">Cancelar</button><button class="btn-save" id="aj-s">Lançar</button></div>`;
  $("go-pergunta").classList.add("open");
  $("aj-n").onclick = () => $("go-pergunta").classList.remove("open");
  $("aj-s").onclick = async () => {
    const q = parseNum($("aj-q").value), motivo = $("aj-m").value.trim(), data = $("aj-d").value || hojeISO();
    if (q == null || isNaN(q) || q === 0) { $("aj-err").textContent = "Informe uma quantidade diferente de zero."; return; }
    if (motivo.length < 3) { $("aj-err").textContent = "Descreva o motivo."; return; }
    $("aj-s").disabled = true;
    try {
      await runTransaction(C.db, async tx => {
        const s = await tx.get(R("itens", id));
        const atual = s.data(), antes = Number(atual.qtdExecutada) || 0, depois = arred(antes + q);
        if (depois < 0) throw new Error(`O acumulado ficaria negativo (${fmtNum(depois)}).`);
        const lref = doc(COL("lancamentos"));
        tx.set(lref, { tipo: "ajuste", itemId: id, codigo: atual.codigo, qtd: q, antes, depois, unidade: atual.unidade || "", data, motivo, autorUid: uid(), autorNome: meuNome(), em: serverTimestamp() });
        const patch = { qtdExecutada: depois, ultimoLanc: lref.id, ...autoDatasReais(atual, { qtdExecutada: depois }, data) };
        tx.update(R("itens", id), { ...patch, atualizadoEm: serverTimestamp(), atualizadoPor: uid() });
        const a = calcAvanco(atual)?.avanco ?? 0, b = calcAvanco({ ...atual, ...patch })?.avanco ?? 0;
        regHist(tx, S.obraId, { alvoTipo: "item", alvoId: id, acao: "producao", resumo: `Ajuste de produção: ${q > 0 ? "+" : ""}${fmtNum(q)} ${atual.unidade || ""} — ${motivo}`, campos: { qtdExecutada: { antes, depois }, ...(a !== b ? { avanco: { antes: a, depois: b } } : {}) } });
        regSerie(tx, S.obraId, id, a, b, data);
      });
      $("go-pergunta").classList.remove("open"); fecharModal(); toast("Produção lançada");
    } catch (e) { $("aj-err").textContent = erroMsg(e); $("aj-s").disabled = false; }
  };
}

async function anexarItem(id, input) {
  const files = [...input.files]; input.value = "";
  if (!files.length) return;
  toast("Enviando…");
  try {
    const metas = [];
    for (const f of files) metas.push(await salvarArquivo(f, { tipo: "item", id }));
    const it = S.itens.find(i => i.id === id);
    const anexos = [...(it.anexos || []), ...metas.map(({ thumb, ...m }) => ({ ...m, thumb: thumb || null }))];
    const b = writeBatch(C.db);
    b.update(R("itens", id), { anexos, atualizadoEm: serverTimestamp(), atualizadoPor: uid() });
    regHist(b, S.obraId, { alvoTipo: "item", alvoId: id, acao: "anexo", resumo: `Anexo incluído: ${metas.map(m => m.nome).join(", ")}` });
    await b.commit();
    $("it-anexos").innerHTML = htmlAnexos(anexos, { remover: true, onRemover: "GO.removerAnexoItem" });
    $("it-anexos").dataset.item = id;
    toast("Anexo salvo");
  } catch (e) { toast(erroMsg(e)); }
}
async function removerAnexoItem(arqId) {
  const it = S.itens.find(i => (i.anexos || []).some(a => a.id === arqId)); if (!it) return;
  const a = it.anexos.find(x => x.id === arqId);
  if ((await perguntar("Remover anexo", `Remover “${esc(a.nome)}” desta tarefa?`, { botao: "Remover", perigo: true })) === null) return;
  try {
    const anexos = it.anexos.filter(x => x.id !== arqId);
    const b = writeBatch(C.db);
    b.update(R("itens", it.id), { anexos, atualizadoEm: serverTimestamp(), atualizadoPor: uid() });
    regHist(b, S.obraId, { alvoTipo: "item", alvoId: it.id, acao: "anexo", resumo: `Anexo removido: ${a.nome}` });
    await b.commit();
    $("it-anexos").innerHTML = htmlAnexos(anexos, { remover: true, onRemover: "GO.removerAnexoItem" });
  } catch (e) { toast(erroMsg(e)); }
}
async function carregarHistItem(det, id) {
  if (!det.open || det.dataset.ok) return;
  det.dataset.ok = 1;
  const alvo = det.querySelector(".go-muted");
  try {
    const [hist, lanc] = await Promise.all([carregarHistorico(S.obraId, id), getDocs(query(COL("lancamentos"), where("itemId", "==", id)))]);
    const ls = lanc.docs.map(d => d.data()).sort((a, b) => String(tsData(b.em)?.toISOString() || "").localeCompare(String(tsData(a.em)?.toISOString() || "")));
    alvo.outerHTML = (ls.length ? `<div class="go-sub">Lançamentos de produção</div><div class="go-lanc">${ls.map(l => `<div><span>${fmtData(l.data)}</span><span class="go-chip c-${l.tipo}">${{ rdo: "RDO", estorno: "Estorno", ajuste: "Ajuste" }[l.tipo]}</span>
      <b>${l.qtd > 0 ? "+" : ""}${fmtNum(l.qtd)} ${esc(l.unidade || "")}</b><span class="go-muted">${fmtNum(l.antes)} → ${fmtNum(l.depois)}${l.rdoId ? ` · RDO ${fmtData(l.rdoId)} v${l.versao}` : ""}${l.motivo ? " · " + esc(l.motivo) : ""} · ${esc(l.autorNome || "")}</span></div>`).join("")}</div>` : "")
      + `<div class="go-sub">Alterações</div>` + htmlHistorico(hist);
  } catch (e) { alvo.textContent = erroMsg(e); }
}

// ---------------------------------------------------------------------
// RDO — Relatório Diário de Obra
// ---------------------------------------------------------------------
const chipRdo = s => `<span class="go-chip r-${s}">${STATUS_RDO[s] || s}</span>`;
// ---------- Máquinas e equipamentos da empresa ----------
// Um documento só (robo_config/equipamentos), lido também pelo robô do WhatsApp.
// local: "escritorio" · id da obra · "" (saiu da obra e falta dizer para onde foi)
export const MOV_EQUIP = { chegou: "Chegou", saiu: "Saiu", problema: "Deu problema", resolvido: "Voltou a funcionar" };
const refEquip = () => doc(C.db, "robo_config", "equipamentos");
const chaveEquip = t => String(t || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const equipParaRdo = l => l.map(e => ({ nome: e.nome, situacao: e.situacao || "Operando", qtd: Number(e.qtd) || 1 }));
/** Acha pelo nome: igual, ou um contido no outro. Só responde se não houver dúvida. */
function acharEquip(lista, nome) {
  const n = chaveEquip(nome); if (!n) return null;
  const igual = lista.filter(e => chaveEquip(e.nome) === n); if (igual.length) return igual[0];
  const parte = lista.filter(e => { const k = chaveEquip(e.nome); return ` ${k} `.includes(` ${n} `) || ` ${n} `.includes(` ${k} `); });
  return parte.length === 1 ? parte[0] : null;
}
/**
 * Atualiza a lista da empresa com o que o RDO informou. Aplicar de novo o mesmo RDO (corrigido) desfaz a vez anterior.
 * Mesma regra em robo-whatsapp/src/equipamentos.js. Puro — testado separadamente.
 */
export function aplicarMovimentos(lista, obraId, movs, data) {
  const rdo = `${obraId}__${data}`;
  let out = lista.flatMap(e => e.desfaz && e.desfaz.rdo === rdo ? (e.desfaz.antes ? [{ ...e.desfaz.antes }] : []) : [{ ...e }]);
  const mudar = (e, patch) => { const { desfaz, ...antes } = e; Object.assign(e, patch, { desfaz: desfaz && desfaz.rdo === rdo ? desfaz : { rdo, antes } }); };
  const criar = d => out.push({ id: `${rdo}__${out.length}_${chaveEquip(d.nome).replace(/ /g, "-").slice(0, 30)}`, codigo: "", situacao: "Operando", problema: "", obs: "", desde: data, ...d, desfaz: { rdo, antes: null } });
  for (const m of movs || []) {
    const nome = String(m.nome || "").trim(); if (!nome) continue;
    const aqui = acharEquip(out.filter(e => e.local === obraId), nome), q = Number(m.qtd) || 0;
    if (m.tipo === "chegou") {
      const fora = acharEquip(out.filter(e => !e.local), nome) || acharEquip(out.filter(e => e.local === "escritorio"), nome);
      const n = fora ? Number(fora.qtd) || 1 : 0;
      if (fora && (!q || q >= n)) mudar(fora, { local: obraId, desde: data });
      else if (fora) { mudar(fora, { qtd: n - q }); criar({ nome: fora.nome, qtd: q, local: obraId }); }
      else if (!aqui || q) criar({ nome, qtd: q || 1, local: obraId, novo: true });
    } else if (m.tipo === "saiu") {
      if (!aqui) continue;
      const n = Number(aqui.qtd) || 1, local = /escritorio/.test(chaveEquip(m.obs)) ? "escritorio" : "";
      if (q && q < n) { mudar(aqui, { qtd: n - q }); criar({ nome: aqui.nome, qtd: q, local }); }
      else mudar(aqui, { local, desde: data });
    } else if (m.tipo === "problema") {
      const p = { situacao: "Com problema", problema: String(m.obs || "").trim() };
      if (aqui) mudar(aqui, p); else criar({ nome, qtd: q || 1, local: obraId, novo: true, ...p });
    } else if (m.tipo === "resolvido" && aqui) mudar(aqui, { situacao: "Operando", problema: "" });
  }
  return out;
}
async function mudarEquip(fn) {
  await runTransaction(C.db, async tx => {
    const s = await tx.get(refEquip());
    tx.set(refEquip(), { lista: fn(s.exists() ? s.data().lista || [] : []), atualizadoEm: serverTimestamp(), atualizadoPor: uid() });
  });
}
/** Depois de aprovar. Devolve o aviso para a tela. */
async function aplicarEquipDoRdo(obraId, r) {
  const base = "RDO aprovado — produção lançada", movs = r.equipMov || [], rdo = `${obraId}__${r.data}`;
  if (!movs.length && !S.equip.some(e => e.desfaz && e.desfaz.rdo === rdo)) return base;
  try { await mudarEquip(l => aplicarMovimentos(l, obraId, movs, r.data)); return "RDO aprovado — produção e equipamentos atualizados"; }
  catch (e) { console.warn("equipamentos", e); return "RDO aprovado, mas a lista de equipamentos não foi atualizada. Peça a um administrador."; }
}
const equipDe = id => S.equip.filter(e => e.local === id).sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
const comProblema = e => ["Com problema", "Em manutenção"].includes(e.situacao);
const somaEquip = l => l.reduce((s, e) => s + (Number(e.qtd) || 1), 0);
const linhaEquip = e => `<div class="eq-l${comProblema(e) ? " eq-ruim" : ""}"><button class="eq-n" onclick="GO.abrirEquip('${esc(e.id)}')"><b>${esc(e.nome)}${(Number(e.qtd) || 1) > 1 ? ` <i>${esc(e.qtd)} un.</i>` : ""}</b><span>${[e.codigo && esc(e.codigo), e.situacao && e.situacao !== "Operando" && `<em>${esc(e.situacao)}${e.problema ? ": " + esc(e.problema) : ""}</em>`, e.novo && "<em>Novo, informado no RDO: confira</em>", e.desde && `desde ${fmtData(e.desde)}`].filter(Boolean).join(" · ") || "&nbsp;"}</span></button>
  <button class="btn-sm" onclick="GO.abrirEquip('${esc(e.id)}',true)">Mover</button></div>`;

function opcoesLocal(sel) {
  const abertas = S.obras.filter(o => !o.legado && (o.situacao !== "concluida" || o.id === sel)), g = new Map();
  for (const o of abertas) { const c = clienteDaObra(o) || "Sem cliente informado"; g.set(c, [...(g.get(c) || []), o]); }
  return `${sel === "" ? `<option value="">Escolha…</option>` : ""}<option value="escritorio" ${sel === "escritorio" ? "selected" : ""}>Escritório (reserva)</option>` +
    [...g].sort((a, b) => a[0].localeCompare(b[0], "pt-BR")).map(([c, l]) => `<optgroup label="${esc(c)}">${l.map(o => `<option value="${esc(o.id)}" ${o.id === sel ? "selected" : ""}>${esc(o.nome)}</option>`).join("")}</optgroup>`).join("");
}
/** Cadastro, edição e mudança de lugar. id vazio = equipamento novo. */
function abrirEquip(id, mover = false, local = "escritorio") {
  const e = S.equip.find(x => x.id === id) || { nome: "", codigo: "", qtd: 1, local, situacao: "Operando", problema: "", obs: "", desde: hojeISO() };
  const n = Number(e.qtd) || 1, conhecido = e.local === "escritorio" || S.obras.some(o => o.id === e.local) ? e.local : "";
  abrirModal({ titulo: id ? (mover ? "Mover equipamento" : "Equipamento") : "Novo equipamento", largura: "520px", corpo: mover ? `
      <div class="fgf"><b>${esc(e.nome)}</b></div>
      <div class="fgf"><label class="fl" for="eq-local">Para onde vai</label><select id="eq-local">${opcoesLocal(conhecido)}</select></div>
      ${n > 1 ? `<div class="fgf"><label class="fl" for="eq-qmov">Quantos vão (tem ${n})</label><input id="eq-qmov" inputmode="numeric" value="${n}"></div>` : ""}
      <div class="fgf"><label class="fl" for="eq-desde">Data da mudança</label><input type="date" id="eq-desde" value="${hojeISO()}"></div>` : `
      <div class="fgf"><label class="fl" for="eq-nome">Equipamento *</label><input id="eq-nome" value="${esc(e.nome)}" placeholder="ex.: Betoneira 400 L"></div>
      <div class="go-grid2"><div class="fgf"><label class="fl" for="eq-cod">Número ou placa</label><input id="eq-cod" value="${esc(e.codigo || "")}" placeholder="opcional"></div>
        <div class="fgf"><label class="fl" for="eq-qtd">Quantidade</label><input id="eq-qtd" inputmode="numeric" value="${n}"></div>
        <div class="fgf"><label class="fl" for="eq-local">Onde está</label><select id="eq-local">${opcoesLocal(conhecido)}</select></div>
        <div class="fgf"><label class="fl" for="eq-desde">Desde</label><input type="date" id="eq-desde" value="${esc(e.desde || "")}"></div>
        <div class="fgf"><label class="fl" for="eq-sit">Situação</label><select id="eq-sit">${["Operando", "Parado", "Com problema", "Em manutenção"].map(x => `<option ${x === (e.situacao || "Operando") ? "selected" : ""}>${x}</option>`).join("")}</select></div>
        <div class="fgf"><label class="fl" for="eq-prob">Qual o problema</label><input id="eq-prob" value="${esc(e.problema || "")}" placeholder="se tiver"></div></div>
      <div class="fgf"><label class="fl" for="eq-obs">Observação</label><input id="eq-obs" value="${esc(e.obs || "")}"></div>`,
    rodape: `${id && !mover ? `<button class="btn-cancel" id="eq-del" style="margin-right:auto">Excluir</button>` : ""}<button class="btn-cancel" onclick="GO.fecharModal()">Cancelar</button><button class="btn-save" id="eq-ok">${mover ? "Mover" : "Salvar"}</button>` });
  $("go-modal-box").querySelector(".go-fg").insertAdjacentHTML("beforeend", `<div class="go-erro" id="eq-err"></div>`);
  const gravar = async (fn, msg) => { $("eq-ok").disabled = true; try { await mudarEquip(fn); fecharModal(); toast(msg); } catch (x) { $("eq-err").textContent = erroMsg(x); $("eq-ok").disabled = false; } };
  $("eq-ok").onclick = () => {
    const inteiro = v => { const x = parseNum(v); return Number.isInteger(x) && x > 0 ? x : null; }, erro = t => { $("eq-err").textContent = t; };
    const loc = $("eq-local").value, desde = $("eq-desde").value || null;
    if (!loc) return erro("Escolha onde o equipamento está.");
    if (mover) {
      if (loc === e.local) return erro("Ele já está nesse lugar.");
      const q = n > 1 ? inteiro($("eq-qmov").value) : 1;
      if (!q || q > n) return erro(`Informe de 1 a ${n}.`);
      return gravar(l => l.flatMap(x => {
        if (x.id !== id) return [x];
        const { desfaz, novo, ...b } = x, tem = Number(b.qtd) || 1;
        return q < tem ? [{ ...b, qtd: tem - q }, { ...b, id: doc(collection(C.db, "robo_config")).id, qtd: q, local: loc, desde }] : [{ ...b, local: loc, desde }];
      }), "Equipamento movido");
    }
    const d = { nome: $("eq-nome").value.trim(), codigo: $("eq-cod").value.trim(), qtd: inteiro($("eq-qtd").value), local: loc, desde, situacao: $("eq-sit").value, problema: $("eq-prob").value.trim(), obs: $("eq-obs").value.trim() };
    if (!d.nome) return erro("Informe o equipamento.");
    if (!d.qtd) return erro("A quantidade precisa ser um número inteiro, de 1 para cima.");
    if (d.situacao === "Operando") d.problema = "";
    const novoId = doc(collection(C.db, "robo_config")).id;
    gravar(l => id ? l.map(x => x.id === id ? { id, ...d } : x) : [...l, { id: novoId, ...d }], id ? "Equipamento salvo" : "Equipamento cadastrado");
  };
  if ($("eq-del")) $("eq-del").onclick = async () => {
    if ((await perguntar("Excluir equipamento", `Excluir <b>${esc(e.nome)}</b> da lista da empresa? Os RDOs já feitos não mudam.`, { botao: "Excluir", perigo: true })) === null) return;
    gravar(l => l.filter(x => x.id !== id), "Equipamento excluído");
  };
}
const moverEquip = id => abrirEquip(id, true);

function renderEquipamentos(el) {
  const obras = S.obras.filter(o => !o.legado), ids = new Set(obras.map(o => o.id));
  const perdidos = S.equip.filter(e => e.local !== "escritorio" && !ids.has(e.local)), nasObras = S.equip.filter(e => ids.has(e.local)), reserva = equipDe("escritorio");
  const busca = S.ui.eqBusca || "", b = chaveEquip(busca), casa = e => !b || chaveEquip([e.nome, e.codigo, e.obs].join(" ")).includes(b);
  const bloco = (t, sub, l) => { const v = l.filter(casa); return v.length ? `<section class="go-sec eq-b"><h3>${t} <span>${somaEquip(v)}</span></h3>${sub ? `<p>${sub}</p>` : ""}${v.map(linhaEquip).join("")}</section>` : ""; };
  const porCliente = gruposRdo(obras).flatMap(g => g.obras.map(o => bloco(esc(g.nome), esc(o.nome) + (o.situacao === "concluida" ? " · obra concluída" : ""), equipDe(o.id))));
  const corpo = [bloco("Falta dizer onde está", "Saíram da obra e ninguém informou o destino.", perdidos), bloco("Escritório", "Reserva", reserva), ...porCliente].join("");
  el.innerHTML = `${topoRdo("Equipamentos")}
    <div class="ob-qs eq-qs">${[[somaEquip(S.equip), "equipamentos da empresa"], [somaEquip(nasObras), "em obras"], [somaEquip(reserva), "reserva no escritório"], [somaEquip(S.equip.filter(comProblema)), "com problema"]].map(([n, t]) => `<div class="ob-q"><b>${n}</b><span>${t}</span></div>`).join("")}</div>
    <div class="go-toolbar"><input id="eq-busca" class="go-busca" placeholder="Buscar equipamento" aria-label="Buscar equipamento" value="${esc(busca)}"><button class="btn-new" onclick="GO.abrirEquip('')">+ Equipamento</button></div>
    ${S.equip.length ? `<div class="eq-g">${corpo || `<p class="ob-nada">Nenhum equipamento com esse nome.</p>`}</div>` : `<div class="obra-vazio"><h3>Nenhum equipamento cadastrado</h3><p>Cadastre as máquinas e equipamentos da empresa e diga onde está cada um. O robô passa a perguntar deles todo dia.</p></div>`}`;
  $("eq-busca").oninput = ev => { S.ui.eqBusca = ev.target.value; const p = ev.target.selectionStart; renderEquipamentos(el); $("eq-busca").focus(); $("eq-busca").setSelectionRange(p, p); };
}

// ---------- RDO por cliente ----------
/** Agrupa as obras por cliente. Puro — testado separadamente. */
export function gruposRdo(obras) {
  const m = new Map();
  for (const o of obras) {
    if (o.legado) continue;
    const nome = clienteDaObra(o), k = slugCliente(nome);
    if (!m.has(k)) m.set(k, { chave: k, nome: nome || "Sem cliente informado", obras: [] });
    m.get(k).obras.push(o);
  }
  return [...m.values()].sort((a, b) => (a.chave === "sem-cliente") - (b.chave === "sem-cliente") || a.nome.localeCompare(b.nome, "pt-BR"));
}
function soltarHub() { S.hub.unsub.forEach(u => u()); S.hub = { chave: null, unsub: [], por: new Map() }; }
/** Assina os RDOs das obras mostradas. desde = só os recentes e os que esperam aprovação (tela dos clientes). */
function assinarHub(obras, desde) {
  const chave = [desde || "tudo", ...obras.map(o => o.id)].join("|");
  if (S.hub.chave === chave) return;
  soltarHub(); const hub = S.hub; hub.chave = chave;
  for (const o of obras) {
    const col = collection(C.db, "obras", o.id, "rdos"), partes = new Map();
    const ouvir = (nome, q) => hub.unsub.push(onSnapshot(q, s => {
      partes.set(nome, s.docs.map(d => ({ id: d.id, obraId: o.id, ...d.data() })));
      hub.por.set(o.id, [...new Map([...partes.values()].flat().map(r => [r.id, r])).values()]);
      if (S.hub === hub && !S.obraId && S.modoHub === "rdo" && !S.eq) desenhar();
    }, e => { console.error("rdos", o.id, e); hub.por.set(o.id, []); }));
    if (desde) { ouvir("recentes", query(col, where("data", ">=", desde))); ouvir("pendentes", query(col, where("status", "==", "enviado"))); }
    else ouvir("todos", col);
  }
}
const DIAS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"], MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
const diaSem = iso => DIAS[new Date(iso + "T12:00").getDay()];
const pessoasRdo = r => (r.maoDeObra || []).reduce((s, m) => s + (Number(m.qtd) || 0), 0);
const contar = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;
const linkRdo = r => `#rdo/${encodeURIComponent(r.obraId)}/rdo/${r.id}`;
const topoRdo = titulo => `<div class="obras-intro go-intro"><div><h2>${titulo}</h2></div></div>`;
function renderRdoHub() {
  const el = $("obras-lista"), grupos = gruposRdo(S.obras), g = S.cli && grupos.find(x => x.chave === S.cli);
  if (S.eq) { soltarHub(); if (C.perfil() === "admin") return renderEquipamentos(el); el.innerHTML = `<div class="obra-vazio"><h3>Somente administradores</h3></div>`; return; }
  if (S.cli) {
    if (g) return renderRdoCliente(el, g);
    el.innerHTML = `<div class="obra-vazio"><h3>Cliente não encontrado ou sem acesso</h3><p><a href="#rdo">Voltar para os clientes</a></p></div>`; return;
  }
  // quem só tem obra concluída já aparece no bloco das concluídas
  const semObra = C.perfil() === "admin" ? clientesSemObra(S.cadastro, S.obras).filter(c => !grupos.some(x => x.chave === c.chave)) : [];
  const hoje = hojeISO(), dias = [6, 5, 4, 3, 2, 1, 0].map(n => somaDias(hoje, -n));
  const abertos = grupos.filter(x => x.obras.some(o => o.situacao !== "concluida")), prontos = grupos.filter(x => !abertos.includes(x));
  assinarHub(abertos.flatMap(x => x.obras.filter(o => o.situacao !== "concluida")), dias[0]);
  const rdos = [...S.hub.por.values()].flat().filter(r => r.status !== "cancelado");
  const andamento = S.obras.filter(o => !o.legado && !o.demo && o.situacao === "em_andamento");
  const feitos = andamento.filter(o => (S.hub.por.get(o.id) || []).some(r => r.data === hoje && ["enviado", "aprovado"].includes(r.status))).length;
  const pend = rdos.filter(r => r.status === "enviado").sort((a, b) => b.data.localeCompare(a.data));
  const nomeObra = id => (S.obras.find(o => o.id === id) || {}).nome || "";
  const card = x => {
    const obs = x.obras.filter(o => o.situacao !== "concluida"), eq = somaEquip(S.equip.filter(e => x.obras.some(o => o.id === e.local)));
    return `<a class="rc" href="#rdo/~${x.chave}"><div class="ob-cl-n"><i aria-hidden="true">${esc(x.nome.charAt(0).toUpperCase())}</i><b>${esc(x.nome)}<small>${[contar(x.obras.length, "obra", "obras"), eq && contar(eq, "equipamento", "equipamentos")].filter(Boolean).join(" · ")}</small></b></div>
      ${obs.map(o => { const l = S.hub.por.get(o.id) || [], h = l.find(r => r.data === hoje && r.status !== "cancelado");
        return `<div class="rc-o"><div><span>${esc(o.nome)}</span>${h ? chipRdo(h.status) : o.situacao === "em_andamento" ? `<span class="go-chip r-rascunho">Sem RDO hoje</span>` : `<span class="go-sit s-${o.situacao}">${esc(SITUACOES_OBRA[o.situacao])}</span>`}</div>
        ${o.situacao === "em_andamento" ? `<div class="rc-s" role="img" aria-label="RDOs dos últimos 7 dias: ${dias.filter(d => l.some(r => r.data === d && r.status !== "cancelado")).length}">${dias.map(d => { const r = l.find(y => y.data === d && y.status !== "cancelado"); return `<i class="${r ? "d-" + r.status : ""}" title="${fmtData(d)}: ${r ? STATUS_RDO[r.status] : "sem RDO"}">${diaSem(d).charAt(0).toUpperCase()}</i>`; }).join("")}</div>` : ""}</div>`; }).join("")}
      <div class="obra-go">Ver relatórios →</div></a>`;
  };
  el.innerHTML = `${topoRdo("Relatório diário de obra")}
    ${grupos.length ? `<div class="ob-qs"><div class="ob-q"><b>${feitos}<small> de ${andamento.length}</small></b><span>RDOs de hoje</span></div><div class="ob-q"><b>${pend.length}</b><span>aguardando aprovação</span></div><div class="ob-q"><b>${abertos.filter(x => x.chave !== "sem-cliente").length}</b><span>clientes com obra aberta</span></div></div>
    ${pend.length ? `<section class="go-sec"><h3>Aguardando aprovação</h3><div class="rc-p">${pend.slice(0, 6).map(r => `<a href="${linkRdo(r)}"><b>${fmtData(r.data)}</b><span>${esc(nomeObra(r.obraId))}</span><span class="go-muted">${contar(pessoasRdo(r), "pessoa", "pessoas")} · ${contar((r.fotos || []).length, "foto", "fotos")}</span></a>`).join("")}</div>${pend.length > 6 ? `<p class="go-muted">E mais ${pend.length - 6}, dentro de cada cliente.</p>` : ""}</section>` : ""}
    <div class="obras-grid rc-g">${abertos.map(card).join("")}</div>
    ${blocoSemObra(semObra)}
    ${prontos.length ? `<details class="go-mais ob-sec"><summary>Clientes com obras concluídas <span>${prontos.length}</span></summary><div class="obras-grid rc-g">${prontos.map(card).join("")}</div></details>` : ""}`
    : `<div class="obra-vazio"><h3>Nenhuma obra ${C.perfil() === "admin" ? "cadastrada" : "liberada para você"}</h3><p>${C.perfil() === "admin" ? "Cadastre a primeira em Gestão de Obras." : "Peça a um administrador para incluir seu usuário na equipe da obra."}</p></div>${blocoSemObra(semObra)}`}`;
}
function renderRdoCliente(el, g) {
  assinarHub(g.obras);
  const admin = C.perfil() === "admin", hoje = hojeISO(), ids = g.obras.map(o => o.id);
  if (!ids.includes(S.ui.rdoObra)) S.ui.rdoObra = "";
  const so = S.ui.rdoObra, filtro = S.ui.rdoFiltro || "", varias = g.obras.length > 1;
  const podeEm = o => capacidades(papelNaObra(o, uid(), C.perfil())).registrar, reg = g.obras.filter(o => o.situacao !== "concluida" && podeEm(o));
  const pronto = ids.every(i => S.hub.por.has(i));
  const todos = ids.flatMap(i => S.hub.por.get(i) || []).filter(r => !so || r.obraId === so).sort((a, b) => b.data.localeCompare(a.data));
  const lista = todos.filter(r => !filtro || r.status === filtro), limite = S.ui.rdoLimite || 40;
  const nomeObra = id => g.obras.find(o => o.id === id).nome;
  let mes = "";
  const item = r => {
    const m = r.data.slice(0, 7), cab = m !== mes ? `<h4 class="rc-m">${MESES[+m.slice(5) - 1]} de ${m.slice(0, 4)}</h4>` : ""; mes = m;
    const fotos = (r.fotos || []).filter(f => f.thumb), av = [...(r.materiais || []).filter(x => x.urgente).map(x => `Material urgente: ${x.item}`), ...(r.equipMov || []).map(x => `${MOV_EQUIP[x.tipo] || ""}: ${x.nome}`), r.ocorrencias, r.impedimentos].filter(Boolean);
    return `${cab}<a class="rc-r" href="${linkRdo(r)}"><div class="rc-d"><b>${r.data.slice(8)}</b><span>${diaSem(r.data)}</span></div>
      <div class="rc-i"><div class="rc-t">${varias ? `<b>${esc(nomeObra(r.obraId))}</b>` : ""}${chipRdo(r.status)}</div>
        <p>${esc((r.atividades || []).map(a => a.descricao).filter(Boolean).join(" · ") || "Nenhuma atividade informada")}</p>
        <span class="go-muted">${[contar(pessoasRdo(r), "pessoa", "pessoas"), [r.clima?.manha, r.clima?.tarde].filter(Boolean).join(" / "), esc(r.autorNome || "")].filter(Boolean).join(" · ")}</span>
        ${av.length ? `<span class="rc-av">${esc(av[0])}${av.length > 1 ? ` (+${av.length - 1})` : ""}</span>` : ""}</div>
      ${fotos.length ? `<div class="rc-f">${fotos.slice(0, 3).map(f => `<img src="${f.thumb}" alt="">`).join("")}${fotos.length > 3 ? `<span>+${fotos.length - 3}</span>` : ""}</div>` : ""}</a>`;
  };
  const eqs = g.obras.map(o => [o, equipDe(o.id)]).filter(x => x[1].length), abertas = g.obras.filter(o => o.situacao !== "concluida");
  // não redesenha por cima de quem está escolhendo data ou obra
  const antes = { d: $("rdo-nova-data") && $("rdo-nova-data").value, o: $("rdo-nova-obra") && $("rdo-nova-obra").value };
  el.innerHTML = `<div class="rc-h"><a class="obra-voltar" href="#rdo">‹ Clientes</a><h2>${esc(g.nome)}</h2>${g.chave === "sem-cliente" && admin ? `<p class="ob-nada">Informe o cliente em Gestão de Obras: ${g.obras.map(o => `<a href="#acompanhamento/${encodeURIComponent(o.id)}/cadastro">${esc(o.nome)}</a>`).join(", ")}.</p>` : `<p class="ob-nada">${g.obras.map(o => esc(o.nome)).join(" · ")}</p>`}</div>
    <div class="rc-2${admin ? "" : " rc-1"}"><div>
      <div class="go-toolbar">${reg.length ? `<div class="go-novo-rdo">${reg.length > 1 ? `<select id="rdo-nova-obra" aria-label="Obra">${reg.map(o => `<option value="${esc(o.id)}" ${(antes.o || so) === o.id ? "selected" : ""}>${esc(o.nome)}</option>`).join("")}</select>` : `<input type="hidden" id="rdo-nova-obra" value="${esc(reg[0].id)}">`}<input type="date" id="rdo-nova-data" aria-label="Data do relatório" value="${antes.d || hoje}" max="${hoje}"><button class="btn-new" onclick="GO.novoRdo()">+ Novo RDO</button></div>` : ""}<span class="go-flex"></span>
        ${varias ? `<select id="rdo-f-obra" aria-label="Filtrar por obra"><option value="">Todas as obras</option>${g.obras.map(o => `<option value="${esc(o.id)}" ${so === o.id ? "selected" : ""}>${esc(o.nome)}</option>`).join("")}</select>` : ""}
        <select id="rdo-filtro" aria-label="Filtrar por situação"><option value="">Todas as situações</option>${Object.entries(STATUS_RDO).map(([k, v]) => `<option value="${k}" ${filtro === k ? "selected" : ""}>${v}</option>`).join("")}</select></div>
      <div class="rc-l">${!pronto ? `<div class="go-carregando">Carregando…</div>` : lista.length ? lista.slice(0, limite).map(item).join("") + (lista.length > limite ? `<button class="btn-export" id="rdo-mais">Mostrar mais ${Math.min(40, lista.length - limite)}</button>` : "") : `<div class="obra-vazio"><h3>Nenhum relatório${filtro || so ? " neste filtro" : ""}</h3></div>`}</div></div>
    ${admin ? `<aside class="go-sec eq-b"><h3>Equipamentos neste cliente <span>${somaEquip(eqs.flatMap(x => x[1]))}</span></h3>${eqs.map(([o, l]) => `${varias ? `<p>${esc(o.nome)}</p>` : ""}${l.map(linhaEquip).join("")}`).join("") || `<p>Nenhum equipamento cadastrado aqui.</p>`}
      <div class="eq-a">${abertas.length ? `<button class="btn-sm" onclick="GO.abrirEquip('',false,'${esc(so || abertas[0].id)}')">+ Equipamento</button>` : ""}<a href="#rdo/equipamentos">Ver todos da empresa</a></div></aside>` : ""}</div>`;
  $("rdo-filtro").onchange = e => filtroRdo(e.target.value);
  if ($("rdo-f-obra")) $("rdo-f-obra").onchange = e => { S.ui.rdoObra = e.target.value; desenhar(); };
  if ($("rdo-mais")) $("rdo-mais").onclick = () => { S.ui.rdoLimite = limite + 40; desenhar(); };
}
function filtroRdo(v) { S.ui.rdoFiltro = v; desenhar(); }

/** Cria (ou abre) o RDO do dia da obra escolhida na página do cliente. */
async function novoRdo() {
  const data = $("rdo-nova-data").value, obraId = $("rdo-nova-obra").value;
  if (!data) { toast("Escolha a data"); return; }
  if (data > hojeISO()) { toast("Não é possível criar RDO de data futura"); return; }
  const destino = `#rdo/${encodeURIComponent(obraId)}/rdo/${data}`, rdos = S.hub.por.get(obraId) || [];
  if (rdos.some(r => r.id === data)) { location.hash = destino; return; }
  const anterior = rdos.filter(r => r.data < data && r.status !== "cancelado").sort((a, b) => b.data.localeCompare(a.data))[0];
  const daObra = S.equip.filter(e => e.local === obraId);
  const ref = doc(C.db, "obras", obraId, "rdos", data);
  try {
    await runTransaction(C.db, async tx => {
      const s = await tx.get(ref);
      if (s.exists()) return;
      tx.set(ref, {
        data, status: "rascunho", versao: 0,
        clima: { manha: "Bom", tarde: "Bom", noite: "", condicao: "praticavel", impacto: "", horasParadas: 0 },
        maoDeObra: anterior ? (anterior.maoDeObra || []).map(m => ({ ...m })) : [],
        equipamentos: daObra.length ? equipParaRdo(daObra) : anterior ? (anterior.equipamentos || []).map(m => ({ ...m })) : [], equipMov: [],
        atividades: [], ocorrencias: "", impedimentos: "", observacoes: "", fotos: [], lancamentos: [],
        autorUid: uid(), autorNome: meuNome(), criadoEm: serverTimestamp(), atualizadoEm: serverTimestamp(),
        eventos: [{ acao: "criar", porUid: uid(), porNome: meuNome(), emISO: new Date().toISOString() }]
      });
      regHist(tx, obraId, { alvoTipo: "rdo", alvoId: data, acao: "criar", resumo: `RDO de ${fmtData(data)} criado` });
    });
    location.hash = destino;
  } catch (e) { toast(erroMsg(e)); }
}
const raizCliente = () => { const o = obraAtual(); return o ? "#rdo/~" + slugCliente(clienteDaObra(o)) : "#rdo"; };

function abrirRdoEditor(id) {
  const r = S.rdos.find(x => x.id === id);
  if (!r) { $("obra-corpo").innerHTML = `<div class="obra-vazio"><h3>Relatório de ${fmtData(id)} não encontrado</h3><p><a href="${raizCliente()}">Voltar aos relatórios</a></p></div>`; return; }
  if (!S.rdoEd || S.rdoEd.id !== id || !S.rdoEd.dirty) S.rdoEd = { id, dirty: false, v: copiaSemTs(r) };
  desenharRdoEditor();
}
/** Cópia profunda trocando Timestamps do Firestore por texto ISO (para edição local). */
function copiaSemTs(v) {
  if (v && typeof v.toDate === "function") return v.toDate().toISOString();
  if (Array.isArray(v)) return v.map(copiaSemTs);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copiaSemTs(x)]));
  return v;
}
const rdoEditavel = r => pode().registrar && ["rascunho", "enviado"].includes(r.status);

function desenharRdoEditor() {
  const ed = S.rdoEd; if (!ed) return;
  const r = ed.v, P = pode(), E = rdoEditavel(r), dis = E ? "" : "disabled";
  const M = S.modelo;
  const totMo = (r.maoDeObra || []).reduce((s, m) => s + (Number(m.qtd) || 0), 0);
  const opt = (lista, sel) => lista.map(x => `<option ${x === sel ? "selected" : ""}>${esc(x)}</option>`).join("");
  const ativ = (r.atividades || []).map((a, i) => {
    const it = a.itemId ? S.itens.find(x => x.id === a.itemId) : null;
    const prod = it && (it.modo || "manual") === "producao";
    let info = "";
    if (a.itemId && !it) info = `<span class="go-alerta">Tarefa excluída da EAP</span>`;
    else if (prod && r.status === "cancelado") info = "";
    else if (prod) {
      const q = parseNum(a.qtd), prev = Number(it.qtdPrevista) || 0, exe = Number(it.qtdExecutada) || 0;
      const apos = r.status === "aprovado" ? exe : arred(exe + (q > 0 ? q : 0));
      info = `Acumulado ${r.status === "aprovado" ? "" : "aprovado "}${fmtNum(exe)} / ${fmtNum(prev)} ${esc(it.unidade || "")}${r.status !== "aprovado" && q > 0 ? ` → após aprovação ${fmtNum(apos)}` : ""}${prev > 0 && apos > prev + 1e-9 ? ` <span class="go-alerta">▲ acima do previsto (${fmtPct(apos / prev * 100)})</span>` : ""}${prev <= 0 ? ` <span class="go-alerta">⚠️ sem quantidade prevista</span>` : ""}`;
    } else if (it) info = `Avanço atual ${fmtPct(Number(it.percentual) || 0)}`;
    return `<div class="go-ativ">
      <div class="go-ativ-t">${it || a.codigo ? `<span><b>${esc(it ? it.codigo : a.codigo)}</b> ${esc(it ? it.descricao : a.descricao)}</span>` : `<input data-k="atividades.${i}.descricao" value="${esc(a.descricao || "")}" placeholder="Descrição da atividade (sem tarefa vinculada)" ${dis}>`}
        ${E ? `<button class="card-btn del" onclick="GO.rdoRemover('atividades',${i})" title="Remover">🗑</button>` : ""}</div>
      <div class="go-ativ-c">
        ${prod ? `<div class="fgf"><label class="fl">Quantidade executada no dia (${esc(it.unidade || "")})</label><input data-k="atividades.${i}.qtd" inputmode="decimal" value="${esc(a.qtd ?? "")}" ${dis}></div>`
          : it ? `<div class="fgf"><label class="fl">Avanço acumulado após o dia (%)</label><input data-k="atividades.${i}.percentual" inputmode="decimal" value="${esc(a.percentual ?? "")}" placeholder="${esc(String(it.percentual ?? 0))}" ${dis}></div>` : ""}
        <div class="fgf go-flex"><label class="fl">Observação</label><input data-k="atividades.${i}.obs" value="${esc(a.obs || "")}" ${dis}></div>
      </div>
      ${info ? `<div class="go-ativ-i">${info}</div>` : ""}</div>`;
  }).join("");
  const eventos = (r.eventos || []).slice().reverse();
  const base = raizCliente(), ob = obraAtual();
  $("obra-corpo").innerHTML = `
  <div class="go-rdo-head">
    <a class="obra-voltar" href="${base}">‹ ${esc(clienteDaObra(ob) || "Relatórios")}</a>
    <div class="go-rdo-titulo"><small>${esc(ob.nome)}${ob.demo ? " · DEMONSTRAÇÃO" : ""}</small>RDO de ${fmtData(r.data)} ${chipRdo(r.status)} ${r.versao ? `<span class="go-muted">versão aprovada ${r.versao}</span>` : ""}${String(r.origem || "").includes("whatsapp") ? ` <span class="go-chip go-wa" title="Montado pelo robô a partir das mensagens do encarregado">via WhatsApp</span>` : ""}</div>
    <span class="go-flex"></span>
    <button class="btn-export" onclick="GO.pdfRdo()">Baixar PDF para assinar</button>
  </div>
  ${r.status === "aprovado" ? `<div class="go-ok-box">Aprovado por ${esc(r.aprovadorNome || "—")} em ${fmtDataHora(r.aprovadoEm)}. A produção deste relatório já está nas tarefas. ${P.gerir ? "Para corrigir, use “Reabrir para correção” — os lançamentos são estornados e o histórico fica guardado." : ""}</div>` : ""}
  ${r.status === "cancelado" ? `<div class="go-alerta-box">Relatório cancelado. Nada dele conta nas tarefas.</div>` : ""}
  <div class="go-cols">
    <section class="go-sec"><h3>Condições climáticas</h3>
      <div class="go-grid3">
        <div class="fgf"><label class="fl">Manhã</label><select data-k="clima.manha" ${dis}>${opt(["", ...CLIMA], r.clima?.manha)}</select></div>
        <div class="fgf"><label class="fl">Tarde</label><select data-k="clima.tarde" ${dis}>${opt(["", ...CLIMA], r.clima?.tarde)}</select></div>
        <div class="fgf"><label class="fl">Noite</label><select data-k="clima.noite" ${dis}>${opt(["", ...CLIMA], r.clima?.noite)}</select></div>
        <div class="fgf"><label class="fl">Condição de trabalho</label><select data-k="clima.condicao" ${dis}>${Object.entries(CONDICAO).map(([k, v]) => `<option value="${k}" ${r.clima?.condicao === k ? "selected" : ""}>${v}</option>`).join("")}</select></div>
        <div class="fgf"><label class="fl">Horas paralisadas</label><input data-k="clima.horasParadas" inputmode="decimal" value="${esc(r.clima?.horasParadas ?? "")}" ${dis}></div>
      </div>
      <div class="fgf"><label class="fl">Impacto na execução</label><input data-k="clima.impacto" value="${esc(r.clima?.impacto || "")}" placeholder="ex.: chuva às 14h suspendeu a concretagem" ${dis}></div>
    </section>
    <section class="go-sec"><h3>Mão de obra <span class="go-muted">(${totMo} pessoas)</span></h3>
      ${(r.maoDeObra || []).map((m, i) => `<div class="go-linha3"><input data-k="maoDeObra.${i}.funcao" list="go-funcoes" value="${esc(m.funcao || "")}" placeholder="Função" ${dis}>
        <input data-k="maoDeObra.${i}.empresa" value="${esc(m.empresa || "")}" placeholder="Própria / empreiteira" ${dis}>
        <input data-k="maoDeObra.${i}.qtd" inputmode="numeric" value="${esc(m.qtd ?? "")}" placeholder="Qtd" class="go-qtd" ${dis}>
        ${E ? `<button class="card-btn del" onclick="GO.rdoRemover('maoDeObra',${i})">🗑</button>` : ""}</div>`).join("") || '<div class="go-muted">Nenhum registro.</div>'}
      <datalist id="go-funcoes">${FUNCOES.map(f => `<option value="${f}">`).join("")}</datalist>
      ${E ? `<button class="btn-sm" onclick="GO.rdoIncluir('maoDeObra')">+ Função</button>` : ""}
    </section>
  </div>
  <section class="go-sec"><h3>Máquinas e equipamentos</h3>
    <div class="go-cols go-eq2"><div><div class="go-sub">Na obra hoje</div>
      ${(r.equipamentos || []).map((m, i) => `<div class="go-linha3"><input data-k="equipamentos.${i}.nome" list="go-equips" value="${esc(m.nome || "")}" placeholder="Equipamento" aria-label="Equipamento" ${dis}>
        <select data-k="equipamentos.${i}.situacao" aria-label="Situação" ${dis}>${opt([...new Set(["Operando", "Parado", "Com problema", "Em manutenção", m.situacao || "Operando"])], m.situacao)}</select>
        <input data-k="equipamentos.${i}.qtd" inputmode="numeric" value="${esc(m.qtd ?? "")}" placeholder="Qtd" aria-label="Quantidade" class="go-qtd" ${dis}>
        ${E ? `<button class="card-btn del" title="Remover" onclick="GO.rdoRemover('equipamentos',${i})">🗑</button>` : ""}</div>`).join("") || '<div class="go-muted">Nenhum registro.</div>'}
      ${E ? `<button class="btn-sm" onclick="GO.rdoIncluir('equipamentos')">+ Equipamento</button>` : ""}</div>
    <div><div class="go-sub">O que mudou hoje</div>
      ${(r.equipMov || []).map((m, i) => `<div class="go-linha-mv"><select data-k="equipMov.${i}.tipo" aria-label="O que aconteceu" ${dis}>${Object.entries(MOV_EQUIP).map(([k, v]) => `<option value="${k}" ${m.tipo === k ? "selected" : ""}>${v}</option>`).join("")}</select>
        <input data-k="equipMov.${i}.nome" list="go-equips" value="${esc(m.nome || "")}" placeholder="Equipamento" aria-label="Equipamento" ${dis}>
        <input data-k="equipMov.${i}.obs" value="${esc(m.obs || "")}" placeholder="Detalhe (ex.: motor não liga)" aria-label="Detalhe" ${dis}>
        ${E ? `<button class="card-btn del" title="Remover" onclick="GO.rdoRemover('equipMov',${i})">🗑</button>` : ""}</div>`).join("") || '<div class="go-muted">Nada chegou, saiu ou deu problema.</div>'}
      ${E ? `<button class="btn-sm" onclick="GO.rdoIncluir('equipMov')">+ Mudança</button><div class="go-dica">Ao aprovar, a lista de equipamentos da empresa é atualizada.</div>` : ""}</div></div>
    <datalist id="go-equips">${[...new Set(S.equip.map(e => e.nome))].map(n => `<option value="${esc(n)}">`).join("")}</datalist>
  </section>
  <section class="go-sec"><h3>Atividades realizadas</h3>
    ${ativ || '<div class="go-muted">Nenhuma atividade registrada.</div>'}
    ${E ? `<div class="go-picker"><input id="rdo-busca-tarefa" placeholder="🔎 Vincular tarefa: digite o código ou a descrição" autocomplete="off"><div id="rdo-sug" class="go-sug"></div></div>
      <button class="btn-sm" onclick="GO.rdoIncluir('atividades')">+ Atividade sem tarefa vinculada</button>` : ""}
  </section>
  <section class="go-sec"><h3>Material solicitado</h3>
    ${(r.materiais || []).map((m, i) => `<div class="go-linha3"><input data-k="materiais.${i}.item" value="${esc(m.item || "")}" placeholder="Material" ${dis}>
      <input data-k="materiais.${i}.quantidade" value="${esc(m.quantidade || "")}" placeholder="Quantidade (ex.: 10 sacos)" ${dis}>
      <select data-k="materiais.${i}.urgente" ${dis}><option value="Não">Normal</option><option value="Sim" ${m.urgente === true || m.urgente === "Sim" ? "selected" : ""}>⚠️ Urgente</option></select>
      ${E ? `<button class="card-btn del" onclick="GO.rdoRemover('materiais',${i})">🗑</button>` : ""}</div>`).join("") || '<div class="go-muted">Nenhum pedido.</div>'}
    ${E ? `<button class="btn-sm" onclick="GO.rdoIncluir('materiais')">+ Material</button>` : ""}
    <div class="fgf" style="margin-top:10px"><label class="fl">Para amanhã (material, gente, liberação)</label><textarea data-k="amanha" ${dis}>${esc(r.amanha || "")}</textarea></div>
  </section>
  <div class="go-cols">
    <section class="go-sec"><h3>Ocorrências e impedimentos</h3>
      <div class="fgf"><label class="fl">Ocorrências</label><textarea data-k="ocorrencias" ${dis}>${esc(r.ocorrencias || "")}</textarea></div>
      <div class="fgf"><label class="fl">Impedimentos</label><textarea data-k="impedimentos" ${dis}>${esc(r.impedimentos || "")}</textarea></div>
      <div class="fgf"><label class="fl">Observações gerais</label><textarea data-k="observacoes" ${dis}>${esc(r.observacoes || "")}</textarea></div>
    </section>
    <section class="go-sec"><h3>Fotos e anexos <span class="go-muted">(${(r.fotos || []).length})</span></h3>
      <div class="go-fotos">${(r.fotos || []).map((f, i) => `<div class="go-foto">${f.thumb ? `<img src="${f.thumb}" alt="" onclick="GO.baixarArquivo('${esc(f.id)}')">` : `<div class="go-foto-arq" onclick="GO.baixarArquivo('${esc(f.id)}')">📎<br>${esc(f.nome)}</div>`}
        <input data-k="fotos.${i}.legenda" value="${esc(f.legenda || "")}" placeholder="Legenda" ${dis}>${E ? `<button class="card-btn del" onclick="GO.rdoRemoverFoto(${i})">🗑</button>` : ""}</div>`).join("") || '<div class="go-muted">Nenhuma foto.</div>'}</div>
      ${E ? `<label class="btn-sm go-upload">📷 Incluir fotos ou anexos<input type="file" multiple accept="image/*,application/pdf,.doc,.docx,.xls,.xlsx" onchange="GO.rdoFotos(this)"></label><div class="go-dica">Fotos são reduzidas para até 1600 px. Anexos até 700 KB.</div>` : ""}
    </section>
  </div>
  <section class="go-sec"><h3>Autoria e aprovação</h3>
    <div class="go-resumo"><div>Autor: <b>${esc(r.autorNome || "—")}</b></div><div>Responsável pela aprovação: <b>${esc(r.aprovadorNome || "—")}</b>${r.aprovadoEm && fmtDataHora(r.aprovadoEm) !== "—" ? ` em ${fmtDataHora(r.aprovadoEm)}` : ""}</div></div>
    <div class="go-hist">${eventos.map(e => `<div class="go-hist-i"><div class="go-hist-h"><b>${esc(e.porNome || "—")}</b> · ${fmtDataHora(e.emISO)} · ${esc({ criar: "criou", salvar: "salvou", enviar: "enviou para aprovação", rascunho: "voltou para rascunho", devolver: "devolveu para correção", aprovar: "aprovou", reabrir: "reabriu para correção", cancelar: "cancelou" }[e.acao] || e.acao)}${e.versao ? ` (versão ${e.versao})` : ""}</div>${e.motivo ? `<div class="go-muted">Motivo: ${esc(e.motivo)}</div>` : ""}</div>`).join("")}</div>
  </section>
  <div class="go-erro" id="rdo-err"></div>
  <div class="go-barra-acoes">${acoesRdo(r, P)}</div>`;
  if (E) {
    $("obra-corpo").querySelectorAll("[data-k]").forEach(el => el.addEventListener(el.tagName === "SELECT" ? "change" : "input", () => rdoSet(el.dataset.k, el.value)));
    const busca = $("rdo-busca-tarefa");
    busca.addEventListener("input", () => sugerirTarefas(busca.value));
    busca.addEventListener("focus", () => sugerirTarefas(busca.value));
  }
}
function acoesRdo(r, P) {
  const b = [];
  if (rdoEditavel(r)) {
    if (r.status === "rascunho" && !(r.versao > 0) && (P.gerir || r.autorUid === uid())) b.push(`<button class="btn-cancel" style="margin-right:auto" onclick="GO.excluirRdo()">Excluir rascunho</button>`);
    if (P.gerir && r.status !== "cancelado") b.push(`<button class="btn-cancel" onclick="GO.cancelarRdo()">Cancelar RDO</button>`);
    b.push(`<button class="btn-cancel" onclick="GO.salvarRdo()">Salvar</button>`);
    if (r.status === "rascunho") b.push(`<button class="btn-save" onclick="GO.salvarRdo('enviado')">Enviar para aprovação</button>`);
    if (r.status === "enviado") {
      b.push(`<button class="btn-cancel" onclick="GO.salvarRdo('rascunho')">Voltar para rascunho</button>`);
      if (P.gerir) b.push(`<button class="btn-save" onclick="GO.aprovarRdo()">✔ Aprovar e lançar produção</button>`);
    }
  } else if (r.status === "aprovado" && P.gerir) {
    b.push(`<button class="btn-cancel" onclick="GO.cancelarRdo()">Cancelar RDO</button>`);
    b.push(`<button class="btn-save" onclick="GO.reabrirRdo()">Reabrir para correção</button>`);
  }
  return b.join("");
}
function rdoSet(path, valor) {
  const ks = path.split("."); let o = S.rdoEd.v;
  for (let i = 0; i < ks.length - 1; i++) { o[ks[i]] = o[ks[i]] ?? (/^\d+$/.test(ks[i + 1]) ? [] : {}); o = o[ks[i]]; }
  o[ks[ks.length - 1]] = valor;
  S.rdoEd.dirty = true;
}
function rdoIncluir(lista) {
  const v = S.rdoEd.v;
  v[lista] = v[lista] || [];
  v[lista].push(lista === "maoDeObra" ? { funcao: "", empresa: "Própria", qtd: "" } : lista === "equipamentos" ? { nome: "", situacao: "Operando", qtd: 1 } : lista === "equipMov" ? { tipo: "chegou", nome: "", obs: "" }
    : lista === "materiais" ? { item: "", quantidade: "", urgente: false } : { itemId: null, descricao: "", obs: "" });
  S.rdoEd.dirty = true; desenharRdoEditor();
}
function rdoRemover(lista, i) { S.rdoEd.v[lista].splice(i, 1); S.rdoEd.dirty = true; desenharRdoEditor(); }
function sugerirTarefas(txt) {
  const box = $("rdo-sug"); const b = semAcento(txt.trim());
  const ja = new Set((S.rdoEd.v.atividades || []).map(a => a.itemId).filter(Boolean));
  const lista = S.modelo.tarefas.filter(t => !ja.has(t.id) && (!b || semAcento(t.codigo).includes(b) || semAcento(t.descricao).includes(b)))
    .sort((x, y) => (x.situacao === "concluida") - (y.situacao === "concluida") || (x.ordem ?? 0) - (y.ordem ?? 0)).slice(0, 15);
  box.innerHTML = lista.map(t => `<div class="go-sug-i" onmousedown="GO.rdoVincular('${esc(t.id)}')"><b>${esc(t.codigo)}</b> ${esc(t.descricao)} <span class="go-muted">${t.modo === "producao" ? `${fmtNum(t.qtdExecutada || 0)}/${fmtNum(t.qtdPrevista || 0)} ${esc(t.unidade || "")}` : fmtPct(t.calc.avanco)}</span></div>`).join("")
    || `<div class="go-sug-i go-muted">Nenhuma tarefa encontrada.</div>`;
  box.style.display = "block";
  $("rdo-busca-tarefa").onblur = () => setTimeout(() => box.style.display = "none", 150);
}
function rdoVincular(itemId) {
  const t = S.itens.find(i => i.id === itemId); if (!t) return;
  const v = S.rdoEd.v; v.atividades = v.atividades || [];
  if (v.atividades.filter(a => a.itemId).length >= MAX_ATIV_RDO) { toast(`Limite de ${MAX_ATIV_RDO} tarefas por RDO`); return; }
  v.atividades.push({ itemId, codigo: t.codigo, descricao: t.descricao, unidade: t.unidade || "", qtd: "", percentual: "", obs: "" });
  S.rdoEd.dirty = true; desenharRdoEditor();
  setTimeout(() => { const ins = $("obra-corpo").querySelectorAll(`[data-k^="atividades.${v.atividades.length - 1}."]`); ins[0] && ins[0].focus(); }, 30);
}
async function rdoFotos(input) {
  const files = [...input.files]; input.value = "";
  const v = S.rdoEd.v; v.fotos = v.fotos || [];
  if (v.fotos.length + files.length > 30) { toast("Limite de 30 fotos/anexos por RDO"); return; }
  toast("Enviando…");
  try {
    for (const f of files) v.fotos.push({ ...(await salvarArquivo(f, { tipo: "rdo", id: S.rdoEd.id })), legenda: "" });
    await updateDoc(R("rdos", S.rdoEd.id), { fotos: v.fotos, atualizadoEm: serverTimestamp() });
    desenharRdoEditor(); toast("Arquivos incluídos");
  } catch (e) { toast(erroMsg(e)); desenharRdoEditor(); }
}
async function rdoRemoverFoto(i) {
  const v = S.rdoEd.v, f = v.fotos[i];
  if ((await perguntar("Remover arquivo", `Remover “${esc(f.nome)}” deste RDO?`, { botao: "Remover", perigo: true })) === null) return;
  v.fotos.splice(i, 1);
  try {
    await updateDoc(R("rdos", S.rdoEd.id), { fotos: v.fotos, atualizadoEm: serverTimestamp() });
    const b = writeBatch(C.db); b.delete(R("arquivos", f.id)); b.commit().catch(() => {});
    desenharRdoEditor();
  } catch (e) { toast(erroMsg(e)); }
}

/** Normaliza e valida o conteúdo editável do RDO. */
function normalizarRdo(v) {
  const erros = [];
  const num = (x, nome, { inteiro = false, min = 0, max = Infinity } = {}) => {
    if (x === "" || x == null) return null;
    const n = parseNum(x);
    if (isNaN(n) || n < min || n > max || (inteiro && !Number.isInteger(n))) { erros.push(`${nome}: valor inválido (${x}).`); return null; }
    return n;
  };
  const out = {
    clima: { manha: v.clima?.manha || "", tarde: v.clima?.tarde || "", noite: v.clima?.noite || "", condicao: v.clima?.condicao || "praticavel",
      impacto: (v.clima?.impacto || "").trim(), horasParadas: num(v.clima?.horasParadas, "Horas paralisadas", { max: 24 }) ?? 0 },
    maoDeObra: (v.maoDeObra || []).filter(m => (m.funcao || "").trim() || m.qtd).map((m, i) => ({ funcao: (m.funcao || "").trim(), empresa: (m.empresa || "").trim(), qtd: num(m.qtd, `Mão de obra, linha ${i + 1}`, { inteiro: true }) ?? 0 })),
    equipamentos: (v.equipamentos || []).filter(m => (m.nome || "").trim()).map((m, i) => ({ nome: m.nome.trim(), situacao: m.situacao || "Operando", qtd: num(m.qtd, `Equipamento, linha ${i + 1}`, { inteiro: true }) ?? 1 })),
    equipMov: (v.equipMov || []).filter(m => (m.nome || "").trim()).map(m => ({ tipo: MOV_EQUIP[m.tipo] ? m.tipo : "chegou", nome: m.nome.trim(), obs: String(m.obs || "").trim(), qtd: Number(m.qtd) > 0 ? Number(m.qtd) : null })),
    atividades: (v.atividades || []).filter(a => a.itemId || (a.descricao || "").trim()).map(a => {
      const rot = a.codigo ? `Atividade ${a.codigo}` : "Atividade";
      return { itemId: a.itemId || null, codigo: a.codigo || "", descricao: (a.descricao || "").trim(), unidade: a.unidade || "",
        qtd: num(a.qtd, `${rot} — quantidade do dia`), percentual: num(a.percentual, `${rot} — avanço`, { max: 100 }), obs: (a.obs || "").trim() };
    }),
    ocorrencias: (v.ocorrencias || "").trim(), impedimentos: (v.impedimentos || "").trim(), observacoes: (v.observacoes || "").trim(),
    materiais: (v.materiais || []).filter(m => (m.item || "").trim()).map(m => ({ item: m.item.trim(), quantidade: String(m.quantidade || "").trim(), urgente: m.urgente === true || m.urgente === "Sim" })),
    amanha: (v.amanha || "").trim(),
    fotos: (v.fotos || []).map(f => ({ id: f.id, nome: f.nome, tipo: f.tipo || "", tamanho: f.tamanho || 0, thumb: f.thumb || null, legenda: (f.legenda || "").trim() }))
  };
  if (out.atividades.filter(a => a.itemId).length > MAX_ATIV_RDO) erros.push(`Máximo de ${MAX_ATIV_RDO} tarefas vinculadas por RDO.`);
  return { out, erros };
}
const evento = (acao, extra = {}) => ({ acao, porUid: uid(), porNome: meuNome(), emISO: new Date().toISOString(), ...extra });

async function salvarRdo(novoStatus) {
  const ed = S.rdoEd, r = ed.v, err = $("rdo-err");
  const { out, erros } = normalizarRdo(r);
  if (erros.length) { err.innerHTML = erros.map(esc).join("<br>"); return false; }
  if (novoStatus === "enviado" && !out.atividades.length && !out.ocorrencias && !out.observacoes) { err.textContent = "Inclua ao menos uma atividade, ocorrência ou observação antes de enviar."; return false; }
  const status = novoStatus || r.status;
  try {
    const b = writeBatch(C.db);
    const eventos = [...(r.eventos || [])];
    eventos.push(evento(novoStatus === "enviado" ? "enviar" : novoStatus === "rascunho" ? "rascunho" : "salvar"));
    b.update(R("rdos", ed.id), { ...out, status, eventos, atualizadoEm: serverTimestamp(), atualizadoPor: uid() });
    if (novoStatus && novoStatus !== r.status) regHist(b, S.obraId, { alvoTipo: "rdo", alvoId: ed.id, acao: novoStatus, resumo: `RDO de ${fmtData(r.data)}: ${STATUS_RDO[r.status]} → ${STATUS_RDO[novoStatus]}`, campos: { status: { antes: r.status, depois: novoStatus } } });
    await b.commit();
    ed.dirty = false;
    toast(novoStatus === "enviado" ? "RDO enviado para aprovação" : "RDO salvo");
    return true;
  } catch (e) { err.textContent = erroMsg(e); return false; }
}

/** Aprovação: lança a produção nas tarefas numa única transação, com id fixo por RDO/versão/tarefa. */
export function agregarAtividades(atividades) {
  const ag = new Map();
  for (const a of atividades || []) {
    if (!a.itemId) continue;
    const g = ag.get(a.itemId) || { itemId: a.itemId, qtd: 0, temQtd: false, percentual: null };
    if (a.qtd != null && a.qtd !== "") { g.qtd = arred(g.qtd + Number(a.qtd)); g.temQtd = true; }
    if (a.percentual != null && a.percentual !== "") g.percentual = Math.max(g.percentual ?? 0, Number(a.percentual));
    ag.set(a.itemId, g);
  }
  return [...ag.values()];
}
async function aprovarRdo() {
  const ed = S.rdoEd, err = $("rdo-err");
  if (ed.dirty && !(await salvarRdo())) return;
  const r = S.rdos.find(x => x.id === ed.id) || ed.v;
  const ag = agregarAtividades(r.atividades);
  const faltando = ag.filter(g => !S.itens.some(i => i.id === g.itemId));
  if (faltando.length) { err.textContent = "Há atividades vinculadas a tarefas que foram excluídas. Remova-as antes de aprovar."; return; }
  const acima = ag.filter(g => { const it = S.itens.find(i => i.id === g.itemId); return it.modo === "producao" && it.qtdPrevista > 0 && (it.qtdExecutada || 0) + g.qtd > it.qtdPrevista + 1e-9; });
  const ok = await perguntar("Aprovar RDO", `Aprovar o relatório de <b>${fmtData(r.data)}</b> e lançar a produção em <b>${ag.length}</b> tarefa(s)?${acima.length ? `<br><br>▲ ${acima.length} tarefa(s) ficarão acima da quantidade prevista: ${esc(acima.map(g => S.itens.find(i => i.id === g.itemId).codigo).join(", "))}.` : ""}`, { botao: "Aprovar" });
  if (ok === null) return;
  try {
    await aprovarRdoTx(S.obraId, ed.id);
    toast(await aplicarEquipDoRdo(S.obraId, r));
  } catch (e) { console.error(e); err.textContent = erroMsg(e); }
}
export async function aprovarRdoTx(obraId, rdoId, ctx = { db: C.db, uid: uid(), nome: meuNome() }) {
  const Rf = (...p) => doc(ctx.db, "obras", obraId, ...p);
  await runTransaction(ctx.db, async tx => {
    const rs = await tx.get(Rf("rdos", rdoId));
    if (!rs.exists()) throw new Error("RDO não encontrado.");
    const r = rs.data();
    if (r.status !== "enviado") throw new Error(`Este RDO não está aguardando aprovação (situação atual: ${STATUS_RDO[r.status] || r.status}). Nada foi lançado.`);
    const versao = (r.versao || 0) + 1;
    const ag = agregarAtividades(r.atividades);
    const itens = {}, lrefs = {};
    for (const g of ag) {
      const s = await tx.get(Rf("itens", g.itemId));
      if (!s.exists()) throw new Error(`A tarefa ${g.itemId} não existe mais.`);
      itens[g.itemId] = s.data();
    }
    for (const g of ag) {
      lrefs[g.itemId] = Rf("lancamentos", `${rdoId}__v${versao}__${g.itemId}`);
      if ((await tx.get(lrefs[g.itemId])).exists()) throw new Error(`A produção da versão ${versao} deste RDO já foi lançada. Nada foi somado de novo.`);
    }
    const ids = [];
    for (const g of ag) {
      const it = itens[g.itemId], prod = (it.modo || "manual") === "producao";
      const antes = Number(it.qtdExecutada) || 0, q = prod && g.temQtd ? g.qtd : 0, depois = arred(antes + q);
      const pA = Number(it.percentual) || 0, pD = !prod && g.percentual != null ? g.percentual : pA;
      const lref = lrefs[g.itemId];
      tx.set(lref, { tipo: "rdo", rdoId, versao, itemId: g.itemId, codigo: it.codigo, modo: it.modo || "manual", qtd: q, antes, depois, unidade: it.unidade || "",
        percentualAntes: pA, percentualDepois: pD, data: r.data, autorUid: ctx.uid, autorNome: ctx.nome, em: serverTimestamp() });
      ids.push(lref.id);
      const patch = { ultimoLanc: lref.id };
      if (q !== 0) patch.qtdExecutada = depois;
      if (pD !== pA) patch.percentual = pD;
      Object.assign(patch, autoDatasReais(it, patch, r.data));
      tx.update(Rf("itens", g.itemId), { ...patch, atualizadoEm: serverTimestamp(), atualizadoPor: ctx.uid });
      const a = calcAvanco(it)?.avanco ?? 0, b = calcAvanco({ ...it, ...patch })?.avanco ?? 0;
      if (q !== 0 || pD !== pA) {
        regHistCtx(tx, ctx, obraId, { alvoTipo: "item", alvoId: g.itemId, acao: "producao", resumo: `RDO ${fmtData(r.data)} aprovado (v${versao})`,
          campos: { ...(q !== 0 ? { qtdExecutada: { antes, depois } } : {}), ...(pD !== pA ? { percentual: { antes: pA, depois: pD } } : {}), ...(a !== b ? { avanco: { antes: a, depois: b } } : {}) } });
        regSerieCtx(tx, ctx, obraId, g.itemId, a, b, r.data);
      }
    }
    tx.update(Rf("rdos", rdoId), { status: "aprovado", versao, aprovadorUid: ctx.uid, aprovadorNome: ctx.nome, aprovadoEm: serverTimestamp(), lancamentos: ids,
      eventos: [...(r.eventos || []), { acao: "aprovar", versao, porUid: ctx.uid, porNome: ctx.nome, emISO: new Date().toISOString() }], atualizadoEm: serverTimestamp() });
    regHistCtx(tx, ctx, obraId, { alvoTipo: "rdo", alvoId: rdoId, acao: "aprovar", resumo: `RDO de ${fmtData(r.data)} aprovado (versão ${versao}, ${ids.length} lançamento(s))`, campos: { status: { antes: "enviado", depois: "aprovado" } } });
  });
}
function regHistCtx(w, ctx, obraId, h) {
  w.set(doc(collection(ctx.db, "obras", obraId, "historico")), { campos: null, ...h, autorUid: ctx.uid, autorNome: ctx.nome, em: serverTimestamp(), emISO: new Date().toISOString() });
}
function regSerieCtx(w, ctx, obraId, itemId, antes, depois, dataRef) {
  if (antes === depois) return;
  w.set(doc(collection(ctx.db, "obras", obraId, "serie")), { itemId, antes, depois, dataRef, autorUid: ctx.uid, em: serverTimestamp() });
}

/** Reabrir (→ rascunho) ou cancelar (→ cancelado) um RDO aprovado: estorna cada lançamento uma única vez. */
export async function estornarRdoTx(obraId, rdoId, novoStatus, motivo, ctx = { db: C.db, uid: uid(), nome: meuNome() }) {
  const Rf = (...p) => doc(ctx.db, "obras", obraId, ...p);
  await runTransaction(ctx.db, async tx => {
    const rs = await tx.get(Rf("rdos", rdoId));
    const r = rs.data();
    if (r.status !== "aprovado") throw new Error("Este RDO não está aprovado.");
    const lancs = [];
    for (const id of r.lancamentos || []) { const s = await tx.get(Rf("lancamentos", id)); if (s.exists()) lancs.push({ id, ...s.data() }); }
    const itens = {};
    for (const l of lancs) if (!itens[l.itemId]) { const s = await tx.get(Rf("itens", l.itemId)); itens[l.itemId] = s.exists() ? s.data() : null; }
    for (const l of lancs) if ((await tx.get(Rf("lancamentos", l.id + "__estorno"))).exists()) throw new Error("Este lançamento já foi estornado. Nada foi alterado.");
    for (const l of lancs) {
      const it = itens[l.itemId]; if (!it) continue;
      const antes = Number(it.qtdExecutada) || 0, depois = arred(antes - (Number(l.qtd) || 0));
      if (depois < -1e-9) throw new Error(`A tarefa ${it.codigo} ficaria com acumulado negativo (${fmtNum(depois)}). Revise os ajustes feitos depois da aprovação.`);
      const pAtual = Number(it.percentual) || 0;
      let pNovo = pAtual, revertido = true;
      if (l.percentualDepois !== l.percentualAntes) { if (pAtual === l.percentualDepois) pNovo = l.percentualAntes; else revertido = false; }
      const eref = Rf("lancamentos", l.id + "__estorno");
      tx.set(eref, { tipo: "estorno", origem: l.id, rdoId, versao: l.versao, itemId: l.itemId, codigo: it.codigo, modo: it.modo || "manual", qtd: -(Number(l.qtd) || 0) || 0, antes, depois,
        unidade: it.unidade || "", percentualAntes: pAtual, percentualDepois: pNovo, percentualRevertido: revertido, motivo, data: r.data, autorUid: ctx.uid, autorNome: ctx.nome, em: serverTimestamp() });
      const patch = { ultimoLanc: eref.id };
      if (l.qtd) patch.qtdExecutada = depois;
      if (pNovo !== pAtual) patch.percentual = pNovo;
      Object.assign(patch, autoDatasReais(it, patch, hojeISO()));
      tx.update(Rf("itens", l.itemId), { ...patch, atualizadoEm: serverTimestamp(), atualizadoPor: ctx.uid });
      const a = calcAvanco(it)?.avanco ?? 0, b = calcAvanco({ ...it, ...patch })?.avanco ?? 0;
      itens[l.itemId] = { ...it, ...patch };
      regHistCtx(tx, ctx, obraId, { alvoTipo: "item", alvoId: l.itemId, acao: "estorno", resumo: `Estorno do RDO ${fmtData(r.data)} (v${l.versao}) — ${motivo}${revertido ? "" : " · percentual não revertido: foi alterado depois da aprovação"}`,
        campos: { ...(l.qtd ? { qtdExecutada: { antes, depois } } : {}), ...(pNovo !== pAtual ? { percentual: { antes: pAtual, depois: pNovo } } : {}), ...(a !== b ? { avanco: { antes: a, depois: b } } : {}) } });
      regSerieCtx(tx, ctx, obraId, l.itemId, a, b, hojeISO());
    }
    tx.update(Rf("rdos", rdoId), { status: novoStatus, lancamentos: [], atualizadoEm: serverTimestamp(),
      eventos: [...(r.eventos || []), { acao: novoStatus === "cancelado" ? "cancelar" : "reabrir", motivo, versao: r.versao, porUid: ctx.uid, porNome: ctx.nome, emISO: new Date().toISOString() }] });
    regHistCtx(tx, ctx, obraId, { alvoTipo: "rdo", alvoId: rdoId, acao: novoStatus === "cancelado" ? "cancelar" : "reabrir",
      resumo: `RDO de ${fmtData(r.data)} ${novoStatus === "cancelado" ? "cancelado" : "reaberto para correção"} — ${lancs.length} lançamento(s) estornado(s). Motivo: ${motivo}`, campos: { status: { antes: "aprovado", depois: novoStatus } } });
  });
}
async function reabrirRdo() {
  const m = await perguntar("Reabrir para correção", "A produção lançada por este relatório será <b>estornada</b> das tarefas (o histórico fica guardado). Depois de corrigido e aprovado de novo, a produção entra outra vez com uma nova versão.", { campo: true, obrigatorio: true, botao: "Reabrir", placeholder: "Motivo da correção" });
  if (m === null) return;
  try { S.rdoEd.dirty = false; await estornarRdoTx(S.obraId, S.rdoEd.id, "rascunho", m); toast("RDO reaberto — produção estornada"); }
  catch (e) { $("rdo-err").textContent = erroMsg(e); }
}
async function cancelarRdo() {
  const r = S.rdoEd.v;
  const m = await perguntar("Cancelar RDO", r.status === "aprovado" ? "A produção lançada por este relatório será <b>estornada</b> das tarefas e o relatório ficará cancelado (não é apagado)." : "O relatório ficará cancelado (não é apagado).", { campo: true, obrigatorio: true, botao: "Cancelar RDO", perigo: true, placeholder: "Motivo do cancelamento" });
  if (m === null) return;
  try {
    S.rdoEd.dirty = false;
    if (r.status === "aprovado") await estornarRdoTx(S.obraId, S.rdoEd.id, "cancelado", m);
    else {
      const b = writeBatch(C.db);
      b.update(R("rdos", S.rdoEd.id), { status: "cancelado", eventos: [...(r.eventos || []), evento("cancelar", { motivo: m })], atualizadoEm: serverTimestamp() });
      regHist(b, S.obraId, { alvoTipo: "rdo", alvoId: S.rdoEd.id, acao: "cancelar", resumo: `RDO de ${fmtData(r.data)} cancelado — ${m}`, campos: { status: { antes: r.status, depois: "cancelado" } } });
      await b.commit();
    }
    toast("RDO cancelado");
  } catch (e) { $("rdo-err").textContent = erroMsg(e); }
}
async function excluirRdo() {
  const r = S.rdoEd.v;
  if ((await perguntar("Excluir rascunho", `Excluir o rascunho de ${fmtData(r.data)}? Esta ação não pode ser desfeita.`, { botao: "Excluir", perigo: true })) === null) return;
  try {
    const b = writeBatch(C.db);
    b.delete(R("rdos", r.id));
    regHist(b, S.obraId, { alvoTipo: "rdo", alvoId: r.id, acao: "excluir", resumo: `Rascunho do RDO de ${fmtData(r.data)} excluído` });
    await b.commit();
    for (const f of r.fotos || []) { const b2 = writeBatch(C.db); b2.delete(R("arquivos", f.id)); b2.commit().catch(() => {}); }
    S.rdoEd = null;
    location.hash = raizCliente();
  } catch (e) { $("rdo-err").textContent = erroMsg(e); }
}

// ---------------------------------------------------------------------
// Painel de acompanhamento
// ---------------------------------------------------------------------
function criterioAvanco(c) {
  return c.ponderado != null
    ? { rotulo: "Avanço físico ponderado", valor: c.ponderado, criterio: `Critério: soma de (peso × avanço) ÷ soma dos pesos das ${c.total} tarefas. Em tarefas por produção, avanço = executado ÷ previsto (limitado a 100%).` }
    : { rotulo: "Média simples do avanço das tarefas", valor: c.mediaSimples, criterio: `Não é avanço físico ponderado: ${c.semPeso} de ${c.total} tarefa(s) sem peso. Cada tarefa conta igual, independentemente do tamanho. Defina pesos (ex.: valor orçado) em todas as tarefas para ver o avanço físico.` };
}
/** Previsto (pelos prazos) e feito (pelos avanços lançados), dia a dia. Os dois usam a mesma conta do Cronograma. Puro — testado separadamente. */
export function serieEvolucao(tarefas, eventos, hoje = hojeISO()) {
  if (!tarefas.length) return [];
  const ids = new Set(tarefas.map(t => t.id)), comPeso = tarefas.every(t => Number(t.peso) > 0), peso = t => comPeso ? Number(t.peso) : 1;
  const total = tarefas.reduce((s, t) => s + peso(t), 0), est = new Map();
  const ev = eventos.filter(e => ids.has(e.itemId) && e.dataRef && e.dataRef <= hoje).sort((a, b) => a.dataRef.localeCompare(b.dataRef) || (a.ord || 0) - (b.ord || 0));
  const prazos = tarefas.flatMap(t => [t.inicioPrev, t.fimPrev]).filter(Boolean).sort();
  const ini = [prazos[0], ev[0]?.dataRef, hoje].filter(Boolean).sort()[0], fim = [prazos[prazos.length - 1], hoje].filter(Boolean).sort().pop();
  const datas = new Set([ini, ...ev.map(e => e.dataRef), hoje, fim]);
  const passo = Math.max(1, Math.round(diasEntre(ini, fim) / 60));
  for (let d = ini; d < fim; d = somaDias(d, passo)) datas.add(d);
  let k = 0;
  const marcos = new Set([...ev.map(e => e.dataRef), hoje]);
  const pts = [{ data: somaDias(ini, -1), previsto: previstoAte(tarefas, somaDias(ini, -1)), feito: 0 }, ...[...datas].sort().map(d => {
    while (k < ev.length && ev[k].dataRef <= d) { est.set(ev[k].itemId, ev[k].depois); k++; }
    const feito = d > hoje ? null : tarefas.reduce((s, t) => s + peso(t) * (d === hoje ? t.calc.avanco ?? 0 : est.get(t.id) || 0), 0) / total;
    return { data: d, previsto: previstoAte(tarefas, d), feito };
  })];
  // entre um lançamento e outro a obra andou aos poucos: liga os pontos em vez de desenhar degraus
  let a = 0;
  pts.forEach((p, i) => {
    if (!marcos.has(p.data)) return;
    for (let j = a + 1; j < i; j++) pts[j].feito = pts[a].feito + (p.feito - pts[a].feito) * diasEntre(pts[a].data, pts[j].data) / diasEntre(pts[a].data, p.data);
    a = i;
  });
  return pts;
}
function desenharCurva(el, pts) {
  const feitos = pts.filter(p => p.feito != null), prev = pts.filter(p => p.previsto != null);
  if (diasEntre(pts[0].data, pts[pts.length - 1].data) < 2) { el.innerHTML = `<p class="ob-nada">A curva aparece quando houver prazos ou avanço lançado.</p>`; return; }
  const W = Math.max(280, el.clientWidth || 600), H = 230, L = 38, D = 14, T = 20, B = 26, ini = pts[0].data, total = diasEntre(ini, pts[pts.length - 1].data);
  const x = d => L + diasEntre(ini, d) / total * (W - L - D), y = v => T + (100 - v) / 100 * (H - T - B);
  const linha = (l, k) => l.map((p, i) => `${i ? "L" : "M"}${x(p.data).toFixed(1)},${y(p[k]).toFixed(1)}`).join("");
  const agora = feitos[feitos.length - 1], n = Math.max(2, Math.floor((W - L - D) / 90)), marcas = Array.from({ length: n + 1 }, (_, i) => somaDias(ini, Math.round(total * i / n)));
  el.innerHTML = `<div class="pc-g"><svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="Feito ${fmtPct(Math.round(agora.feito))}${prev.length ? `, previsto para hoje ${fmtPct(Math.round(prev.find(p => p.data === agora.data).previsto))}` : ""}">
    ${[0, 50, 100].map(v => `<line x1="${L}" x2="${W - D}" y1="${y(v)}" y2="${y(v)}" stroke="#E6EBF2"/><text x="${L - 7}" y="${y(v) + 4}" text-anchor="end">${v}%</text>`).join("")}
    ${marcas.map((d, i) => `<text x="${x(d)}" y="${H - 7}" text-anchor="${i === 0 ? "start" : i === n ? "end" : "middle"}">${fmtData(d).slice(0, 5)}</text>`).join("")}
    <line x1="${x(agora.data)}" x2="${x(agora.data)}" y1="${T}" y2="${y(0)}" stroke="#9AA6BF"/><text x="${Math.min(W - 24, Math.max(L + 12, x(agora.data)))}" y="${T - 7}" text-anchor="middle">hoje</text>
    <path d="${linha(prev, "previsto")}" fill="none" stroke="#7C869E" stroke-width="2" stroke-dasharray="5 4"/>
    <path d="${linha(feitos, "feito")}L${x(agora.data)},${y(0)}L${x(ini)},${y(0)}Z" fill="#2C74DD" opacity=".1"/>
    <path d="${linha(feitos, "feito")}" fill="none" stroke="#2C74DD" stroke-width="2.5" stroke-linejoin="round"/>
    <circle cx="${x(agora.data)}" cy="${y(agora.feito)}" r="5" fill="#2C74DD" stroke="#fff" stroke-width="2"/>
    <line class="pc-c" y1="${T}" y2="${y(0)}" stroke="#535A77" visibility="hidden"/></svg><div class="go-tip" hidden></div></div>
    <div class="pc-l"><span><i></i>Feito</span>${prev.length ? `<span><i class="p"></i>Previsto pelos prazos</span>` : ""}</div>`;
  const svg = el.querySelector("svg"), dica = el.querySelector(".go-tip"), cruz = el.querySelector(".pc-c");
  svg.addEventListener("pointermove", e => {
    const r = svg.getBoundingClientRect(), dia = (e.clientX - r.left) / r.width * W;
    const p = pts.reduce((a, b) => Math.abs(x(b.data) - dia) < Math.abs(x(a.data) - dia) ? b : a), px = x(p.data);
    cruz.setAttribute("x1", px); cruz.setAttribute("x2", px); cruz.setAttribute("visibility", "visible");
    dica.hidden = false; dica.innerHTML = `<b>${fmtData(p.data)}</b>${p.feito == null ? "" : `<br>Feito: ${fmtPct(Math.round(p.feito))}`}${p.previsto == null ? "" : `<br>Previsto: ${fmtPct(Math.round(p.previsto))}`}`;
    dica.style.left = Math.max(0, Math.min(r.width - 130, px / W * r.width + (px > W / 2 ? -135 : 12))) + "px";
  });
  svg.addEventListener("pointerleave", () => { dica.hidden = true; cruz.setAttribute("visibility", "hidden"); });
}

const nomeEtapa = d => d.descricao === d.descricao.toUpperCase() ? d.descricao.charAt(0) + d.descricao.slice(1).toLowerCase() : d.descricao;
function renderPainel() {
  const M = S.modelo, c = M.cons, P = pode(), hoje = hojeISO(), o = obraAtual(), base = `#acompanhamento/${encodeURIComponent(S.obraId)}`;
  const vaz = `<div class="obra-vazio"><h3>Esta obra ainda não tem cronograma</h3><p>${P.gerir ? "Crie ou importe as tarefas para ver o andamento aqui." : "O andamento aparece aqui quando as tarefas forem cadastradas."}</p>${P.gerir ? `<div class="cg-vz"><a class="btn-new" href="${base}/tarefas">Abrir o Cronograma</a></div>` : ""}</div>`;
  const feito = Math.round(c.ponderado ?? c.mediaSimples ?? 0), pr = c.total ? previstoAte(M.tarefas, hoje) : null, prev = pr == null ? null : Math.round(pr), dif = prev == null ? null : feito - prev;
  const atras = M.tarefas.filter(t => t.atrasada).sort((a, b) => a.fimPrev.localeCompare(b.fimPrev)), semana = M.tarefas.filter(t => !t.atrasada && daSemana(t, hoje)).sort((a, b) => a.fimPrev.localeCompare(b.fimPrev));
  const fimObra = o.fimPrev || M.tarefas.map(t => t.fimPrev).filter(Boolean).sort().pop() || null, falta = fimObra ? diasEntre(hoje, fimObra) : null;
  const pend = S.rdos.filter(r => r.status === "enviado"), semPrazo = M.tarefas.filter(t => !t.inicioPrev || !t.fimPrev).length;
  const rdos = S.rdos.filter(r => r.status !== "cancelado").slice(0, 4), fotos = S.rdos.filter(r => r.status !== "cancelado").flatMap(r => (r.fotos || []).filter(f => f.thumb).map(f => ({ ...f, rdo: r.id }))).slice(0, 4);
  const rota = id => `#rdo/${encodeURIComponent(S.obraId)}/rdo/${encodeURIComponent(id)}`, dias = n => `${n} ${n === 1 ? "dia" : "dias"}`;
  const avisos = [
    pend.length && P.gerir ? `<a class="po-a" href="${pend.length === 1 ? rota(pend[0].id) : raizCliente()}"><b>${pend.length === 1 ? `RDO de ${fmtData(pend[0].data).slice(0, 5)} esperando aprovação` : `${pend.length} RDOs esperando aprovação`}</b><span>${pend.length === 1 ? "Conferir" : "Ver"}</span></a>` : "",
    semPrazo && P.gerir ? `<a class="po-a" href="${base}/tarefas"><b>${semPrazo === 1 ? "1 tarefa sem prazo" : `${semPrazo} tarefas sem prazo`}: não dá para comparar com o previsto</b><span>Completar</span></a>` : "",
    c.semPrevisto && P.gerir ? `<a class="po-a" href="${base}/tarefas"><b>${c.semPrevisto === 1 ? "1 tarefa sem a quantidade total" : `${c.semPrevisto} tarefas sem a quantidade total`}: o avanço fica em 0%</b><span>Completar</span></a>` : ""
  ].join("");
  const tarefa = t => `<button class="po-t" onclick="GO.abrirItem('${esc(t.id)}')"><span><b>${esc(t.descricao)}</b><small class="${t.atrasada ? "r" : ""}">${t.atrasada ? `Atrasada há ${dias(diasEntre(t.fimPrev, hoje))}` : `Até ${fmtData(t.fimPrev).slice(0, 5)}`}</small></span>${barra(t.calc.avanco)}<em>${fmtPct(Math.round(t.calc.avanco ?? 0))}</em></button>`;
  const agora = [...atras, ...semana];
  const porUn = new Map();
  for (const t of M.tarefas) if (t.modo === "producao") { const u = t.unidade || "sem unidade", g = porUn.get(u) || { prev: 0, exe: 0, n: 0 }; g.prev += Number(t.qtdPrevista) || 0; g.exe += Number(t.qtdExecutada) || 0; g.n++; porUn.set(u, g); }
  const etapa = d => { const v = d.cons.ponderado ?? d.cons.mediaSimples ?? 0, p = previstoAte(d.tarefas, hoje); return `<button class="go-etapa po-e" onclick="location.hash='${base}/tarefas';GO.verEtapa('${esc(d.id)}')">
      <span><b>${esc(nomeEtapa(d))}</b>${d.cons.atrasadas ? `<small class="r">${d.cons.atrasadas} ${d.cons.atrasadas === 1 ? "atrasada" : "atrasadas"}</small>` : v >= 100 ? `<small class="ok">Concluída</small>` : ""}</span>
      <span class="po-b"><i style="width:${v}%"></i>${p != null && p > 0 && p < 100 && v < 100 ? `<u style="left:${p}%" title="Previsto para hoje: ${fmtPct(Math.round(p))}"></u>` : ""}</span><em>${fmtPct(Math.round(v))}</em></button>`; };
  const diario = `<section class="go-sec"><div class="po-h"><h3>Últimos dias na obra</h3><a href="${raizCliente()}">Ver RDOs</a></div>
      ${rdos.map(r => { const g = (r.maoDeObra || []).reduce((s, m) => s + (Number(m.qtd) || 0), 0); return `<a class="po-d" href="${rota(r.id)}"><b>${fmtData(r.data).slice(0, 5)}</b><span>${esc((r.atividades || []).map(a => a.descricao).filter(Boolean).join(" · ") || "Nenhuma atividade informada")}<small>${g} ${g === 1 ? "pessoa" : "pessoas"}${r.status === "aprovado" ? "" : r.status === "enviado" ? " · esperando aprovação" : " · rascunho"}</small></span></a>`; }).join("") || `<p class="ob-nada">Nenhum RDO ainda.</p>`}
      ${fotos.length ? `<div class="po-f">${fotos.map(f => `<a href="${rota(f.rdo)}" title="${esc(f.legenda || `Foto de ${fmtData(f.rdo)}`)}"><img src="${esc(f.thumb)}" alt="${esc(f.legenda || `Foto de ${fmtData(f.rdo)}`)}" loading="lazy"></a>`).join("")}</div>` : ""}</section>`;
  $("obra-corpo").innerHTML = !c.total ? `${vaz}${rdos.length ? diario : ""}` : `
  <div class="po-top">
    <div class="po-hero"><div><b>${fmtPct(feito)}</b><span>da obra pronta</span></div>
      <div class="po-hb"><i style="width:${feito}%"></i>${prev != null ? `<u style="left:${prev}%"></u>` : ""}</div>
      <p>${dif == null ? "Complete os prazos das tarefas para comparar com o previsto." : `Previsto para hoje: ${fmtPct(prev)}. <strong>${feito >= 100 ? "Obra concluída." : dif < 0 ? `Está ${-dif} ${dif === -1 ? "ponto" : "pontos"} atrás.` : dif === 0 ? "Está em dia." : `Está ${dif} ${dif === 1 ? "ponto" : "pontos"} à frente.`}</strong>`}</p></div>
    <a class="ob-q ${atras.length ? "r" : ""}" href="${base}/tarefas"><b>${atras.length}</b><span>${atras.length === 1 ? "tarefa atrasada" : "tarefas atrasadas"}</span></a>
    <div class="ob-q"><b>${c.concluida}<small> de ${c.total}</small></b><span>tarefas concluídas</span></div>
    <div class="ob-q"><b>${fimObra ? fmtData(fimObra).slice(0, 5) : "—"}</b><span>${falta == null ? "término não informado" : falta > 0 ? `término previsto, ${falta === 1 ? "falta 1 dia" : `faltam ${falta} dias`}` : falta === 0 ? "término previsto, é hoje" : feito >= 100 ? "término previsto" : `término previsto, passou ${dias(-falta)}`}</span></div>
  </div>
  <div class="po-as"><span id="pn-sem"></span>${avisos}</div>
  <div class="go-cols po-c">
    <div><section class="go-sec"><h3>Previsto e feito</h3><div id="pn-graf"><p class="ob-nada">Carregando…</p></div></section>
    <section class="go-sec"><div class="po-h"><h3>Agora na obra</h3><a href="${base}/tarefas">Ver cronograma</a></div>${agora.slice(0, 7).map(tarefa).join("") || `<p class="ob-nada">Nenhuma tarefa atrasada nem prevista para esta semana.</p>`}${agora.length > 7 ? `<p class="ob-nada">E mais ${agora.length - 7} no Cronograma.</p>` : ""}</section></div>
    <div><section class="go-sec"><h3>Etapas</h3>${M.raiz.map(id => M.der.get(id)).map(d => d.tipo === "tarefa" ? tarefa(d) : etapa(d)).join("")}${prev != null ? `<div class="pc-l"><span><i class="u"></i>Onde deveria estar hoje</span></div>` : ""}</section>
    ${diario}</div>
  </div>
  <details class="go-sec po-m"><summary>Mais detalhes</summary>
    ${c.ponderado == null ? `<p>O avanço é a média simples das tarefas, porque ${c.semPeso === 1 ? "1 tarefa está" : `${c.semPeso} tarefas estão`} sem valor. Com o valor em todas, as maiores contam mais.</p>` : `<p>O avanço considera o valor de cada tarefa: as maiores contam mais.</p>`}
    ${porUn.size ? `<table class="go-tab"><thead><tr><th>Quantidades</th><th>Tarefas</th><th>Feito</th><th>Total</th></tr></thead><tbody>${[...porUn].map(([u, g]) => `<tr><td>${esc(u)}</td><td>${g.n}</td><td>${fmtNum(g.exe)}</td><td>${fmtNum(g.prev)}</td></tr>`).join("")}</tbody></table>` : ""}
    ${P.gerir ? `<button class="btn-sm" onclick="GO.conferir(this)">Conferir as quantidades lançadas</button><div id="pn-conf"></div>` : ""}</details>`;
  if (c.total) carregarSerie();
}
async function carregarSerie() {
  const alvo = $("pn-graf");
  try {
    const snap = await getDocs(COL("serie"));
    const ev = snap.docs.map((d, i) => ({ ...d.data(), ord: tsData(d.data().em)?.getTime() || i }));
    if (!alvo.isConnected) return;
    desenharCurva(alvo, serieEvolucao(S.modelo.tarefas, ev));
    // semana passada teve obra e ninguém lançou avanço de lá para cá
    const seg = somaDias(segundaDe(hojeISO()), -7), dom = somaDias(seg, 6);
    const houve = S.rdos.some(r => r.status !== "cancelado" && r.data >= seg && r.data <= dom) || S.modelo.tarefas.some(t => daSemana(t, seg));
    if (pode().gerir && obraAtual()?.situacao === "em_andamento" && houve && !ev.some(e => e.dataRef >= seg))
      $("pn-sem").innerHTML = `<button class="po-a" onclick="GO.fecharSemana('${seg}')"><b>Falta fechar a semana de ${fmtData(seg).slice(0, 5)} a ${fmtData(dom).slice(0, 5)}</b><span>Fechar a semana</span></button>`;
  } catch (e) { alvo.textContent = erroMsg(e); }
}
async function conferir(btn) {
  btn.disabled = true;
  try {
    const snap = await getDocs(COL("lancamentos"));
    const soma = new Map();
    snap.docs.forEach(d => { const l = d.data(); soma.set(l.itemId, arred((soma.get(l.itemId) || 0) + (Number(l.qtd) || 0))); });
    const dif = S.itens.filter(i => i.tipo === "tarefa").filter(i => Math.abs((soma.get(i.id) || 0) - (Number(i.qtdExecutada) || 0)) > 1e-6);
    $("pn-conf").innerHTML = dif.length ? `<div class="go-alerta-box">${dif.length} tarefa(s) com diferença: ${dif.map(i => `${esc(i.codigo)} (tarefa ${fmtNum(i.qtdExecutada || 0)} × lançamentos ${fmtNum(soma.get(i.id) || 0)})`).join("; ")}</div>`
      : `<div class="go-ok-box">✔ ${snap.size} lançamento(s) conferido(s). Todos os acumulados batem.</div>`;
  } catch (e) { $("pn-conf").textContent = erroMsg(e); }
  btn.disabled = false;
}

// ---------------------------------------------------------------------
// Bibliotecas externas (carregadas só quando usadas)
// ---------------------------------------------------------------------
const _libs = {};
function carregarScript(url) {
  return _libs[url] || (_libs[url] = new Promise((res, rej) => {
    const s = document.createElement("script"); s.src = url; s.onload = res;
    s.onerror = () => { delete _libs[url]; rej(new Error("Não foi possível carregar a biblioteca (" + url.split("/")[2] + "). Verifique a internet.")); };
    document.head.appendChild(s);
  }));
}
async function libXlsx() { if (!window.XLSX) await carregarScript(LIB.xlsx); return window.XLSX; }
export async function libPdf() { if (!window.jspdf) await carregarScript(LIB.jspdf); if (!window.jspdf.jsPDF.API.autoTable) await carregarScript(LIB.autotable); return window.jspdf.jsPDF; }
const serialExcel = iso => { const [y, m, d] = iso.split("-").map(Number); return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 864e5; };
const isoDeSerial = n => { const d = new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 864e5); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
export function parseDataPlanilha(v) {
  if (v == null || v === "") return { iso: null };
  if (typeof v === "number" && v > 20000 && v < 80000) return { iso: isoDeSerial(v) };
  if (v instanceof Date && !isNaN(v)) return { iso: hojeISO(v) };
  const s = String(v).trim();
  let m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (m) { const y = m[3].length === 2 ? 2000 + +m[3] : +m[3]; const iso = `${y}-${pad(m[2])}-${pad(m[1])}`; return validaIso(iso) ? { iso } : { erro: `data inválida “${s}”` }; }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m && validaIso(m[0])) return { iso: m[0] };
  return { erro: `data inválida “${s}” (use dd/mm/aaaa)` };
}
const validaIso = iso => { const [y, m, d] = iso.split("-").map(Number); const dt = new Date(y, m - 1, d); return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d; };

// ---------------------------------------------------------------------
// Exportação (Excel e PDF) — respeita os filtros atuais
// ---------------------------------------------------------------------
function linhasExport() {
  const ativo = filtroTarefaAtivo() || S.ui.etapa || S.ui.soEtapas;
  if (!ativo) { const out = []; const w = ids => ids.forEach(id => { const d = S.modelo.der.get(id); out.push(d); w(d.filhos); }); w(S.modelo.raiz); return out; }
  const salvo = S.ui.abertos; S.ui.abertos = new Set(S.itens.map(i => i.id));
  const r = linhasVisiveis(); S.ui.abertos = salvo; return r;
}
function descricaoFiltros() {
  const u = S.ui, p = [];
  if (u.busca) p.push(`busca “${u.busca}”`);
  if (u.situacao) p.push(u.situacao === "atrasada" ? "atrasadas" : SITUACOES_TAREFA[u.situacao]);
  if (u.resp) p.push(u.resp === "_sem" ? "sem responsável" : "resp. " + nomeUsuario(u.resp));
  if (u.etapa) p.push("etapa " + (S.modelo.der.get(u.etapa)?.codigo || ""));
  if (u.prazo) p.push({ atrasadas: "prazo vencido", 7: "vence em 7 dias", 30: "vence em 30 dias", sem: "sem prazo" }[u.prazo]);
  if (u.soEtapas) p.push("somente etapas");
  if (u.ocultarConcluidas) p.push("sem concluídas");
  return p.length ? "Filtros: " + p.join(", ") : "Todos os itens";
}
const avancoExport = d => d.tipo === "tarefa" ? (d.calc.avanco == null ? null : (d.calc.acima ? d.calc.real : d.calc.avanco)) : (d.cons.total ? (d.cons.ponderado ?? d.cons.mediaSimples) : null);
async function exportarXlsx() {
  try {
    const X = await libXlsx(), o = obraAtual(), rows = linhasExport();
    const cab = ["Código", "Tipo", "Descrição", "Responsável", "Início previsto", "Término previsto", "Início real", "Término real", "Modo", "Qtd. prevista", "Unidade", "Qtd. executada", "Avanço (%)", "Situação", "Atrasada", "Peso", "Observações"];
    const aoa = [[`${o.nome}${o.demo ? " (DEMONSTRAÇÃO — dados fictícios)" : ""} — Lista de tarefas`], [`Emitido em ${fmtDataHora(new Date())} · ${descricaoFiltros()}`], [], cab];
    for (const d of rows) {
      const t = d.tipo === "tarefa";
      aoa.push([d.codigo, TIPOS[d.tipo], "  ".repeat(d.nivel) + d.descricao, d.responsavelNome || nomeUsuario(d.responsavelUid) || "",
        t ? d.inicioPrev : d.inicioCalc, t ? d.fimPrev : d.fimCalc, t ? d.inicioReal : null, t ? d.fimReal : null,
        t ? (d.modo === "producao" ? "Produção" : "Percentual") : "", t && d.modo === "producao" ? d.qtdPrevista ?? null : null, t ? d.unidade || "" : "",
        t && d.modo === "producao" ? d.qtdExecutada || 0 : null, avancoExport(d) == null ? null : Math.round(avancoExport(d) * 10) / 10,
        SITUACOES_TAREFA[d.situacao], d.atrasada ? "Sim" : "Não", t ? d.peso ?? null : null, d.observacoes || ""]);
    }
    const ws = X.utils.aoa_to_sheet(aoa);
    for (let r = 4; r < aoa.length; r++) for (const c of [4, 5, 6, 7]) {
      const v = aoa[r][c], ref = X.utils.encode_cell({ r, c });
      if (v) ws[ref] = { t: "n", v: serialExcel(v), z: "dd/mm/yyyy" }; else delete ws[ref];
    }
    ws["!cols"] = [10, 9, 46, 18, 12, 12, 12, 12, 10, 12, 8, 12, 10, 13, 9, 8, 30].map(w => ({ wch: w }));
    const wb = X.utils.book_new(); X.utils.book_append_sheet(wb, ws, "Tarefas");
    X.writeFile(wb, `tarefas-${o.id}-${hojeISO()}.xlsx`);
  } catch (e) { toast(erroMsg(e)); }
}
async function exportarPdf() {
  try {
    const jsPDF = await libPdf(), o = obraAtual(), rows = linhasExport(), c = S.modelo.cons, cr = criterioAvanco(c);
    const pdf = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
    pdf.setFontSize(13); pdf.text(`${o.nome}${o.demo ? " — DEMONSTRAÇÃO (dados fictícios)" : ""}`, 12, 13);
    pdf.setFontSize(8.5); pdf.setTextColor(90);
    pdf.text(`Lista de tarefas · emitido em ${fmtDataHora(new Date())} · ${descricaoFiltros()}`, 12, 18.5);
    pdf.text(`Tarefas: ${c.total} · concluídas ${c.concluida} (${fmtPct(c.pctConcluidas)}) · em andamento ${c.em_andamento} · não iniciadas ${c.nao_iniciada} · atrasadas ${c.atrasadas} · ${cr.rotulo}: ${fmtPct(cr.valor)}`, 12, 23);
    pdf.autoTable({
      startY: 27, margin: { left: 10, right: 10 }, styles: { fontSize: 7.2, cellPadding: 1.2 }, headStyles: { fillColor: [33, 33, 79] },
      head: [["Código", "Descrição", "Responsável", "Previsto", "Real", "Produção", "Avanço", "Situação"]],
      body: rows.map(d => { const t = d.tipo === "tarefa"; return [d.codigo, "   ".repeat(d.nivel) + d.descricao, d.responsavelNome || nomeUsuario(d.responsavelUid) || "",
        `${fmtData(t ? d.inicioPrev : d.inicioCalc)} – ${fmtData(t ? d.fimPrev : d.fimCalc)}`, t ? `${fmtData(d.inicioReal)} – ${fmtData(d.fimReal)}` : "",
        t ? (d.modo === "producao" ? `${fmtNum(d.qtdExecutada || 0)} / ${fmtNum(d.qtdPrevista || 0)} ${d.unidade || ""}` : "manual") : `${d.cons.concluida}/${d.cons.total} concl.`,
        fmtPct(avancoExport(d)), SITUACOES_TAREFA[d.situacao] + (d.atrasada ? " · ATRASADA" : "")]; }),
      columnStyles: { 0: { cellWidth: 18 }, 1: { cellWidth: 82 }, 2: { cellWidth: 28 }, 3: { cellWidth: 34 }, 4: { cellWidth: 34 }, 5: { cellWidth: 30 }, 6: { cellWidth: 15, halign: "right" } },
      didParseCell: h => { if (h.section === "body" && rows[h.row.index].tipo !== "tarefa") { h.cell.styles.fontStyle = "bold"; h.cell.styles.fillColor = rows[h.row.index].tipo === "etapa" ? [230, 238, 250] : [244, 247, 252]; } },
      didDrawPage: () => { pdf.setFontSize(7); pdf.setTextColor(140); pdf.text(`Vieira & Silva · página ${pdf.internal.getNumberOfPages()}`, 287, 205, { align: "right" }); }
    });
    if (c.ponderado == null) { pdf.setFontSize(7); pdf.setTextColor(120); pdf.text(cr.criterio, 10, Math.min(200, pdf.lastAutoTable.finalY + 5), { maxWidth: 270 }); }
    pdf.save(`tarefas-${o.id}-${hojeISO()}.pdf`);
  } catch (e) { toast(erroMsg(e)); }
}
async function pdfRdo() {
  const bt = document.querySelector(".go-rdo-head .btn-export");
  if (bt) bt.disabled = true;
  try {
    const [jsPDF, { montarPdfRdo }] = await Promise.all([libPdf(), import("./pdf-rdo.js")]);
    const o = obraAtual(), bruto = S.rdoEd.v, { out, erros } = normalizarRdo(bruto);
    if (erros.length) { toast(erros[0]); return; }
    // foto em tamanho bom; se não der para ler, usa a miniatura
    const fotos = (await Promise.all((bruto.fotos || []).filter(f => f.thumb).map(async f => {
      let src = f.thumb;
      try { const d = await getDoc(R("arquivos", f.id)); if (d.exists() && /^data:image/.test(d.data().dados || "")) src = d.data().dados; } catch (e) { console.warn("foto", e); }
      return { src, legenda: f.legenda || "" };
    })));
    const pdf = await montarPdfRdo({
      jsPDF, fotos, r: { ...bruto, ...out },
      obra: { nome: o.nome, cliente: clienteDaObra(o), endereco: o.endereco || "", responsavel: o.responsavelNome || nomeUsuario(o.responsavelUid) || "", inicioPrev: o.inicioPrev, fimPrev: o.fimPrev, demo: !!o.demo },
      fmt: { data: fmtData, num: fmtNum, pct: fmtPct, condicao: c => CONDICAO[c] || "Não informada" }
    });
    pdf.save(`RDO ${o.nome} ${fmtData(bruto.data).replace(/\//g, "-")}.pdf`.replace(/[\\/:*?"<>|]/g, " "));
  } catch (e) { console.error(e); toast(erroMsg(e)); }
  finally { if (bt) bt.disabled = false; }
}

// ---------------------------------------------------------------------
// Importação por planilha (prévia, validação e relatório de erros)
// ---------------------------------------------------------------------
const COLS_IMPORT = {
  codigo: ["codigo", "cod", "item", "codigo eap", "eap"], tipo: ["tipo", "nivel"], descricao: ["descricao", "servico", "atividade", "tarefa", "nome", "discriminacao"],
  pai: ["codigo pai", "pai", "vinculo", "etapa pai"], responsavel: ["responsavel", "resp"], inicio: ["inicio previsto", "inicio", "data inicio", "data de inicio"],
  fim: ["termino previsto", "termino", "fim", "data termino", "data fim", "data de termino"], modo: ["modo", "acompanhamento", "tipo de acompanhamento"],
  qtd: ["qtd prevista", "quantidade prevista", "quantidade", "qtd", "qtde", "quant"], unidade: ["unidade", "un", "und", "unid"], peso: ["peso", "peso (%)"], obs: ["observacoes", "observacao", "obs"]
};
const normCab = s => semAcento(s).replace(/[.:]/g, "").replace(/\s+/g, " ").trim();
/** Valida as linhas da planilha contra a obra. Puro — testado separadamente. */
export function validarImportacao(linhasBrutas, { existentes = [], usuarios = [] } = {}) {
  const cabIdx = linhasBrutas.slice(0, 15).findIndex(l => { const n = l.map(normCab); return n.some(x => COLS_IMPORT.codigo.includes(x)) && n.some(x => COLS_IMPORT.descricao.includes(x)); });
  if (cabIdx < 0) return { erroGeral: "Não encontrei o cabeçalho. A planilha precisa ter ao menos as colunas “Código” e “Descrição”.", linhas: [] };
  const cab = linhasBrutas[cabIdx].map(normCab), col = {};
  for (const [k, nomes] of Object.entries(COLS_IMPORT)) { const i = cab.findIndex(c => nomes.includes(c)); if (i >= 0) col[k] = i; }
  const get = (l, k) => col[k] == null ? "" : l[col[k]];
  const exist = new Map(existentes.map(i => [i.codigoKey || codigoKey(i.codigo), i]));
  const linhas = [];
  linhasBrutas.slice(cabIdx + 1).forEach((l, j) => {
    if (!l.some(v => String(v ?? "").trim() !== "")) return;
    linhas.push({ n: cabIdx + j + 2, erros: [], avisos: [], cod: normCodigo(get(l, "codigo")), tipoInf: semAcento(get(l, "tipo")), descricao: String(get(l, "descricao") ?? "").trim(),
      paiCod: normCodigo(get(l, "pai")), resp: String(get(l, "responsavel") ?? "").trim(), ini: get(l, "inicio"), fim: get(l, "fim"), modoInf: semAcento(get(l, "modo")),
      qtd: get(l, "qtd"), unidade: String(get(l, "unidade") ?? "").trim(), peso: get(l, "peso"), obs: String(get(l, "obs") ?? "").trim() });
  });
  const vistos = new Map();
  for (const L of linhas) {
    const ec = validaCodigo(L.cod); if (ec) L.erros.push(ec);
    if (!L.descricao) L.erros.push("Descrição vazia.");
    if (L.cod && vistos.has(codigoKey(L.cod))) L.erros.push(`Código repetido na planilha (linha ${vistos.get(codigoKey(L.cod)).n}).`);
    else if (L.cod) vistos.set(codigoKey(L.cod), L);
    if (L.cod && exist.has(codigoKey(L.cod))) L.erros.push("Código já existe nesta obra.");
    if (!L.paiCod && L.cod.includes(".")) L.paiCod = L.cod.slice(0, L.cod.lastIndexOf("."));
    const di = parseDataPlanilha(L.ini), df = parseDataPlanilha(L.fim);
    if (di.erro) L.erros.push("Início: " + di.erro); if (df.erro) L.erros.push("Término: " + df.erro);
    L.inicioPrev = di.iso || null; L.fimPrev = df.iso || null;
    if (L.inicioPrev && L.fimPrev && L.fimPrev < L.inicioPrev) L.erros.push("Término anterior ao início.");
    const q = L.qtd === "" || L.qtd == null ? null : parseNum(L.qtd);
    if (q != null && (isNaN(q) || q < 0)) L.erros.push(`Quantidade inválida (“${L.qtd}”).`);
    L.qtdPrevista = q != null && !isNaN(q) ? q : null;
    const p = L.peso === "" || L.peso == null ? null : parseNum(L.peso);
    if (p != null && (isNaN(p) || p < 0)) L.erros.push(`Peso inválido (“${L.peso}”).`);
    L.pesoN = p != null && !isNaN(p) ? p : null;
    if (L.resp) {
      const r = semAcento(L.resp), u = usuarios.find(x => semAcento(x.email) === r || semAcento(x.nome) === r);
      if (u) L.respUid = u.id; else L.avisos.push(`Responsável “${L.resp}” não encontrado — ficará em branco.`);
    }
  }
  // Tipos e vínculos
  const temFilhos = new Set(linhas.map(L => codigoKey(L.paiCod)).filter(Boolean));
  const porCod = new Map(linhas.filter(L => L.cod).map(L => [codigoKey(L.cod), L]));
  const tipoDe = c => { const L = porCod.get(c); if (L) return L.tipo; const e = exist.get(c); return e ? e.tipo : null; };
  const ordenadas = [...linhas].sort((a, b) => a.cod.split(".").length - b.cod.split(".").length);
  for (const L of ordenadas) {
    const ti = L.tipoInf;
    const paiTipo = L.paiCod ? tipoDe(codigoKey(L.paiCod)) : null;
    if (ti.startsWith("etapa")) L.tipo = "etapa"; else if (ti.startsWith("sub")) L.tipo = "subetapa"; else if (ti.startsWith("tarefa") || ti.startsWith("servico") || ti.startsWith("atividade")) L.tipo = "tarefa";
    else if (ti) { L.erros.push(`Tipo “${L.tipoInf}” desconhecido (use Etapa, Subetapa ou Tarefa).`); L.tipo = "tarefa"; }
    else L.tipo = !L.paiCod ? "etapa" : (temFilhos.has(codigoKey(L.cod)) ? (paiTipo === "etapa" ? "subetapa" : "etapa") : "tarefa");
    if (L.tipo === "etapa" && L.paiCod && !ti) { L.erros.push("Item com filhos dentro de uma subetapa: o limite é Etapa › Subetapa › Tarefa."); }
    if (L.tipo === "etapa" && L.paiCod && ti) L.erros.push("Etapa não pode ter vínculo (código pai).");
    if (L.tipo !== "etapa") {
      if (!L.paiCod) L.erros.push(`${TIPOS[L.tipo]} precisa estar dentro de uma etapa (informe o código pai ou use código 1.1, 1.2…).`);
      else if (!paiTipo) L.erros.push(`Código pai “${L.paiCod}” não existe na planilha nem na obra.`);
      else if (L.tipo === "subetapa" && paiTipo !== "etapa") L.erros.push("Subetapa precisa estar dentro de uma etapa.");
      else if (L.tipo === "tarefa" && paiTipo === "tarefa") L.erros.push(`O pai “${L.paiCod}” é uma tarefa; tarefas não têm itens dentro.`);
    }
    if (L.tipo === "tarefa") {
      const m = L.modoInf;
      L.modo = m.startsWith("prod") || m.startsWith("quant") ? "producao" : m.startsWith("perc") || m.startsWith("manual") ? "manual" : (L.qtdPrevista != null || L.unidade ? "producao" : "manual");
      if (L.modo === "producao" && !L.unidade) L.erros.push("Tarefa por produção sem unidade de medida.");
      if (L.modo === "producao" && L.qtdPrevista == null) L.erros.push("Tarefa por produção sem quantidade prevista.");
      if (L.modo === "producao" && L.qtdPrevista === 0) L.avisos.push("Quantidade prevista igual a zero: o avanço não poderá ser calculado.");
    } else if (L.qtdPrevista != null || L.unidade) L.avisos.push("Quantidade/unidade ignoradas: só tarefas têm produção.");
  }
  // Itens cujo pai tem erro também não entram
  let mudou = true;
  while (mudou) {
    mudou = false;
    for (const L of linhas) {
      if (L.erros.length || !L.paiCod) continue;
      const P = porCod.get(codigoKey(L.paiCod));
      if (P && P !== L && P.erros.length) { L.erros.push(`O item pai “${L.paiCod}” tem erro.`); mudou = true; }
    }
  }
  return { linhas, colunas: Object.keys(col) };
}

async function importar() {
  abrirModal({ titulo: "Importar tarefas de planilha", largura: "980px",
    corpo: `<div class="go-dica" style="margin:0">Aceita .xlsx, .xls ou .csv. Colunas reconhecidas: <b>Código</b> e <b>Descrição</b> (obrigatórias), Tipo, Código pai, Responsável (nome ou e-mail), Início previsto, Término previsto, Modo (Percentual/Produção), Qtd. prevista, Unidade, Peso, Observações.
      Se o tipo ou o pai não forem informados, o sistema deduz pelo código (1 = etapa, 1.1 = subetapa ou tarefa, 1.1.1 = tarefa). Códigos que já existem na obra não são duplicados.</div>
      <div class="go-row"><label class="btn-new go-upload">Escolher planilha<input type="file" id="imp-arq" accept=".xlsx,.xls,.csv"></label><button class="btn-sm" onclick="GO.modeloPlanilha()">⬇️ Baixar modelo</button></div>
      <div id="imp-prev"></div>`,
    rodape: `<button class="btn-cancel" onclick="GO.fecharModal()">Fechar</button>` });
  $("imp-arq").onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    $("imp-prev").innerHTML = `<div class="go-muted">Lendo…</div>`;
    try {
      const X = await libXlsx();
      const wb = X.read(await f.arrayBuffer(), { type: "array", cellDates: false });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const brutas = X.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" });
      mostrarPrevia(validarImportacao(brutas, { existentes: S.itens, usuarios: S.usuarios }), f.name);
    } catch (err) { $("imp-prev").innerHTML = `<div class="go-erro">${esc(erroMsg(err))}</div>`; }
  };
}
function mostrarPrevia(res, nome) {
  const box = $("imp-prev");
  if (res.erroGeral) { box.innerHTML = `<div class="go-erro">${esc(res.erroGeral)}</div>`; return; }
  const ok = res.linhas.filter(L => !L.erros.length), ruins = res.linhas.filter(L => L.erros.length);
  S._import = res;
  box.innerHTML = `<div class="go-resumo"><div>Arquivo: <b>${esc(nome)}</b></div><div><b>${res.linhas.length}</b> linhas</div><div style="color:var(--vs-green)"><b>${ok.length}</b> válidas</div><div style="color:var(--vs-red)"><b>${ruins.length}</b> com erro</div>
      <div>${["etapa", "subetapa", "tarefa"].map(t => `${ok.filter(L => L.tipo === t).length} ${TIPOS[t].toLowerCase()}(s)`).join(" · ")}</div></div>
    <div class="go-prev"><table class="go-tab"><thead><tr><th>Linha</th><th>Código</th><th>Tipo</th><th>Descrição</th><th>Pai</th><th>Prazo</th><th>Produção</th><th>Resultado</th></tr></thead><tbody>
    ${res.linhas.slice(0, 1500).map(L => `<tr class="${L.erros.length ? "go-tr-erro" : ""}"><td>${L.n}</td><td>${esc(L.cod)}</td><td>${TIPOS[L.tipo] || ""}</td><td>${esc(L.descricao)}</td><td>${esc(L.paiCod)}</td>
      <td>${fmtData(L.inicioPrev)} – ${fmtData(L.fimPrev)}</td><td>${L.tipo === "tarefa" ? (L.modo === "producao" ? `${fmtNum(L.qtdPrevista)} ${esc(L.unidade)}` : "%") : ""}</td>
      <td>${L.erros.length ? `✗ ${esc(L.erros.join(" "))}` : "✓"}${L.avisos.length ? `<div class="go-muted">⚠ ${esc(L.avisos.join(" "))}</div>` : ""}</td></tr>`).join("")}</tbody></table></div>
    ${res.linhas.length > 1500 ? `<div class="go-muted">Mostrando as primeiras 1.500 linhas na prévia.</div>` : ""}
    <div class="go-row">${ruins.length ? `<button class="btn-sm" onclick="GO.relatorioErros()">⬇️ Relatório de erros (${ruins.length})</button>` : ""}<span class="go-flex"></span>
      ${ok.length ? `<button class="btn-save" id="imp-ok">Importar ${ok.length} linha(s) válida(s)</button>` : ""}</div><div id="imp-prog"></div>`;
  if (ok.length) $("imp-ok").onclick = () => executarImportacao(ok);
}
async function relatorioErros() {
  const X = await libXlsx(), ruins = S._import.linhas.filter(L => L.erros.length || L.avisos.length);
  const ws = X.utils.aoa_to_sheet([["Linha", "Código", "Descrição", "Erros", "Avisos"], ...ruins.map(L => [L.n, L.cod, L.descricao, L.erros.join(" "), L.avisos.join(" ")])]);
  ws["!cols"] = [{ wch: 7 }, { wch: 12 }, { wch: 40 }, { wch: 60 }, { wch: 40 }];
  const wb = X.utils.book_new(); X.utils.book_append_sheet(wb, ws, "Erros"); X.writeFile(wb, `erros-importacao-${hojeISO()}.xlsx`);
}
async function modeloPlanilha() {
  const X = await libXlsx();
  const ws = X.utils.aoa_to_sheet([
    ["Código", "Tipo", "Descrição", "Código pai", "Responsável", "Início previsto", "Término previsto", "Modo", "Qtd. prevista", "Unidade", "Peso", "Observações"],
    ["1", "Etapa", "EXEMPLO — Fundações", "", "", "", "", "", "", "", "", "Linhas de exemplo: apague antes de importar"],
    ["1.1", "Tarefa", "EXEMPLO — Escavação de sapatas", "1", "", "02/03/2026", "13/03/2026", "Produção", "48,5", "m³", "3500", ""],
    ["1.2", "Tarefa", "EXEMPLO — Concreto das sapatas", "1", "", "16/03/2026", "27/03/2026", "Produção", "22", "m³", "15400", ""],
    ["2", "Etapa", "EXEMPLO — Instalações", "", "", "", "", "", "", "", "", ""],
    ["2.1", "Subetapa", "EXEMPLO — Elétrica", "2", "", "", "", "", "", "", "", ""],
    ["2.1.1", "Tarefa", "EXEMPLO — Quadro de distribuição", "2.1", "", "01/06/2026", "05/06/2026", "Percentual", "", "", "2200", ""]
  ]);
  ws["!cols"] = [8, 9, 36, 10, 16, 14, 14, 11, 12, 8, 8, 36].map(w => ({ wch: w }));
  const wb = X.utils.book_new(); X.utils.book_append_sheet(wb, ws, "Tarefas"); X.writeFile(wb, "modelo-importacao-tarefas.xlsx");
}
function itemImportado(L, paiId, ordem) {
  const d = { tipo: L.tipo, codigo: L.cod, codigoKey: codigoKey(L.cod), descricao: L.descricao, paiId, ordem,
    responsavelUid: L.respUid || null, responsavelNome: L.respUid ? nomeUsuario(L.respUid) : "", inicioPrev: L.inicioPrev, fimPrev: L.fimPrev, observacoes: L.obs, anexos: [],
    qtdExecutada: 0, criadoEm: serverTimestamp(), criadoPor: uid(), atualizadoEm: serverTimestamp(), atualizadoPor: uid(), importado: true };
  if (L.tipo === "tarefa") Object.assign(d, { modo: L.modo, percentual: 0, qtdPrevista: L.modo === "producao" ? L.qtdPrevista : null, unidade: L.modo === "producao" ? L.unidade : "", peso: L.pesoN, inicioReal: null, fimReal: null });
  return d;
}
/** Grava etapas/subetapas/tarefas já validadas numa obra (existente ou recém-criada). Usada pela planilha e pelo pacote do orçamento. */
async function gravarItens(obraId, validas, existentes, aoProgresso = () => {}) {
  const Ro = (...p) => doc(C.db, "obras", obraId, ...p);
  const ids = new Map(existentes.map(i => [i.codigoKey || codigoKey(i.codigo), i.id]));
  const ordenadas = [...validas].sort((a, b) => ["etapa", "subetapa", "tarefa"].indexOf(a.tipo) - ["etapa", "subetapa", "tarefa"].indexOf(b.tipo) || a.n - b.n);
  for (const L of ordenadas) ids.set(codigoKey(L.cod), doc(collection(C.db, "obras", obraId, "itens")).id);
  const ordemBase = new Map();
  const proxOrdem = paiId => { const k = paiId || ""; if (!ordemBase.has(k)) ordemBase.set(k, existentes.filter(i => (i.paiId || "") === k).reduce((m, i) => Math.max(m, i.ordem || 0), 0)); const v = ordemBase.get(k) + 1000; ordemBase.set(k, v); return v; };
  const linhasPorN = [...validas].sort((a, b) => a.n - b.n);
  const ordemDe = new Map(linhasPorN.map(L => [L.n, proxOrdem(L.paiCod ? ids.get(codigoKey(L.paiCod)) : null)]));
  let feitos = 0; const falhas = [];
  for (let i = 0; i < ordenadas.length; i += LOTE_IMPORT) {
    const lote = ordenadas.slice(i, i + LOTE_IMPORT);
    const b = writeBatch(C.db);
    for (const L of lote) {
      const id = ids.get(codigoKey(L.cod)), key = codigoKey(L.cod);
      b.set(Ro("codigos", key), { itemId: id, codigo: L.cod });
      b.set(Ro("itens", id), itemImportado(L, L.paiCod ? ids.get(codigoKey(L.paiCod)) : null, ordemDe.get(L.n)));
    }
    try { await b.commit(); feitos += lote.length; }
    catch (e) { falhas.push(...lote.map(L => `${L.cod}: ${erroMsg(e)}`)); }
    aoProgresso(feitos, i + lote.length, ordenadas.length);
  }
  return { feitos, falhas, total: ordenadas.length };
}
async function executarImportacao(validas) {
  const prog = $("imp-prog"), btn = $("imp-ok"); btn.disabled = true;
  const obraId = S.obraId;
  const { feitos, falhas } = await gravarItens(obraId, validas, S.itens, (f, proc, tot) => {
    prog.innerHTML = `<div class="go-bar"><span style="width:${proc / tot * 100}%"></span></div><div class="go-muted">${f} de ${tot} gravados…</div>`;
  });
  const b = writeBatch(C.db);
  regHist(b, obraId, { alvoTipo: "obra", alvoId: obraId, acao: "importar", resumo: `Importação de planilha: ${feitos} item(ns) incluído(s)${falhas.length ? `, ${falhas.length} falha(s)` : ""}` });
  await b.commit().catch(() => {});
  prog.innerHTML = falhas.length ? `<div class="go-erro">${feitos} gravados; ${falhas.length} falharam (o código pode ter sido criado por outra pessoa durante a importação):<br>${esc(falhas.slice(0, 20).join(" · "))}</div>`
    : `<div class="go-ok-box">✔ ${feitos} item(ns) importado(s).</div>`;
  toast(`${feitos} item(ns) importado(s)`);
}

// ---------------------------------------------------------------------
// Pacote da obra (gerado pelo Claude a partir do orçamento) — cadastro automático
// ---------------------------------------------------------------------
export const CAB_IMPORT = ["Código", "Tipo", "Descrição", "Código pai", "Responsável", "Início previsto", "Término previsto", "Modo", "Qtd. prevista", "Unidade", "Peso", "Observações"];
const UND_CRM = { m2: "m²", m3: "m³", und: "un", un: "un", vb: "vb", mes: "mês", "mês": "mês", h: "h", hh: "h", kg: "kg", t: "t", m: "m", l: "L", pt: "pt", cj: "cj", "pç": "pç", pc: "pç" };
export const undCrm = u => { const k = String(u ?? "").trim().toLowerCase(); return UND_CRM[k] || String(u ?? "").trim(); };
/** A semana 1 começa na data de início da obra; o fim de cada semana é o sábado (jornada de 44 h). */
export const inicioDaSemana = (inicioObra, sem) => somaDias(inicioObra, (sem - 1) * 7);
export const fimDaSemana = (inicioObra, sem) => somaDias(inicioObra, (sem - 1) * 7 + 5);
const MAX_TAREFAS_PACOTE = 2000;
/** Confere o formato do arquivo do pacote. Puro — testado separadamente. */
export function lerPacote(pk) {
  if (!pk || typeof pk !== "object" || pk.formato !== "vs-pacote-obra") return { erro: "Este arquivo não é um pacote de obra (formato esperado: vs-pacote-obra)." };
  if (pk.versao !== 1) return { erro: `Versão ${pk.versao} do pacote não é suportada por esta versão do CRM.` };
  if (!pk.obra || typeof pk.obra.nome !== "string" || !pk.obra.nome.trim()) return { erro: "O pacote não tem o nome da obra." };
  if (!Array.isArray(pk.tarefas) || !pk.tarefas.length) return { erro: "O pacote não tem etapas/tarefas." };
  if (pk.tarefas.length > MAX_TAREFAS_PACOTE) return { erro: `O pacote tem mais de ${MAX_TAREFAS_PACOTE} linhas.` };
  if (pk.tarefas.some(t => !t || t.codigo == null || String(t.codigo).trim() === "" || !String(t.descricao ?? "").trim())) return { erro: "Há linhas do pacote sem código ou sem descrição." };
  return { pk };
}
/** Converte o pacote nas linhas do importador de planilha (mesmas validações). Sem início da obra, as tarefas ficam sem datas. */
export function pacoteParaLinhas(pk, inicioObra = null) {
  const linhas = [CAB_IMPORT];
  for (const t of pk.tarefas) {
    const tipo = ["etapa", "subetapa", "tarefa"].includes(t.tipo) ? t.tipo : "tarefa";
    const si = Number(t.semIni), sf = t.semFim == null ? si : Number(t.semFim);
    const datado = tipo === "tarefa" && inicioObra && si >= 1 && sf >= si;
    const quant = Number(t.quant), prod = tipo === "tarefa" && quant > 0 && String(t.und ?? "").trim() !== "";
    const valor = Number(t.valor);
    const obs = [t.obs, t.hh > 0 ? `Previsto no orçamento: ${NF.format(Number(t.hh))} Hh` : ""].filter(Boolean).join(" · ");
    linhas.push([String(t.codigo).trim(), TIPOS[tipo], String(t.descricao).trim(), t.pai ? String(t.pai).trim() : "", "",
      datado ? inicioDaSemana(inicioObra, si) : "", datado ? fimDaSemana(inicioObra, sf) : "",
      tipo !== "tarefa" ? "" : prod ? "Produção" : "Percentual", prod ? quant : "", prod ? undCrm(t.und) : "", tipo === "tarefa" && valor > 0 ? Math.round(valor * 100) / 100 : "", obs]);
  }
  return linhas;
}

// ---------------------------------------------------------------------
// Obra de demonstração (dados fictícios, identificados)
// ---------------------------------------------------------------------
export function gerarEapDemo(hoje = hojeISO()) {
  const ini = somaDias(hoje, -75);
  const E = [
    ["1", "Serviços preliminares", [["Mobilização e canteiro de obras", null, null, 5, 0, 8000], ["Locação da obra", 420, "m²", 4, 5, 2100]]],
    ["2", "Fundações", [["Escavação de sapatas", 64, "m³", 8, 9, 5800], ["Armação das sapatas", 2350, "kg", 7, 14, 21000], ["Concreto das sapatas", 31, "m³", 6, 19, 18500]]],
    ["3", "Estrutura", null, [
      ["3.1", "Pavimento térreo", [["Formas de pilares e vigas", 310, "m²", 10, 26, 24000], ["Armação de pilares e vigas", 3900, "kg", 10, 28, 35000], ["Concretagem da laje", 46, "m³", 3, 37, 27500]]],
      ["3.2", "Pavimento superior", [["Formas de pilares e vigas", 290, "m²", 10, 41, 22500], ["Armação de pilares e vigas", 3600, "kg", 10, 43, 32000], ["Concretagem da laje", 42, "m³", 3, 53, 25000]]]]],
    ["4", "Alvenaria", [["Alvenaria de vedação — térreo", 560, "m²", 14, 40, 30000], ["Alvenaria de vedação — superior", 520, "m²", 14, 56, 28000]]],
    ["5", "Instalações", null, [
      ["5.1", "Elétrica", [["Eletrodutos embutidos", 1450, "m", 12, 50, 9500], ["Quadros de distribuição", null, null, 4, 85, 6200]]],
      ["5.2", "Hidrossanitária", [["Tubulação de água fria", 380, "m", 10, 52, 8800], ["Rede de esgoto", 210, "m", 10, 58, 9200]]]]],
    ["6", "Revestimentos e acabamentos", [["Chapisco interno", 1900, "m²", 8, 66, 7600], ["Reboco interno", 1900, "m²", 16, 72, 38000], ["Contrapiso", 720, "m²", 8, 82, 21600], ["Porcelanato", 640, "m²", 14, 92, 57600], ["Pintura interna", 2100, "m²", 14, 104, 31500]]],
    ["7", "Cobertura", [["Estrutura metálica da cobertura", 4200, "kg", 8, 60, 46000], ["Telhamento", 380, "m²", 5, 69, 19000]]],
    ["8", "Limpeza e entrega", [["Limpeza final e entrega", null, null, 5, 118, 4500]]]
  ];
  const itens = [];
  const tarefa = (cod, pai, [desc, q, un, dur, off, peso]) => itens.push({ tipo: "tarefa", codigo: cod, descricao: desc, pai, modo: q ? "producao" : "manual", qtdPrevista: q, unidade: un || "",
    inicioPrev: somaDias(ini, off), fimPrev: somaDias(ini, off + dur - 1), peso });
  for (const [c, d, tarefas, subs] of E) {
    itens.push({ tipo: "etapa", codigo: c, descricao: d, pai: null });
    (tarefas || []).forEach((t, i) => tarefa(`${c}.${i + 1}`, c, t));
    (subs || []).forEach(([sc, sd, st]) => { itens.push({ tipo: "subetapa", codigo: sc, descricao: sd, pai: c }); st.forEach((t, i) => tarefa(`${sc}.${i + 1}`, sc, t)); });
  }
  return itens;
}
/** Distribui uma produção fictícia em RDOs semanais. Ritmo menor em algumas tarefas gera atrasos; uma tarefa passa do previsto. */
export function gerarRdosDemo(tarefas, hoje = hojeISO()) {
  const datas = []; for (let d = -70; d <= -2; d += 4) datas.push(somaDias(hoje, d));
  const ritmo = cod => ({ "3.2.2": 0.55, "4.2": 0.5, "5.1.1": 0.7, "6.1": 0.6 }[cod] || (cod === "2.1" ? 1.08 : 1));
  const feito = new Map();
  const rdos = datas.map(data => ({ data, atividades: [] }));
  for (const t of tarefas) {
    for (const r of rdos) {
      if (r.data < t.inicioPrev) continue;
      const dur = (new Date(t.fimPrev) - new Date(t.inicioPrev)) / 864e5 + 1;
      const frac = Math.min(1, ((new Date(r.data) - new Date(t.inicioPrev)) / 864e5 + 1) / dur) * ritmo(t.codigo);
      if (t.modo === "producao") {
        const alvo = arred(Math.round(t.qtdPrevista * Math.min(frac, ritmo(t.codigo) > 1 ? frac : 1) * 10) / 10);
        const q = arred(alvo - (feito.get(t.codigo) || 0));
        if (q > 0) { r.atividades.push({ codigo: t.codigo, qtd: q }); feito.set(t.codigo, alvo); }
      } else {
        const p = Math.round(Math.min(100, frac * 100));
        if (p > (feito.get(t.codigo) || 0)) { r.atividades.push({ codigo: t.codigo, percentual: p }); feito.set(t.codigo, p); }
      }
    }
  }
  return rdos.filter(r => r.atividades.length);
}
async function criarDemo() {
  if (S.obras.some(o => o.id === "demo-residencial-exemplo")) { location.hash = "#acompanhamento/demo-residencial-exemplo"; return; }
  if ((await perguntar("Criar obra de demonstração", "Cria a obra <b>[DEMO] Residencial Exemplo</b> com etapas, tarefas, RDOs aprovados, um RDO pendente e um rascunho — tudo com <b>dados fictícios</b> e identificado como demonstração. Só administradores veem a obra até alguém ser incluído na equipe. Leva cerca de um minuto.", { botao: "Criar" })) === null) return;
  const id = "demo-residencial-exemplo", ctx = { db: C.db, uid: uid(), nome: meuNome() }, hoje = hojeISO();
  const Rf = (...p) => doc(C.db, "obras", id, ...p);
  toast("Criando obra de demonstração…");
  try {
    let b = writeBatch(C.db);
    b.set(Rf(), { nome: "[DEMO] Residencial Exemplo", descricao: "Obra fictícia para demonstração do módulo. Nenhum dado é real.", endereco: "Rua Fictícia, 100 · Bairro Exemplo · Recife/PE",
      responsavelUid: uid(), responsavelNome: meuNome(), inicioPrev: somaDias(hoje, -75), fimPrev: somaDias(hoje, 50), situacao: "em_andamento", demo: true,
      membros: {}, membrosUids: [], blocos: [], criadoEm: serverTimestamp(), criadoPor: uid(), atualizadoEm: serverTimestamp() });
    await b.commit();
    const eap = gerarEapDemo(hoje), ids = new Map(eap.map(e => [e.codigo, doc(collection(C.db, "obras", id, "itens")).id]));
    const ordem = new Map();
    for (let i = 0; i < eap.length; i += LOTE_IMPORT) {
      b = writeBatch(C.db);
      for (const e of eap.slice(i, i + LOTE_IMPORT)) {
        const k = e.pai || ""; ordem.set(k, (ordem.get(k) || 0) + 1000);
        b.set(Rf("codigos", codigoKey(e.codigo)), { itemId: ids.get(e.codigo), codigo: e.codigo });
        const d = { tipo: e.tipo, codigo: e.codigo, codigoKey: codigoKey(e.codigo), descricao: e.descricao, paiId: e.pai ? ids.get(e.pai) : null, ordem: ordem.get(k),
          responsavelUid: null, responsavelNome: "", inicioPrev: e.inicioPrev || null, fimPrev: e.fimPrev || null, observacoes: "", anexos: [], qtdExecutada: 0,
          criadoEm: serverTimestamp(), criadoPor: uid(), atualizadoEm: serverTimestamp(), atualizadoPor: uid(), demo: true };
        if (e.tipo === "tarefa") Object.assign(d, { modo: e.modo, percentual: 0, qtdPrevista: e.qtdPrevista, unidade: e.unidade, peso: e.peso, inicioReal: null, fimReal: null });
        b.set(Rf("itens", ids.get(e.codigo)), d);
      }
      await b.commit();
    }
    const rdos = gerarRdosDemo(eap.filter(e => e.tipo === "tarefa"), hoje);
    const mo = [{ funcao: "Mestre de obras", empresa: "Própria", qtd: 1 }, { funcao: "Pedreiro", empresa: "Própria", qtd: 6 }, { funcao: "Servente", empresa: "Própria", qtd: 8 }, { funcao: "Armador", empresa: "Empreiteira Exemplo", qtd: 3 }];
    const eq = [{ nome: "Betoneira 400 L", situacao: "Operando", qtd: 1 }, { nome: "Vibrador de imersão", situacao: "Operando", qtd: 2 }];
    for (const [i, r] of rdos.entries()) {
      const pendente = i === rdos.length - 1;
      b = writeBatch(C.db);
      b.set(Rf("rdos", r.data), { data: r.data, status: "enviado", versao: 0, clima: { manha: i % 5 === 3 ? "Chuva fraca" : "Bom", tarde: i % 5 === 3 ? "Chuva forte" : "Nublado", noite: "", condicao: i % 5 === 3 ? "parcial" : "praticavel", impacto: i % 5 === 3 ? "Chuva à tarde suspendeu serviços externos (fictício)" : "", horasParadas: i % 5 === 3 ? 3 : 0 },
        maoDeObra: mo, equipamentos: eq, atividades: r.atividades.map(a => { const e = eap.find(x => x.codigo === a.codigo); return { itemId: ids.get(a.codigo), codigo: a.codigo, descricao: e.descricao, unidade: e.unidade || "", qtd: a.qtd ?? null, percentual: a.percentual ?? null, obs: "" }; }),
        ocorrencias: i === 2 ? "Entrega de aço com 1 dia de atraso (fictício)." : "", impedimentos: "", observacoes: "Registro fictício de demonstração.", fotos: [], lancamentos: [],
        autorUid: uid(), autorNome: meuNome(), criadoEm: serverTimestamp(), atualizadoEm: serverTimestamp(), eventos: [evento("criar"), evento("enviar")], demo: true });
      await b.commit();
      if (!pendente) await aprovarRdoTx(id, r.data, ctx);
    }
    b = writeBatch(C.db);
    b.set(Rf("rdos", hoje), { data: hoje, status: "rascunho", versao: 0, clima: { manha: "Bom", tarde: "", noite: "", condicao: "praticavel", impacto: "", horasParadas: 0 }, maoDeObra: mo, equipamentos: eq,
      atividades: [], ocorrencias: "", impedimentos: "", observacoes: "Rascunho fictício de demonstração.", fotos: [], lancamentos: [], autorUid: uid(), autorNome: meuNome(),
      criadoEm: serverTimestamp(), atualizadoEm: serverTimestamp(), eventos: [evento("criar")], demo: true });
    regHist(b, id, { alvoTipo: "obra", alvoId: id, acao: "criar", resumo: "Obra de demonstração criada (dados fictícios)" });
    await b.commit();
    toast("Obra de demonstração criada");
    location.hash = `#acompanhamento/${id}`;
  } catch (e) { console.error(e); toast("Falha ao criar a demonstração: " + erroMsg(e)); }
}
async function apagarDemo() {
  const o = obraAtual(); if (!o || !o.demo) return;
  if ((await perguntar("Apagar obra de demonstração", `Apagar <b>${esc(o.nome)}</b> e todos os dados fictícios dela?`, { botao: "Apagar", perigo: true })) === null) return;
  const id = o.id;
  try {
    for (const sub of ["itens", "codigos", "lancamentos", "rdos", "arquivos", "historico", "serie"]) {
      const snap = await getDocs(collection(C.db, "obras", id, sub));
      for (let i = 0; i < snap.docs.length; i += 300) { const b = writeBatch(C.db); snap.docs.slice(i, i + 300).forEach(d => b.delete(d.ref)); await b.commit(); }
    }
    const b = writeBatch(C.db); b.delete(doc(C.db, "obras", id)); await b.commit();
    toast("Demonstração apagada"); location.hash = "#acompanhamento";
  } catch (e) { toast(erroMsg(e)); }
}

// ---------------------------------------------------------------------
// Funções chamadas pelos botões (onclick)
// ---------------------------------------------------------------------

// ---------------------------------------------------------------------
// Robô do WhatsApp — quem fala com o robô, de quais obras, e quando ele chama
// (o robô em si roda no servidor: pasta robo-whatsapp/)
// ---------------------------------------------------------------------
const PAPEIS_ROBO = { encarregado: "Encarregado (manda o RDO)", gestor: "Gestor (recebe e aprova)", ambos: "Os dois" };
const FORMATOS_ROBO = { audio: "Áudio", texto: "Texto", ambos: "Áudio e texto" };
const DIAS_SEMANA = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
const telRobo = t => {
  let s = String(t || "").replace(/\D/g, "");
  if (s.length === 10 || s.length === 11) s = "55" + s;
  if (s.length === 12 && s.startsWith("55") && /[6-9]/.test(s[4])) s = s.slice(0, 4) + "9" + s.slice(4);
  return s;
};
const telLegivel = t => { const s = telRobo(t); return s.length === 13 ? `(${s.slice(2, 4)}) ${s.slice(4, 9)}-${s.slice(9)}` : s; };

function statusBoasVindas(c) {
  if (c.boasVindasErro) return /template|modelo|132001|does not exist/i.test(c.boasVindasErro)
    ? "⚠️ Não saiu: a Meta ainda não aprovou a mensagem de apresentação. Tente de novo mais tarde."
    : `⚠️ Não saiu: ${esc(c.boasVindasErro)}`;
  if (c.boasVindasResultado === "sem_obra") return "⚠️ Marque a obra do encarregado e salve antes de enviar.";
  if (c.boasVindasEm) return `✅ Boas-vindas enviadas em ${fmtDataHora(c.boasVindasEm)}`;
  if (c.boasVindasPedidoEm) return "⏳ Enviando… (pode levar alguns segundos)";
  if (!c.id || c.novo) return "Salve o contato para poder enviar as boas-vindas.";
  return "Boas-vindas ainda não enviadas.";
}

async function roboWhatsapp() {
  if (C.perfil() !== "admin") return;
  abrirModal({ titulo: "🤖 Robô do WhatsApp", corpo: `<div class="go-carregando">Carregando…</div>`, largura: "920px" });
  let contatos, cfg, desc;
  try {
    const [c, g, d] = await Promise.all([getDocs(collection(C.db, "robo_contatos")), getDoc(doc(C.db, "robo_config", "geral")), getDocs(collection(C.db, "robo_desconhecidos"))]);
    contatos = c.docs.map(x => ({ id: x.id, ...x.data() }));
    cfg = { ativo: true, diasSemana: [1, 2, 3, 4, 5], feriados: [], ...(g.exists() ? g.data() : {}) };
    desc = d.docs.map(x => ({ id: x.id, ...x.data() })).filter(x => !contatos.some(c => c.id === x.id));
  } catch (e) { $("go-modal-box").querySelector(".go-fg").innerHTML = `<div class="go-erro">${esc(erroMsg(e))}</div>`; return; }
  const obras = S.obras.filter(o => !o.legado && !o.demo);
  const linha = (c, i) => `<div class="go-box go-robo-c" data-i="${i}">
    <div class="go-grid3">
      <div class="fgf"><label class="fl">Nome</label><input data-c="nome" value="${esc(c.nome || "")}" placeholder="Ex.: Zé Carlos"></div>
      <div class="fgf"><label class="fl">WhatsApp (com DDD)</label><input data-c="telefone" value="${esc(c.id ? telLegivel(c.id) : c.telefone || "")}" placeholder="(81) 99999-9999" inputmode="tel" ${c.id ? "disabled" : ""}></div>
      <div class="fgf"><label class="fl">Papel</label><select data-c="papel">${Object.entries(PAPEIS_ROBO).map(([k, v]) => `<option value="${k}" ${c.papel === k ? "selected" : ""}>${v}</option>`).join("")}</select></div>
      <div class="fgf"><label class="fl">Robô fala com ele em</label><select data-c="formato">${Object.entries(FORMATOS_ROBO).map(([k, v]) => `<option value="${k}" ${(c.formato || "audio") === k ? "selected" : ""}>${v}</option>`).join("")}</select></div>
      <div class="fgf"><label class="fl">Usuário no CRM (opcional)</label><select data-c="uid"><option value="">—</option>${S.usuarios.filter(u => u.role !== "bloqueado" || u.id === c.uid).map(u => `<option value="${esc(u.id)}" ${c.uid === u.id ? "selected" : ""}>${esc(u.nome || u.email)}</option>`).join("")}</select></div>
      <div class="fgf"><label class="fl">Situação</label><select data-c="ativo"><option value="1">Ativo</option><option value="0" ${c.ativo === false ? "selected" : ""}>Desligado</option></select></div>
    </div>
    <div class="fgf"><label class="fl">Obras <span class="go-muted">(encarregado: obras dele · gestor: deixe vazio para receber todas)</span></label>
      <div class="go-robo-obras">${obras.map(o => `<label><input type="checkbox" data-obra="${esc(o.id)}" ${((c.papel === "gestor" ? c.obrasGestor : c.obras) || []).includes(o.id) ? "checked" : ""}> ${esc(o.nome)}</label>`).join("") || '<span class="go-muted">Nenhuma obra cadastrada.</span>'}</div></div>
    <div class="go-robo-bv">
      ${c.id && !c.novo ? `<button class="btn-sm" type="button" data-bv="${esc(c.id)}">👋 ${c.boasVindasEm ? "Reenviar" : "Enviar"} boas-vindas</button>` : ""}
      <span class="go-dica" data-bv-status="${esc(c.id || "")}">${statusBoasVindas(c)}</span>
      <button class="btn-sm go-robo-x" type="button" data-excluir="${i}">Excluir contato</button>
    </div>
    <div class="go-dica">
      ${c.ultimaEntradaEm ? `Última mensagem: ${fmtDataHora(c.ultimaEntradaEm)}` : ""}
</div>
  </div>`;
  const desenharLista = () => {
    $("robo-lista").innerHTML = contatos.map(linha).join("") || '<div class="go-muted">Ninguém cadastrado ainda.</div>';
  };
  $("go-modal-box").querySelector(".go-fg").innerHTML = `
    <p class="go-dica" style="margin-top:0">Número do robô: <b>(81) 99503-0502</b>. Às <b>15h</b> ele chama os encarregados, às <b>16h</b> cobra quem não respondeu e avisa os gestores, às <b>17h</b> manda o resumo do dia.</p>
    <div class="go-box"><div class="go-box-t">Funcionamento</div>
      <div class="go-grid3">
        <div class="fgf"><label class="fl">Robô</label><select id="robo-ativo"><option value="1">Ligado</option><option value="0" ${cfg.ativo === false ? "selected" : ""}>Desligado (não chama ninguém)</option></select></div>
        <div class="fgf"><label class="fl">Dias em que chama</label><div class="go-robo-obras">${DIAS_SEMANA.map((d, i) => `<label><input type="checkbox" data-dia="${i}" ${cfg.diasSemana.includes(i) ? "checked" : ""}> ${d}</label>`).join("")}</div></div>
        <div class="fgf"><label class="fl">Feriados (um por linha, DD/MM/AAAA)</label><textarea id="robo-feriados" rows="3">${esc((cfg.feriados || []).map(fmtData).join("\n"))}</textarea></div>
      </div></div>
    ${desc.length ? `<div class="migr-banner"><div><b>Escreveram para o robô sem cadastro</b><span>${desc.map(d => `${esc(d.nomePerfil || "Sem nome")} · ${esc(telLegivel(d.id))}`).join("<br>")}</span></div>
      <button class="btn-migr" id="robo-desc">Incluir na lista</button></div>` : ""}
    <div class="go-box-t" style="margin:14px 0 6px">Contatos</div>
    <div id="robo-lista"></div>
    <button class="btn-sm" id="robo-novo">+ Pessoa</button>
    <div class="go-erro" id="robo-err"></div>`;
  $("go-modal-box").querySelector(".mf")?.remove();
  $("go-modal-box").insertAdjacentHTML("beforeend", `<div class="mf"><button class="btn-cancel" onclick="GO.fecharModal()">Fechar</button><button class="btn-save" id="robo-salvar">Salvar</button></div>`);
  const lerLista = () => {
    document.querySelectorAll(".go-robo-c").forEach(el => {
      const c = contatos[+el.dataset.i];
      el.querySelectorAll("[data-c]").forEach(x => { c[x.dataset.c] = x.dataset.c === "ativo" ? x.value === "1" : x.type === "checkbox" ? x.checked : x.value; });
      c.obrasSel = [...el.querySelectorAll("[data-obra]:checked")].map(x => x.dataset.obra);
    });
  };
  desenharLista();
  // Botão de boas-vindas: o Vini se apresenta e pede para salvar o número (feito pelo servidor, função "apresentar").
  $("robo-lista").addEventListener("click", async ev => {
    const b = ev.target.closest("[data-bv]"); if (!b) return;
    const id = b.dataset.bv, c = contatos.find(x => x.id === id);
    if (!c || c.ativo === false) { toast("Contato desligado: ligue e salve antes de enviar."); return; }
    const st = document.querySelector(`[data-bv-status="${CSS.escape(id)}"]`);
    b.disabled = true; st.textContent = "⏳ Enviando…";
    try {
      const pedido = new Date().toISOString();
      await setDoc(doc(C.db, "robo_contatos", id), { boasVindasPedidoEm: pedido, boasVindasErro: null }, { merge: true });
      for (let i = 0; i < 15; i++) {
        await new Promise(r => setTimeout(r, 2000));
        const d = (await getDoc(doc(C.db, "robo_contatos", id))).data() || {};
        if (d.boasVindasAtendido === pedido) { Object.assign(c, d); break; }
      }
      st.textContent = statusBoasVindas(c.boasVindasAtendido ? c : { ...c, boasVindasPedidoEm: pedido });
    } catch (e) { st.textContent = "⚠️ " + erroMsg(e); }
    b.disabled = false;
  });
  $("robo-lista").addEventListener("click", async ev => {
    const b = ev.target.closest("[data-excluir]"); if (!b) return;
    lerLista();   // guarda o que já foi digitado nos outros contatos
    const c = contatos[+b.dataset.excluir]; if (!c) return;
    const tirar = () => { contatos.splice(contatos.indexOf(c), 1); desenharLista(); };
    if (!c.id) { tirar(); return; }   // ainda não foi salvo
    const chama = x => x !== c && x.id && x.ativo !== false && x.papel !== "gestor";
    const sem = c.papel === "gestor" || c.ativo === false ? [] : obras.filter(o => (c.obras || []).includes(o.id) && !contatos.some(x => chama(x) && (x.obras || []).includes(o.id)));
    const usuario = c.uid && S.usuarios.find(u => u.id === c.uid && u.role !== "bloqueado");
    const ok = await perguntar("Excluir contato", `Excluir <b>${esc(c.nome || telLegivel(c.id))}</b> do robô? O robô para de mandar mensagens para esta pessoa. Os RDOs já feitos continuam guardados.${
      sem.length ? `<br><br>▲ ${sem.length === 1 ? "Esta obra fica" : "Estas obras ficam"} sem ninguém para o robô chamar: <b>${esc(sem.map(o => o.nome).join(", "))}</b>.` : ""}${
      usuario ? `<br><br>▲ O acesso ao site (${esc(usuario.nome || usuario.email)}) continua funcionando. Para tirar também, abra Usuários no Comercial.` : ""}`, { botao: "Excluir", perigo: true });
    if (ok === null) return;
    b.disabled = true;
    try { const l = writeBatch(C.db); l.delete(doc(C.db, "robo_contatos", c.id)); await l.commit(); tirar(); toast("Contato excluído"); }
    catch (e) { $("robo-err").textContent = erroMsg(e); b.disabled = false; }
  });
  $("robo-novo").onclick = () => { lerLista(); contatos.push({ papel: "encarregado", formato: "audio", ativo: true, novo: true }); desenharLista(); };
  if ($("robo-desc")) $("robo-desc").onclick = () => { lerLista(); for (const d of desc) contatos.push({ telefone: d.id, nome: d.nomePerfil || "", papel: "encarregado", formato: "audio", ativo: true, novo: true, desconhecido: d.id }); desc = []; $("robo-desc").closest(".migr-banner").remove(); desenharLista(); };
  $("robo-salvar").onclick = async () => {
    lerLista();
    const err = $("robo-err"); err.textContent = "";
    const feriados = [];
    for (const l of $("robo-feriados").value.split(/\n+/).map(x => x.trim()).filter(Boolean)) {
      const m = l.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (!m) { err.textContent = `Feriado inválido: “${l}”. Use DD/MM/AAAA.`; return; }
      feriados.push(`${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`);
    }
    const vistos = new Set();
    for (const c of contatos) {
      const tel = c.id || telRobo(c.telefone);
      if (!(c.nome || "").trim()) { err.textContent = "Preencha o nome de todos os contatos."; return; }
      if (!/^55\d{10,11}$/.test(tel)) { err.textContent = `Telefone inválido para ${c.nome}. Use DDD + número.`; return; }
      if (vistos.has(tel)) { err.textContent = `O número ${telLegivel(tel)} aparece duas vezes.`; return; }
      vistos.add(tel);
      if (c.papel !== "gestor" && !c.obrasSel.length && c.ativo) { err.textContent = `Marque ao menos uma obra para ${c.nome}.`; return; }
      c.id = tel;
    }
    $("robo-salvar").disabled = true;
    try {
      const b = writeBatch(C.db);
      b.set(doc(C.db, "robo_config", "geral"), { ativo: $("robo-ativo").value === "1", diasSemana: [...document.querySelectorAll("[data-dia]:checked")].map(x => +x.dataset.dia), feriados, atualizadoEm: serverTimestamp(), atualizadoPor: uid() }, { merge: true });
      for (const c of contatos) {
        b.set(doc(C.db, "robo_contatos", c.id), { nome: c.nome.trim(), telefone: c.id, papel: c.papel, formato: c.formato || "audio", ativo: c.ativo !== false, uid: c.uid || null,
          obras: c.papel === "gestor" ? [] : c.obrasSel, obrasGestor: c.papel === "encarregado" ? [] : (c.papel === "gestor" ? c.obrasSel : []), atualizadoEm: serverTimestamp(), atualizadoPor: uid(),
          }, { merge: true });
        if (c.desconhecido) b.delete(doc(C.db, "robo_desconhecidos", c.desconhecido));
      }
      await b.commit();
      toast("Contatos salvos. Agora você pode enviar as boas-vindas.");
      roboWhatsapp();   // reabre já com o botão de boas-vindas nos contatos novos
    } catch (e) { err.textContent = erroMsg(e); $("robo-salvar").disabled = false; }
  };
}
window.GO = {
  naoSalvo: () => !!(S.rdoEd && S.rdoEd.dirty) || !!(S.ui.cronEd && S.obraId && S.aba === "tarefas" && mudouEd()),
  podeSair: async () => { if ((await perguntar("Sair sem salvar?", "O que você mudou nesta tela ainda não foi salvo.", { botao: "Sair sem salvar", perigo: true })) === null) return false; S.ui.cronEd = null; return true; },
  fecharModal, roboWhatsapp, novaObra, tirarObra, trazerObra, migrarLegadas, criarDemo, apagarDemo,
  abrirItem, excluirItem, mover, ajustarProducao, fecharSemana: s => fecharSemana(s), anexarItem, removerAnexoItem, carregarHistItem, baixarArquivo,
  alternar: id => { S.ui.abertos.has(id) ? S.ui.abertos.delete(id) : S.ui.abertos.add(id); renderLinhas(); },
  expandir: tudo => { S.ui.abertos = tudo ? new Set(S.itens.filter(i => i.tipo !== "tarefa").map(i => i.id)) : new Set(); renderLinhas(); },
  visaoTarefas: v => { S.ui.visao = v; renderTarefas(); },
  filtroCron: k => { S.ui.cronFiltro = S.ui.cronFiltro === k ? "" : k; renderCronograma(); },
  abrirEtapaCron: id => { const a = S.ui.cronAbertos; if (S.ui.cronFiltro) return; a.has(id) ? a.delete(id) : a.add(id); renderCronograma(); },
  abrirTudoCron: () => { S.ui.cronAbertos = S.ui.cronAbertos.size ? new Set() : new Set(S.itens.filter(i => i.tipo !== "tarefa").map(i => i.id)); renderCronograma(); },
  trazerCronograma, obraPeloOrcamento, atualizarOrcamento: (...a) => atualizarOrcamento(...a), editarCronograma, novaLinhaEd, salvarEd,
  tirarLinhaEd: id => { const e = S.ui.cronEd, fora = new Set([id, ...dentroEd(id).map(l => l.id)]); guardarPasso(); e.linhas = e.linhas.filter(l => !fora.has(l.id)); renderEditorCron(); },
  desfazerEd: () => { const e = S.ui.cronEd; if (e.passos.length) e.linhas = e.passos.pop(); e.aviso = ""; e.base = null; renderEditorCron(); },
  sairEd: async () => { if (mudouEd() && (await perguntar("Descartar", "O que você mudou no cronograma não será salvo.", { botao: "Descartar", perigo: true })) === null) return; S.ui.cronEd = null; desenhar(); },
  verEtapa: id => { Object.assign(S.ui, { visao: "cron", cronFiltro: "", cronAbertos: new Set([id]) }); },
  limparFiltros: () => { Object.assign(S.ui, { busca: "", situacao: "", resp: "", etapa: "", prazo: "", soEtapas: false, ocultarConcluidas: false, limite: 600 }); renderTarefas(); },
  filtrarEtapa: id => { S.ui.etapa = id; },
  maisLinhas: () => { S.ui.limite += 600; renderLinhas(); },
  importar, modeloPlanilha, relatorioErros, exportarXlsx, exportarPdf, conferir,
  novoRdo, abrirEquip, moverEquip, filtroRdo, salvarRdo, aprovarRdo, reabrirRdo, cancelarRdo, excluirRdo, pdfRdo,
  rdoIncluir, rdoRemover, rdoVincular, rdoFotos, rdoRemoverFoto
};

// ---------------------------------------------------------------------
// Estilos (seguem as cores e componentes do CRM)
// ---------------------------------------------------------------------
function injetarCss() {
  if ($("go-css")) return;
  const s = document.createElement("style"); s.id = "go-css";
  s.textContent = `
.go-sec h3,.go-rdo-titulo{font-family:Sora,Archivo,sans-serif;letter-spacing:-.015em}
.go-chip.go-wa{background:#E7F8EE;color:#11684D}
.go-robo-obras{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:13px}.go-robo-obras label{display:flex;align-items:center;gap:5px;cursor:pointer}
.go-robo-c{margin-bottom:10px}
.go-robo-bv .go-robo-x{margin-left:auto;color:#B3261E;border-color:#EBC4C0}
.go-robo-bv{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:6px 0 2px}
#obras-app .go-intro{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap}
.go-acoes{display:flex;gap:8px;flex-wrap:wrap}
.go-demo{font-size:10.5px;font-weight:800;letter-spacing:.04em;padding:3px 8px;border-radius:20px;background:#FCE8F3;color:#9D174D;margin-right:6px;vertical-align:middle}
.go-card-demo{border-top-color:#D4537E}
.go-sit{font-size:11px;font-weight:700;padding:3px 10px;border-radius:20px;background:#EEF2F7;color:#535A77}
.go-sit.s-em_andamento{background:#FFF4DB;color:#8A5A00}.go-sit.s-concluida{background:#E1F5EE;color:#11684D}.go-sit.s-paralisada{background:#FDE8E8;color:#9B1C1C}
.go-papel{font-size:11.5px;color:#5D6480}
.go-carregando{padding:40px;text-align:center;color:#666D88}
.go-muted{color:#666D88;font-size:12px}
.go-dica{font-size:11.5px;color:#666D88;line-height:1.45;margin-top:6px}
.go-subsec{font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:var(--vs-blue);margin-top:8px;padding-top:10px;border-top:1px solid #E8EEF7}
.cad-2{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:22px;align-items:start}.cad-2 h4{margin:18px 0 8px;font:700 15px Sora,Archivo,sans-serif;letter-spacing:-.015em}.cad-2 .cad-pk h4{margin:0}
.cad-pk{background:#EDF2FA;border-radius:16px;padding:20px;position:sticky;top:0}.cad-pk .go-upload{margin-top:12px}#pk-escolher:not([hidden])+#pk-res:not(:empty){margin-top:18px}
.pk-t b{display:block;font-size:14px}.pk-t span{font-size:13px;color:#535A77}.pk-v{font:800 30px/1.15 Sora,Archivo,sans-serif;letter-spacing:-.03em;margin:10px 0 14px}
.pk-n{display:flex;gap:8px;margin-bottom:18px}.pk-n div{flex:1;background:#fff;border-radius:12px;padding:10px 12px}.pk-n b{display:block;font:800 20px/1.2 Sora,Archivo,sans-serif}.pk-n span{font-size:12px;color:#535A77}
.cr-l{display:grid;grid-template-columns:minmax(0,40%) minmax(0,1fr);gap:10px;align-items:center;font-size:12px;color:#434A68;margin-bottom:7px}.cr-l>span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.cr-l p{position:relative;height:14px;border-radius:99px;background:#fff;margin:0}.cr-l i{position:absolute;top:0;bottom:0;border-radius:99px;background:var(--vs-blue)}
.cr-x p{background:none;display:flex;justify-content:space-between;color:#21214F}
.go-mais{margin-top:14px;border-top:1px solid #E8EEF7;padding-top:4px}.go-mais summary{cursor:pointer;font-size:13.5px;font-weight:700;color:var(--vs-blue-light);padding:9px 0}.go-mais summary span{font-weight:400;color:#666D88;margin-left:4px}
.ob-qs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-bottom:26px}.ob-q{text-align:left;border:none;cursor:pointer;font-family:inherit;color:#21214F;background:#fff;border-radius:16px;padding:18px 22px;box-shadow:0 1px 2px rgba(33,33,79,.05),0 8px 24px -12px rgba(33,33,79,.16)}
.ob-q b{display:block;font:800 36px/1.1 Sora,Archivo,sans-serif;letter-spacing:-.03em}.ob-q span{font-size:14px;color:#535A77}.ob-q:first-child{background:#21214F}.ob-q:first-child :is(b,span){color:#fff}.ob-q:nth-child(2){background:#D4EEFF}.ob-q:nth-child(2) span{color:#434A68}.ob-q:focus-visible{outline:3px solid var(--vs-blue);outline-offset:2px}
.ob-sec{margin-bottom:28px;scroll-margin-top:90px}.ob-sec h3{font:700 18px Sora,Archivo,sans-serif;letter-spacing:-.02em;color:#21214F;margin:0 0 12px}.ob-sec h3 span{display:inline-block;margin-left:6px;font:700 12px/1 Archivo,sans-serif;letter-spacing:0;background:#E6EDF8;border-radius:99px;padding:5px 10px;vertical-align:middle}.ob-nada{font-size:13.5px;color:#535A77;margin:8px 0 0}.ob-nada a{color:var(--vs-blue-light);font-weight:600}
.ob-cl{background:#fff;border-radius:16px;padding:18px 20px;box-shadow:0 1px 2px rgba(33,33,79,.05),0 8px 24px -12px rgba(33,33,79,.16)}.ob-cl-n{display:flex;align-items:center;gap:12px;font-size:15px;margin-bottom:8px}.ob-cl-n i{flex:none;width:38px;height:38px;border-radius:12px;background:#D4EEFF;display:grid;place-items:center;font:700 16px Sora,Archivo,sans-serif}
.ob-cl-n .btn-sm{margin-left:auto;flex:none}.rc-g+.ob-sec,.obra-vazio+.ob-sec{margin-top:28px}
.ob-so{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:8px 16px}.ob-so>div{display:flex;justify-content:space-between;align-items:center;gap:12px;background:#fff;border-radius:12px;padding:10px 14px}.ob-so p{margin:0;min-width:0;font-size:14px;color:#21214F;overflow-wrap:anywhere}.ob-so small{display:block;margin-top:2px;font-size:12.5px;color:#535A77}.ob-so .btn-sm{flex:none}
.ob-cl a{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 0;border-top:1px solid #EDF1F7;font-size:13px;color:#21214F;text-decoration:none}.ob-cl a:hover span:first-child{text-decoration:underline}.ob-cl a .go-sit{flex:none}
.cg-q{grid-template-columns:1.25fr 1fr 1fr 1.25fr;margin-bottom:16px}.cg-q .ob-q{background:#fff}.cg-q>.ob-q:first-child{background:#21214F}.cg-q>.ob-q:first-child :is(b,span){color:#fff}.cg-q div.ob-q{cursor:default}.cg-q .ob-q.r b{color:#C0392B}.cg-q .ob-q.on{box-shadow:0 0 0 2px var(--vs-blue)}
.cg-t{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:14px}.cg-t h3{margin:0}.cg-t .fn-link{padding:0}.cg-v{display:inline-flex;background:#E6EDF8;border-radius:12px;padding:3px}.cg-v button{border:none;background:none;font:600 13px Archivo,sans-serif;color:#434A68;padding:7px 14px;border-radius:9px;cursor:pointer}.cg-v button.on{background:#fff;color:#21214F;box-shadow:0 1px 3px rgba(33,33,79,.15)}
.cg-g{position:relative;padding-top:4px}.cg-r,.cg-f,.cg-l{display:grid;grid-template-columns:minmax(0,34%) minmax(0,1fr) 46px;gap:14px;align-items:center;width:100%}.cg-r{height:30px}.cg-r small{position:absolute;top:-6px;font-size:11.5px;color:#5D6480;white-space:nowrap}.cg-b{position:relative;display:block;height:14px}
.cg-f{position:absolute;inset:26px 0 0;height:auto;pointer-events:none;align-items:stretch}.cg-f .cg-b{height:100%}.cg-f i{position:absolute;top:0;bottom:0;border-left:1px solid #EDF1F7}.cg-f b{position:absolute;top:0;bottom:0;border-left:2px solid #21214F;z-index:2}.cg-f b small{position:absolute;top:-24px;left:-1px;transform:translateX(-50%);background:#21214F;color:#fff;font-size:11px;font-weight:600;border-radius:99px;padding:2px 8px}
.cg-l{position:relative;border:none;background:none;font-family:inherit;text-align:left;color:#21214F;cursor:pointer;min-height:44px;padding:5px 0;border-radius:10px}.cg-l:hover{background:rgba(44,116,221,.06)}.cg-l.g{border-radius:0;min-height:48px;border-top:1px solid #EDF1F7}.cg-n{display:flex;gap:8px;align-items:flex-start;padding-left:calc(var(--n)*20px);min-width:0}.cg-n>span{min-width:0;flex:1}.cg-d{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:13.5px;line-height:1.3}.cg-l.g .cg-d{font-weight:700;font-size:14px}.cg-c{color:var(--vs-blue);width:14px;font-size:13px;line-height:1.4}.cg-n small{display:block;font-size:12px;color:#5D6480;margin-top:1px}.cg-n small.r{color:#B03024;font-weight:600}
.cg-l .cg-b i{position:absolute;top:0;bottom:0;border-radius:99px;background:#BFD9F8;overflow:hidden}.cg-l .cg-b i u{display:block;height:100%;background:var(--vs-blue)}.cg-l .cg-b i.g{top:3px;bottom:3px;background:#C9CEDF}.cg-l .cg-b i.g u{background:#21214F}.cg-l .cg-b s{position:absolute;top:5px;height:4px;background:#D9503F;border-radius:0 99px 99px 0}.cg-b em{font-style:normal;font-size:12px;color:#5D6480}.cg-p{text-align:right;font-size:13px;font-weight:600}
.ce .cg-t{margin-bottom:8px}#it-junto{width:auto;flex:none}#it-junto-l:not([hidden]){margin-bottom:12px}#tc-res .pk-t{margin:12px 0}.ce-g{margin-bottom:14px}.ce-l{display:grid;grid-template-columns:minmax(0,1fr) 138px 66px 138px minmax(0,26%) 92px;gap:8px;align-items:center;padding:4px 0}.ce-l.g{border-top:1px solid #EDF1F7;padding:8px 0}.ce-h{font-size:12.5px;color:#5D6480;border:none}
.go-sec .ce-l input{min-width:0;padding:8px 9px;font-size:13.5px}.go-sec .ce-l .ce-n{margin-left:calc(var(--n)*20px);width:calc(100% - var(--n)*20px)}.go-sec .ce-l.g .ce-n{font-weight:700}.go-sec .ce-l.m input[type=date],.go-sec .ce-l.m input[type=number]{background:#EAF3FE;border-color:#9CC3F5}.ce-d,.ce-f{font-size:13px;color:#434A68;padding-left:10px}
.ce-l .cg-b i{position:absolute;top:0;bottom:0;border-radius:99px;background:#8DBAF3;overflow:hidden}.ce-l .cg-b i.g{top:4px;bottom:4px;background:#21214F}.ce-l .cg-b i u{display:block;height:100%;background:var(--vs-blue)}.ce-x{display:flex;justify-content:flex-end;align-items:center;gap:4px;white-space:nowrap}.ce-r{border:none;background:none;font-size:20px;line-height:1;color:#5D6480;cursor:pointer;padding:6px 8px;border-radius:8px}.ce-r:hover{background:#FDE8E8;color:#9B1C1C}
.ce-b{position:sticky;bottom:0;display:flex;align-items:center;gap:10px;background:#fff;border-top:1px solid #DDE5F1;margin:14px -24px -22px;padding:14px 24px;border-radius:0 0 16px 16px;z-index:3}.ce-b>div{flex:1;min-width:0;font-size:14px;color:#21214F}.ce-b span{display:block;font-size:13px;color:#434A68}
.cg-lg{display:flex;gap:18px;flex-wrap:wrap;margin-top:14px;font-size:12.5px;color:#5D6480}.cg-lg i{display:inline-block;width:18px;height:8px;border-radius:99px;background:#BFD9F8;margin-right:6px}.cg-lg i.f{background:var(--vs-blue)}.cg-lg i.a{background:#D9503F;height:4px;vertical-align:middle}.cg-vz{display:flex;gap:10px;justify-content:center;margin-top:16px;flex-wrap:wrap}
@media(max-width:760px){.ce-h,.ce-l .cg-b{display:none}.ce-l{grid-template-columns:1fr 58px 1fr;gap:6px;padding:9px 0}.ce-n{grid-column:1/3}.ce-l .ce-x{grid-row:1;grid-column:3}.go-sec .ce-l .ce-n{margin-left:0;width:100%}.go-sec .ce-l input[type=date]{padding:8px 4px;font-size:12.5px}.ce-b{flex-wrap:wrap;margin:14px -16px -16px;padding:12px 16px}.ce-b>div{flex:1 1 100%}.cg-q{grid-template-columns:1fr 1fr}.cg-r,.cg-f,.cg-l{grid-template-columns:minmax(0,1fr) 42px;gap:4px 10px}.cg-r>span:first-child,.cg-f>span:first-child{display:none}.cg-n{grid-column:1/3}.cg-l .cg-b{margin-left:calc(var(--n)*0px)}.cg-r small:nth-child(even){display:none}.cg-t .go-flex{display:none}.cg-f b{z-index:0;border-left-color:#C5CDE0}}
@media(max-width:700px){.ob-qs{gap:8px}.ob-q{padding:14px 12px}.ob-q b{font-size:28px}.ob-q span{font-size:12px}}
.go-tirar{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}.go-tirar h3{margin-bottom:2px}.go-tirar .go-dica{margin:0}
.go-guard{margin-top:22px;max-width:760px}.go-guard .go-membro{background:#fff;padding:12px 14px;border-radius:12px;margin-top:6px}
.cad-mv{display:flex;align-items:center;gap:12px;background:#D4EEFF;border-radius:12px;padding:12px 14px;margin-top:14px;font-size:13px;color:#21214F;cursor:pointer}.cad-mv span{flex:1}.cad-mv b{display:block}.go-sec .cad-mv input{width:18px;height:18px;flex:none}
.go-aguard{max-width:760px;margin:0 auto}
.go-aguard-meta{margin-top:18px;grid-template-columns:150px 1fr;text-align:left}
.go-erro{color:#B42318;font-size:12.5px;line-height:1.5;min-height:1px}
.go-flex{flex:1}
.go-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:10px 0}
.go-row-end{display:flex;justify-content:flex-end;margin-top:10px}
.go-grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px 12px}.go-grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px 12px}.go-span2{grid-column:span 2}
.go-fg{gap:12px}
.go-box{border:1px solid #E3E8F0;border-radius:10px;padding:10px 12px;background:#F6F9FE}
.go-box-t{font-size:12px;font-weight:800;color:var(--vs-blue);text-transform:uppercase;letter-spacing:.04em;margin-bottom:8px;cursor:default}
details.go-box summary{cursor:pointer}
.go-sec{background:#fff;border-radius:16px;padding:20px 22px;box-shadow:0 1px 2px rgba(33,33,79,.05),0 8px 24px -12px rgba(33,33,79,.16);margin-bottom:12px;min-width:0}
.go-sec h3{font-size:16px;font-weight:700;color:var(--vs-dark);margin-bottom:10px}
.go-sec .fg input,.go-sec input,.go-sec select,.go-sec textarea,.go-toolbar input,.go-toolbar select{font-family:inherit;font-size:13px;border-radius:8px;border:1px solid #D5E0F0;padding:7px 9px;background:#fff;color:#21214F;outline:none;width:100%}
.go-sec textarea{min-height:64px;resize:vertical}
.go-sec input:disabled,.go-sec select:disabled,.go-sec textarea:disabled,.go-fg input:disabled,.go-fg select:disabled,.go-fg textarea:disabled{background:#F4F6F9;color:#535A77}
.go-cols{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.go-perigo{border:1px solid #FECACA}
.go-membros{display:flex;flex-direction:column;gap:6px;max-height:380px;overflow:auto}
.go-membro{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:7px 9px;border:1px solid #EEF1F5;border-radius:8px}
.go-membro b{display:block;font-size:13px}.go-membro span{font-size:11.5px;color:#666D88}.go-membro select{width:150px!important;flex-shrink:0}
.go-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:#fff;border-radius:12px;padding:10px 12px;box-shadow:0 1px 4px rgba(0,0,0,.08);margin-bottom:8px}
.go-toolbar select{width:auto;max-width:220px}.go-busca{flex:1 1 240px;width:auto!important}
.go-toolbar2{padding:8px 12px}
.go-chk{display:flex;align-items:center;gap:5px;font-size:12.5px;color:#434A68;white-space:nowrap}.go-chk input{width:auto!important}
.go-tabela{background:#fff;border-radius:12px;box-shadow:0 1px 4px rgba(0,0,0,.08);overflow:hidden}
.go-tr{display:grid;grid-template-columns:minmax(110px,.9fr) minmax(220px,2.6fr) 1fr 150px 150px 130px 150px 150px 92px;gap:8px;align-items:center;padding:7px 12px;border-bottom:1px solid #F0F2F6;font-size:12.5px;cursor:pointer}
.go-tr:hover{background:#F7FAFF}
.go-th{background:#F4F7FB;font-size:11px;font-weight:700;color:#5D6480;text-transform:uppercase;letter-spacing:.03em;cursor:default;position:sticky;top:0}
.go-tr.t-etapa{background:#EDF6FF;font-weight:700}.go-tr.t-subetapa{background:#F8FAFE;font-weight:600}
.go-cod{display:flex;align-items:center;gap:4px;font-variant-numeric:tabular-nums;white-space:nowrap}
.go-caret{border:0;background:none;cursor:pointer;width:18px;color:var(--vs-blue);font-size:12px;padding:0}.go-caret-v{display:inline-block;width:18px}
.go-tipo{font-size:9.5px;font-weight:700;color:#666D88;text-transform:uppercase;margin-right:6px;letter-spacing:.03em}
.go-desc{min-width:0;overflow:hidden;text-overflow:ellipsis}
.go-dt{font-size:11.5px;color:#535A77;white-space:nowrap;font-variant-numeric:tabular-nums}
.go-av{display:flex;align-items:center;gap:6px}
.go-bar{flex:1;height:7px;background:#E8EDF4;border-radius:4px;overflow:hidden;min-width:40px}
.go-bar span{display:block;height:100%;background:var(--vs-blue-cyan);border-radius:4px}
.go-bar.acima span{background:#B45309}
.go-pct{font-size:11.5px;font-weight:700;min-width:44px;text-align:right;font-variant-numeric:tabular-nums}
.go-prod{font-size:11.5px;font-variant-numeric:tabular-nums}
.go-acima{color:#B45309;font-weight:700}
.go-alerta{color:#B45309;font-weight:700;font-size:11.5px}
.go-alerta-box{background:#FFF7E6;border:1px solid #FCD9A0;color:#7A4B00;border-radius:8px;padding:8px 10px;font-size:12.5px;margin:8px 0;line-height:1.45}
.cad-lig{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.1fr);gap:10px 18px;align-items:center;background:#F4F7FC;border:1px solid #DCE5F2;border-radius:10px;padding:11px 14px;margin-bottom:14px;font-size:13px;color:#434A68;line-height:1.45}.cad-lig.on{background:#E9F4FF;border-color:#BAD7F5}.cad-lig b{color:#21214F}.cad-lig>div{display:flex;gap:8px}.cad-lig select{flex:1;min-width:0}.cad-lig button{white-space:nowrap}.cad-lig button:disabled{opacity:.5}
@media(max-width:760px){.cad-lig{grid-template-columns:1fr}.cad-lig>div{flex-wrap:wrap}.cad-lig select{flex-basis:100%}}
.go-ok-box{background:#E9F7F1;border:1px solid #A7DFC8;color:#11684D;border-radius:8px;padding:8px 10px;font-size:12.5px;margin:8px 0;line-height:1.45}
.go-chip{display:inline-block;font-size:10.5px;font-weight:700;padding:2px 8px;border-radius:20px;margin:1px 3px 1px 0;white-space:nowrap}
.c-nao_iniciada{background:#EEF2F7;color:#535A77}.c-em_andamento{background:#E3F2FF;color:#215BC1}.c-concluida{background:#E1F5EE;color:#11684D}
.c-atraso{background:#FDE8E8;color:#9B1C1C}.c-rdo{background:#E3F2FF;color:#215BC1}.c-estorno{background:#FDE8E8;color:#9B1C1C}.c-ajuste{background:#FFF4DB;color:#8A5A00}
.r-rascunho{background:#EEF2F7;color:#535A77}.r-enviado{background:#FFF4DB;color:#8A5A00}.r-aprovado{background:#E1F5EE;color:#11684D}.r-cancelado{background:#FDE8E8;color:#9B1C1C}
.go-acoes-l{display:flex;justify-content:flex-end;gap:0}
.go-vazio-l{padding:28px;text-align:center;color:#666D88;font-size:13px}
.go-rodape-lista{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;font-size:11.5px;color:#666D88;padding:8px 4px}
.go-radios{display:flex;gap:16px;flex-wrap:wrap;font-size:13px;margin-bottom:8px}.go-radios input{width:auto!important;margin-right:4px}
.go-av-atual{display:flex;align-items:center;gap:8px;font-size:12.5px;padding-top:6px;flex-wrap:wrap}.go-av-atual .go-bar{max-width:120px}
.go-resumo{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12.5px}
.go-upload{position:relative;overflow:hidden;display:inline-flex;margin-top:6px;cursor:pointer}.go-upload input{position:absolute;inset:0;opacity:0;cursor:pointer}
.go-anexos{display:flex;flex-direction:column;gap:6px}
.go-anexo{display:flex;align-items:center;gap:8px;border:1px solid #EEF1F5;border-radius:8px;padding:5px 8px;background:#fff}
.go-anexo img{width:40px;height:32px;object-fit:cover;border-radius:4px}.go-anexo-ic{font-size:18px;width:40px;text-align:center}
.go-anexo-n{flex:1;min-width:0;font-size:12.5px}.go-anexo-n a{color:var(--vs-blue-cyan);text-decoration:none;word-break:break-all}.go-anexo-n span{display:block;font-size:11px;color:#666D88}
.go-hist{display:flex;flex-direction:column;gap:6px;max-height:320px;overflow:auto}
.go-hist-i{border-left:3px solid var(--vs-blue-pale);padding:3px 8px;font-size:12px}
.go-hist-h{color:#3A4060}.go-hist ul{margin:3px 0 0 16px;color:#535A77}.go-hist s{color:#737A94}
.go-sub{font-size:11px;font-weight:800;color:#5D6480;text-transform:uppercase;margin:8px 0 4px}
.go-lanc{display:flex;flex-direction:column;gap:4px;font-size:12px}.go-lanc>div{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.po-top{display:grid;grid-template-columns:2fr 1fr 1fr 1.15fr;gap:16px;margin-bottom:12px}.po-hero{background:#21214F;color:#fff;border-radius:16px;padding:20px 24px;box-shadow:0 8px 24px -12px rgba(33,33,79,.4)}.po-hero>div:first-child{display:flex;align-items:baseline;gap:10px}.po-hero b{font:800 44px/1 Sora,Archivo,sans-serif;letter-spacing:-.03em}.po-hero span{font-size:15px;color:#D4EEFF}.po-hero p{margin:10px 0 0;font-size:13.5px;color:#D4EEFF}.po-hero strong{color:#fff}
.po-hb{position:relative;height:10px;border-radius:9px;background:rgba(255,255,255,.16);margin-top:14px}.po-hb i{display:block;height:100%;border-radius:9px;background:#5B9BF3}.po-hb u{position:absolute;top:-4px;bottom:-4px;width:3px;margin-left:-1px;border-radius:2px;background:#fff}
.po-top .ob-q{background:#fff;text-decoration:none;display:flex;flex-direction:column;justify-content:center}.po-top .ob-q span{color:#535A77}.po-top .ob-q.r b{color:#C0392B}.po-top .ob-q b small{color:#535A77}
.po-as{display:grid;gap:8px;margin-bottom:12px}.po-as:not(:has(.po-a)){display:none}.po-as>span:empty{display:none}.po-a{display:flex;align-items:center;gap:12px;width:100%;text-align:left;border:0;font:inherit;font-size:14px;color:#21214F;background:#D4EEFF;border-radius:12px;padding:12px 16px;text-decoration:none;cursor:pointer}.po-a b{flex:1;font-weight:600}.po-a span{color:#1C5DBB;font-weight:700;white-space:nowrap}.po-a:hover{background:#C3E6FF}
.po-c{align-items:start;margin-bottom:0}.po-c>div{min-width:0}.obra-vazio .cg-vz a{text-decoration:none}.obra-vazio+.go-sec{margin-top:12px}.po-h{display:flex;justify-content:space-between;align-items:baseline;gap:10px}.po-h a{font-size:13px;font-weight:600;color:#1C5DBB;text-decoration:none;white-space:nowrap}
.po-t,.po-e.go-etapa{display:grid;grid-template-columns:minmax(0,1fr) 110px 44px;gap:12px;align-items:center;width:100%;border:0;border-bottom:1px solid #F0F2F6;background:none;font:inherit;text-align:left;padding:10px 4px;cursor:pointer;color:#21214F}.po-e.go-etapa{grid-template-columns:minmax(0,1fr) 40% 44px}.po-t:hover{background:#F7FAFF}.po-t b,.po-e b{display:block;font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.po-t small,.po-e small{font-size:12px;color:#5D6480}.po-t small.r,.po-e small.r{color:#C0392B}.po-e small.ok{color:#14654A}.po-t em,.po-e em{font-style:normal;font-weight:700;font-size:13px;text-align:right;font-variant-numeric:tabular-nums}
.po-b{position:relative;height:10px;border-radius:9px;background:#E3EAF5}.po-b i{display:block;height:100%;border-radius:9px;background:var(--vs-blue)}.po-b u{position:absolute;top:-3px;bottom:-3px;width:3px;margin-left:-1px;border-radius:2px;background:#21214F}
.po-d{display:flex;gap:14px;padding:10px 4px;border-bottom:1px solid #F0F2F6;text-decoration:none;color:#21214F;font-size:13.5px}.po-d>b{white-space:nowrap}.po-d>span{min-width:0;flex:1;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.po-d small{display:block;font-size:12px;color:#5D6480}.po-d:hover{background:#F7FAFF}
.po-f{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:14px}.po-f img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:10px;display:block}
.po-m summary{cursor:pointer;font-size:14px;font-weight:600;color:#434A68}.po-m p{font-size:13px;color:#535A77;margin:12px 0}.po-m .btn-sm{margin-top:12px}
.pc-g{position:relative}.pc-g svg{display:block;width:100%;touch-action:pan-y}.pc-g text{font-size:11px;fill:#5D6480}.pc-l{display:flex;gap:18px;flex-wrap:wrap;font-size:12px;color:#535A77;margin-top:8px}.pc-l span{display:flex;align-items:center;gap:7px}.pc-l i{width:20px;height:3px;border-radius:2px;background:#2C74DD}.pc-l i.p{background:repeating-linear-gradient(90deg,#7C869E 0 5px,transparent 5px 9px)}.pc-l i.u{width:3px;height:14px;background:#21214F}
@media(max-width:900px){.po-top{grid-template-columns:repeat(3,1fr);gap:8px}.po-hero{grid-column:1/-1}.po-top .ob-q b{font-size:24px}}
@media(max-width:600px){.po-t{grid-template-columns:minmax(0,1fr) 64px 40px}.po-e.go-etapa{grid-template-columns:minmax(0,1fr) 34% 40px}.po-t b,.po-e b{white-space:normal}.po-d>span{white-space:normal}}
.go-etapa{padding:7px 4px;border-bottom:1px solid #F0F2F6;cursor:pointer}.go-etapa:hover{background:#F7FAFF}
.go-tab{width:100%;border-collapse:collapse;font-size:12px}.go-tab th{text-align:left;background:#F4F7FB;color:#5D6480;font-weight:700;padding:5px 7px}.go-prev .go-tab th{position:sticky;top:0;z-index:1}.go-tab td{padding:5px 7px;border-bottom:1px solid #F0F2F6;vertical-align:top}
.go-tr-erro td{background:#FFF5F5}
.go-prev{max-height:46vh;overflow:auto;border:1px solid #EEF1F5;border-radius:8px;margin-top:8px}
.go-tip{position:absolute;top:30px;background:#fff;border:1px solid #DCE3EC;border-radius:8px;padding:6px 9px;font-size:11.5px;box-shadow:0 4px 14px rgba(0,0,0,.1);pointer-events:none;line-height:1.5}
.go-novo-rdo{display:flex;align-items:flex-end;gap:8px}.go-novo-rdo input{width:auto}.go-novo-rdo .fl{align-self:center}
.go-rdo-head{display:flex;align-items:center;gap:14px;flex-wrap:wrap;background:#fff;border-radius:12px;padding:10px 16px;box-shadow:0 1px 4px rgba(0,0,0,.08);margin-bottom:10px}
.go-rdo-titulo{font-size:18px;font-weight:800}.go-rdo-titulo small{display:block;font:600 12.5px Archivo,sans-serif;letter-spacing:0;color:#535A77}
.ob-q b small{font-size:.5em;font-weight:700;letter-spacing:0}div.ob-q{cursor:default}
.rc{display:flex;flex-direction:column;background:#fff;border-radius:16px;padding:18px 20px;box-shadow:0 1px 2px rgba(33,33,79,.05),0 8px 24px -12px rgba(33,33,79,.16);color:#21214F;text-decoration:none;transition:transform .15s,box-shadow .15s}.rc:hover{transform:translateY(-2px);box-shadow:0 14px 30px -12px rgba(33,33,79,.28)}.rc .ob-cl-n{font-size:16px}.rc .ob-cl-n small{display:block;font-size:12.5px;font-weight:400;color:#535A77;margin-top:2px}.rc .obra-go{margin-top:auto;padding-top:12px}
.rc-o{border-top:1px solid #EDF1F7;padding:11px 0}.rc-o>div:first-child{display:flex;justify-content:space-between;align-items:center;gap:10px;font-size:13.5px;font-weight:600}.rc-o .go-chip,.rc-o .go-sit{flex:none}
.rc-s{display:flex;gap:5px;margin-top:9px}.rc-s i{flex:1;height:24px;border-radius:7px;background:#EEF2F8;color:#666D88;font:600 11px/24px Archivo,sans-serif;text-align:center}.rc-s .d-aprovado{background:#1D9E75;color:#fff}.rc-s .d-enviado{background:#FFD98A;color:#5C3D00}.rc-s .d-rascunho{background:#C9D6EA;color:#21214F}
.rc-p a{display:flex;gap:14px;align-items:center;padding:9px 0;border-top:1px solid #EDF1F7;color:#21214F;text-decoration:none;font-size:13.5px}.rc-p a:first-child{border:0}.rc-p a span:nth-child(2){flex:1}.rc-p a:hover span:nth-child(2){text-decoration:underline}
.rc-h{margin-bottom:14px}.rc-h h2{font:800 26px/1.2 Sora,Archivo,sans-serif;letter-spacing:-.025em;color:#21214F;margin:8px 0 4px}.rc-h p{margin:0}
.rc-2{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:18px;align-items:start}.rc-2.rc-1{grid-template-columns:minmax(0,1fr)}
.rc-m{font:700 14px Sora,Archivo,sans-serif;color:#21214F;margin:18px 0 8px}.rc-m::first-letter{text-transform:uppercase}
.rc-r{display:flex;gap:16px;align-items:center;background:#fff;border-radius:14px;padding:14px 18px;margin-bottom:8px;box-shadow:0 1px 2px rgba(33,33,79,.05),0 6px 18px -12px rgba(33,33,79,.16);color:#21214F;text-decoration:none}.rc-r:hover{box-shadow:0 12px 26px -12px rgba(33,33,79,.3)}
.rc-d{flex:none;width:52px;text-align:center;background:#D4EEFF;border-radius:12px;padding:8px 0}.rc-d b{display:block;font:800 21px/1 Sora,Archivo,sans-serif}.rc-d span{font-size:12px;color:#43496B}
.rc-i{flex:1;min-width:0}.rc-t{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:14px}.rc-i p{margin:4px 0;font-size:13.5px;color:#3A4060;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.rc-av{display:block;margin-top:4px;font-size:12.5px;font-weight:600;color:#9B4A00;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rc-f{display:flex;gap:6px;align-items:center;flex:none}.rc-f img{width:64px;height:52px;object-fit:cover;border-radius:9px}.rc-f span{font-size:12.5px;color:#535A77}
.eq-qs{grid-template-columns:repeat(4,minmax(0,1fr))}.eq-g{columns:2;column-gap:16px}.eq-g .eq-b{break-inside:avoid;margin-bottom:16px}
.eq-b h3{display:flex;justify-content:space-between;gap:10px;margin:0 0 4px}.eq-b h3 span{flex:none;font:700 13px/1 Archivo,sans-serif;letter-spacing:0;background:#E6EDF8;border-radius:20px;padding:5px 10px;align-self:center}.eq-b>p{margin:0 0 4px;font-size:13px;color:#535A77}
.eq-l{display:flex;align-items:center;gap:10px;border-top:1px solid #EDF1F7;padding:4px 0}.eq-n{flex:1;min-width:0;background:none;border:0;text-align:left;padding:7px 0;font-family:inherit;color:#21214F;cursor:pointer}.eq-n b{display:block;font-size:14px}.eq-n b i{font-style:normal;font-weight:500;color:#535A77}.eq-n:hover b{text-decoration:underline}.eq-n span{font-size:12.5px;color:#535A77}.eq-n em{font-style:normal;font-weight:600;color:#9B4A00}.eq-ruim .eq-n em{color:#9B1C1C}
.eq-a{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:12px;font-size:13px}.eq-a a{color:var(--vs-blue)}
.go-linha-mv{display:grid;grid-template-columns:140px 1fr 1.2fr 30px;gap:6px;margin-bottom:6px;align-items:center}.go-eq2{gap:26px}
@media(max-width:980px){.rc-2{grid-template-columns:minmax(0,1fr)}.eq-g{columns:1}}
@media(max-width:700px){.eq-qs{grid-template-columns:repeat(2,minmax(0,1fr))}.rc-r{flex-wrap:wrap;gap:12px;padding:12px 14px}.rc-i{flex:1 1 60%}.rc-f{width:100%;padding-left:64px;box-sizing:border-box}.go-linha-mv{grid-template-columns:1fr 1fr 30px}.go-linha-mv>:nth-child(3){grid-column:1/3;grid-row:2}.go-novo-rdo{flex-wrap:wrap;width:100%}}

.go-linha3{display:grid;grid-template-columns:1.4fr 1fr 70px 30px;gap:6px;margin-bottom:6px;align-items:center}
.go-qtd{text-align:right}
.go-ativ{border:1px solid #E8EDF4;border-radius:10px;padding:8px 10px;margin-bottom:8px}
.go-ativ-t{display:flex;justify-content:space-between;gap:8px;align-items:center;font-size:13px}.go-ativ-t input{flex:1}
.go-ativ-c{display:flex;gap:10px;margin-top:6px;flex-wrap:wrap}.go-ativ-c .fgf{min-width:180px}
.go-ativ-i{font-size:11.5px;color:#5D6480;margin-top:5px}
.go-picker{position:relative;margin:8px 0}
.ao-t{display:flex;align-items:center;gap:18px;flex-wrap:wrap;background:#F3F7FD;border-radius:12px;padding:14px 18px;margin-bottom:12px}.ao-t small{display:block;font-size:12px;color:#5D6480}.ao-t b{font:700 19px Sora,Archivo,sans-serif;color:#21214F}.ao-t i{font-style:normal;color:#5D6480}.ao-t span{margin-left:auto;font-weight:700;font-size:14px;color:#21214F}
.ao-g{margin-top:10px}.ao-g summary{cursor:pointer;font:700 14px Sora,Archivo,sans-serif;color:#21214F;padding:6px 0}.ao-g summary span{background:#D4EEFF;border-radius:9px;padding:1px 8px;font-size:12px;margin-left:4px}.ao-g.av summary span{background:#FFE9C2}
.ao-l{display:grid;grid-template-columns:52px minmax(0,1fr) auto;gap:10px;padding:9px 2px;border-top:1px solid #EDF1F7;font-size:13.5px;color:#21214F}.ao-l small{display:block;font-size:12.5px;color:#5D6480;line-height:1.5;margin-top:2px}.ao-l em{font-style:normal;white-space:nowrap;font-variant-numeric:tabular-nums}
.ao-p{display:flex;gap:10px;align-items:flex-start;background:#F3F7FD;border-radius:12px;padding:12px 14px;margin-top:14px;font-size:13.5px;color:#21214F;cursor:pointer}.ao-p input{width:18px;height:18px;flex:none}.ao-p small{display:block;color:#5D6480;font-size:12.5px}
#go-modal:has(#ao-res) .mf{position:sticky;bottom:0;z-index:25;align-items:center}
#go-modal:has(.fs-s) .mf{position:sticky;bottom:0;z-index:25;align-items:center}
.fs-s{display:flex;align-items:center;justify-content:center;gap:14px;font-family:Sora,sans-serif;color:#21214F;font-size:15px}.fs-e{text-align:center;color:#5D6480;font-size:13px;margin:8px 0 4px}
.fs-g{font-family:Sora,sans-serif;font-size:13.5px;color:#21214F;margin:18px 0 8px}.fs-t{border:1px solid #E2E9F3;border-radius:12px;padding:11px 13px;margin-bottom:8px}.fs-t.on{border-color:#2C74DD;background:#F7FBFF}
.fs-n{font-size:13.5px;color:#21214F;line-height:1.4}.fs-t ul,.fs-x{list-style:none;margin:6px 0 0;padding:0 0 0 10px;border-left:2px solid #D4EEFF;font-size:12.5px;color:#5D6480;line-height:1.55}.fs-t small{font-size:12px;color:#5D6480}.fs-t small.r{color:#B3261E}
.fs-c{display:flex;align-items:center;gap:12px;margin:8px 0 2px}.fs-c label{display:flex;align-items:center;gap:4px;font-size:13px;color:#5D6480}.fs-c [type=number]{width:64px;text-align:right}
@media(max-width:600px){.fs-c{flex-wrap:wrap}.fs-c [type=range]{flex-basis:100%!important}.fs-c label{flex:1}}
.fs-c [type=range]{flex:1;min-width:0;height:28px;padding:0;border:0;background:none;-webkit-appearance:none;appearance:none;cursor:pointer}
.fs-c [type=range]::-webkit-slider-runnable-track{height:10px;border-radius:9px;background:linear-gradient(90deg,#21214F var(--a),#2C74DD var(--a) var(--v),#E2E9F3 var(--v))}.fs-c [type=range]::-moz-range-track{height:10px;border-radius:9px;background:linear-gradient(90deg,#21214F var(--a),#2C74DD var(--a) var(--v),#E2E9F3 var(--v))}
.fs-c [type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:24px;height:24px;margin-top:-7px;border-radius:50%;background:#fff;border:2px solid #2C74DD;box-shadow:0 1px 4px rgba(33,33,79,.25)}.fs-c [type=range]::-moz-range-thumb{width:20px;height:20px;border-radius:50%;background:#fff;border:2px solid #2C74DD}
.go-sug{display:none;position:absolute;left:0;right:0;top:100%;background:#fff;border:1px solid #DCE3EC;border-radius:8px;box-shadow:0 8px 22px rgba(0,0,0,.12);z-index:20;max-height:300px;overflow:auto}
.go-sug-i{padding:7px 10px;font-size:12.5px;cursor:pointer;border-bottom:1px solid #F3F5F8}.go-sug-i:hover{background:#EDF6FF}
.go-fotos{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px}
.go-foto{display:flex;flex-direction:column;gap:4px;position:relative}.go-foto img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:8px;cursor:pointer}
.go-foto input{font-size:11.5px!important;padding:4px 6px!important}.go-foto .card-btn{position:absolute;top:2px;right:2px;background:#fff}
.go-foto-arq{aspect-ratio:4/3;border:1px dashed #CBD5E1;border-radius:8px;display:flex;align-items:center;justify-content:center;text-align:center;font-size:11px;cursor:pointer;padding:6px;word-break:break-all}
.go-barra-acoes{position:sticky;bottom:0;display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;background:rgba(240,244,248,.95);backdrop-filter:blur(4px);padding:10px 0;z-index:5}
@media(max-width:1100px){.go-tr{grid-template-columns:minmax(90px,.8fr) minmax(180px,2.4fr) 130px 130px 140px 92px}.go-tr>.go-resp,.go-tr>.go-dt:nth-child(5),.go-tr>.go-prod{display:none}}
@media(max-width:820px){
  .cad-2{grid-template-columns:minmax(0,1fr)}.cad-pk{position:static;order:-1;padding:16px}.pk-n{flex-wrap:wrap}.pk-n div{flex:1 1 40%}
  .go-cols,.go-grid2,.go-grid3{grid-template-columns:1fr}.go-span2{grid-column:auto}
  .go-th{display:none}
  .go-tr{grid-template-columns:1fr auto;grid-template-areas:"cod sit" "desc desc" "av av" "dt acoes";row-gap:4px}
  .go-tr>.go-cod{grid-area:cod}.go-tr>.go-desc{grid-area:desc;white-space:normal}.go-tr>.go-sitc{grid-area:sit;text-align:right}
  .go-tr>.go-av{grid-area:av}.go-tr>.go-dt:nth-child(4){grid-area:dt}.go-tr>.go-acoes-l{grid-area:acoes}
  .go-toolbar select{max-width:none;flex:1 1 45%}
  .go-linha3{grid-template-columns:1fr 70px 30px}.go-linha3>:nth-child(2){display:none}
}`;
  document.head.appendChild(s);
}
