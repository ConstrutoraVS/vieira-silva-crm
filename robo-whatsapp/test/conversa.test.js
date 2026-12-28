import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { bancoSimulado, whatsappSimulado, vozSimulada, iaSimulada, relogio, msg } from "./simulado.js";
import { processarMensagem, chamado15h, lembrete16h, resumo17h, boasVindas } from "../src/conversa.js";
import { normalizarTelefone, paramModelo, dataLocal, horaLocal } from "../src/util.js";
import { assinaturaValida, lerWebhook } from "../src/whatsapp.js";
import { textoResumoDia, conteudoRdo } from "../src/rdo.js";

const ZE = "5581911110001", JOAO = "5581922220002", GUSTAVO = "5581933330003", CHEFE = "5581944440004";

function mundo(hora = "2026-12-28T15:00:00", extra = {}) {   // 28/12/2026 é segunda-feira
  const rel = relogio(hora);
  const db = bancoSimulado({
    equipamentos: extra.equipamentos || [],
    obras: [{ id: "ita", nome: "Clínica Ita Vilela", situacao: "em_andamento" }, { id: "sol", nome: "Instituto Solidare", situacao: "em_andamento" }, { id: "velha", nome: "Obra Velha", situacao: "concluida" }],
    contatos: [
      { id: ZE, nome: "Zé Carlos", papel: "encarregado", obras: ["ita", "velha"], ativo: true },
      { id: JOAO, nome: "João", papel: "encarregado", obras: ["sol"], ativo: true, formato: "texto" },
      { id: GUSTAVO, nome: "Gustavo", papel: "gestor", ativo: true, uid: "uid-gustavo" },
      { id: CHEFE, nome: "Chefe", papel: "gestor", ativo: true },
      ...(extra.contatos || [])
    ]
  });
  const wa = whatsappSimulado(), ia = iaSimulada();
  const deps = { db, wa, ia, voz: vozSimulada(), foto: async () => ({ dados: "data:image/jpeg;base64,AAA", thumb: "data:image/jpeg;base64,BB" }), agora: rel.agora, log: () => {} };
  const fala = async (de, tipo, extra2 = {}) => { await processarMensagem(msg(de, tipo, extra2, rel), deps); rel.passar(60e3); };
  return { rel, db, wa, ia, deps, fala };
}
const ultimaFala = (wa, tel) => { const e = wa.para(tel).filter(x => x.tipo === "audio" || x.tipo === "texto").at(-1); return e ? (e.texto || e.midiaId.replace(/^midia:/, "")) : ""; };

test("utilitários: telefone, parâmetro de modelo, datas de Recife", () => {
  assert.equal(normalizarTelefone("+55 (81) 9503-0502"), "558195030502".replace(/^(\d{4})/, "$19"));
  assert.equal(normalizarTelefone("558195030502"), "5581995030502");
  assert.equal(normalizarTelefone("81995030502"), "5581995030502");
  assert.equal(paramModelo("linha 1\nlinha 2\t  x"), "linha 1 · linha 2 · x");
  assert.equal(dataLocal(new Date("2026-12-29T01:30:00Z")), "2026-12-28");     // 22h30 em Recife
  assert.deepEqual(horaLocal(new Date("2026-12-28T18:00:00Z")), { hora: 15, diaSemana: 1 });
});

test("webhook: assinatura e leitura das mensagens", () => {
  const corpo = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: ZE, profile: { name: "Zé" } }], messages: [
    { id: "a1", from: ZE, timestamp: "1798484400", type: "audio", audio: { id: "m1", mime_type: "audio/ogg; codecs=opus" } },
    { id: "a2", from: ZE, timestamp: "1798484401", type: "interactive", interactive: { type: "button_reply", button_reply: { id: "g:aprovar:ita:2026-12-28", title: "Aprovar" } } },
    { id: "a3", from: ZE, timestamp: "1798484402", type: "button", button: { text: "Começar", payload: "e:comecar:ita" } }
  ] } }] }] });
  const sig = "sha256=" + crypto.createHmac("sha256", "segredo").update(corpo).digest("hex");
  assert.ok(assinaturaValida(Buffer.from(corpo), sig, "segredo"));
  assert.ok(!assinaturaValida(Buffer.from(corpo), sig, "outro"));
  const ms = lerWebhook(JSON.parse(corpo));
  assert.deepEqual(ms.map(m => [m.tipo, m.payload || m.midiaId]), [["audio", "m1"], ["botao", "g:aprovar:ita:2026-12-28"], ["botao", "e:comecar:ita"]]);
  assert.equal(ms[0].nomePerfil, "Zé");
});

test("número sem cadastro recebe aviso uma vez só", async () => {
  const { wa, fala, db } = mundo();
  await fala("5581999990000", "texto", { texto: "oi" });
  await fala("5581999990000", "texto", { texto: "oi de novo" });
  assert.equal(wa.para("5581999990000").length, 1);
  assert.match(wa.para("5581999990000")[0].texto, /não está cadastrado/);
  assert.ok(db.S.desconhecidos.has("5581999990000"));
});

test("antes das 15h: só guarda e avisa uma vez", async () => {
  const { wa, fala, db } = mundo("2026-12-28T09:10:00");
  await fala(ZE, "texto", { texto: "chegou o cimento hoje cedo" });
  await fala(ZE, "imagem", { midiaId: "f1", texto: "laje" });
  const msgs = wa.para(ZE);
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].texto, /Anotado/);
  const dia = await db.dia("2026-12-28", "ita");
  assert.equal(dia.fotos.length, 1);
  assert.equal(dia.mensagens.length, 2);
  assert.equal(db.S.arquivos[0].obraId, "ita");
});

test("fluxo completo: chamado das 15h, perguntas por áudio, RDO enviado e aprovado pelo WhatsApp", async () => {
  const { wa, fala, db, deps, rel } = mundo("2026-12-28T15:00:00");
  const r = await chamado15h(deps);
  assert.equal(r.enviados, 2);
  const tpl = wa.para(ZE)[0];
  assert.equal(tpl.tipo, "modelo");
  assert.equal(tpl.nome, "rdo_registro_diario");
  assert.deepEqual(tpl.params, ["Zé", "Clínica Ita Vilela", "28/12/2026"]);
  assert.deepEqual(tpl.payloads, ["e:comecar:ita"]);

  await fala(ZE, "botao", { texto: "Começar", payload: "e:comecar:ita" });
  assert.equal(wa.para(ZE).at(-1).tipo, "audio");
  assert.match(ultimaFala(wa, ZE), /E aí, Zé!.*Quantas pessoas/);

  await fala(ZE, "audio", { midiaId: "audio:hoje tinha 3 pedreiros e 2 serventes" });
  assert.match(ultimaFala(wa, ZE), /tempo/);
  await fala(ZE, "audio", { midiaId: "audio:fez sol o dia todo" });
  assert.match(ultimaFala(wa, ZE), /O que foi feito/);
  await fala(ZE, "audio", { midiaId: "audio:fizemos reboco do segundo andar" });
  assert.match(ultimaFala(wa, ZE), /máquinas e equipamentos/);
  await fala(ZE, "audio", { midiaId: "audio:com equipamento tudo normal" });
  assert.match(ultimaFala(wa, ZE), /fotos/);

  // Duas fotos seguidas: a pergunta seguinte sai uma vez só.
  await processarMensagem(msg(ZE, "imagem", { midiaId: "f1" }, rel), deps);
  rel.passar(5e3);
  await processarMensagem(msg(ZE, "imagem", { midiaId: "f2" }, rel), deps);
  rel.passar(60e3);
  assert.equal(wa.para(ZE).filter(e => /faltando algum material/.test(e.midiaId || "")).length, 1);

  await fala(ZE, "audio", { midiaId: "audio:falta cimento, acabou, urgente" });
  assert.match(ultimaFala(wa, ZE), /amanhã/);
  await fala(ZE, "audio", { midiaId: "audio:amanha preciso de 2 metros de areia" });

  const rdo = await db.rdo("ita", "2026-12-28");
  assert.equal(rdo.status, "enviado");
  assert.deepEqual(rdo.maoDeObra.map(m => m.qtd), [3, 2]);
  assert.equal(rdo.clima.manha, "Bom");
  assert.equal(rdo.fotos.length, 2);
  assert.equal(rdo.materiais[0].urgente, true);
  assert.match(rdo.amanha, /areia/);
  assert.match(wa.para(ZE).at(-1).texto, /RDO de hoje da Clínica Ita Vilela enviado/);

  // Gestores sem conversa aberta recebem o modelo com os 3 botões.
  for (const g of [GUSTAVO, CHEFE]) {
    const n = wa.para(g).at(-1);
    assert.equal(n.nome, "rdo_pronto");
    assert.deepEqual(n.payloads, ["g:ver:ita:2026-12-28", "g:aprovar:ita:2026-12-28", "g:corrigir:ita:2026-12-28"]);
    assert.ok(!n.params.some(p => /\n/.test(p)));
  }

  await fala(GUSTAVO, "botao", { texto: "Ver RDO", payload: "g:ver:ita:2026-12-28" });
  const ver = wa.para(GUSTAVO).at(-1);
  assert.equal(ver.tipo, "botoes");
  assert.match(ver.texto, /Efetivo:\* 5 pessoas/);
  assert.match(ver.texto, /URGENTE/);

  await fala(GUSTAVO, "botao", { texto: "Aprovar", payload: "g:aprovar:ita:2026-12-28" });
  assert.match(wa.para(GUSTAVO).at(-1).texto, /aprovado/);
  assert.equal((await db.rdo("ita", "2026-12-28")).status, "aprovado");

  // O chefe tenta aprovar depois: avisa que já foi.
  await fala(CHEFE, "botao", { texto: "Aprovar", payload: "g:aprovar:ita:2026-12-28" });
  assert.match(wa.para(CHEFE).at(-1).texto, /já estava aprovado por Gustavo/);
});

test("encarregado que pede para fechar antes de responder tudo; correção do gestor e 'ok'", async () => {
  const { wa, fala, db, deps } = mundo("2026-12-28T15:30:00");
  await fala(GUSTAVO, "texto", { texto: "boa tarde" });   // abre a janela do gestor
  assert.match(wa.para(GUSTAVO).at(-1).texto, /resumo/);
  assert.equal(deps.ia.chamadas.responder, 0);              // saudação não gasta IA
  await fala(ZE, "texto", { texto: "4 pedreiros e 4 serventes, sol, fizemos alvenaria do muro, equipamento tudo normal" });
  assert.match(ultimaFala(wa, ZE), /fotos/);
  await fala(ZE, "texto", { texto: "sem foto hoje, nada de material, amanha nada. e so isso" });
  const rdo = await db.rdo("ita", "2026-12-28");
  assert.equal(rdo.status, "enviado");
  const aviso = wa.para(GUSTAVO).at(-1);
  assert.equal(aviso.tipo, "botoes");   // janela aberta: texto completo com botões, sem modelo pago
  assert.deepEqual(aviso.botoes.map(b => b.titulo), ["Aprovar", "Corrigir"]);

  await fala(GUSTAVO, "botao", { payload: "g:corrigir:ita:2026-12-28", texto: "Corrigir" });
  assert.match(wa.para(GUSTAVO).at(-1).texto, /o que precisa corrigir/);
  await fala(GUSTAVO, "audio", { midiaId: "audio:eram 6 serventes" });
  assert.equal((await db.rdo("ita", "2026-12-28")).maoDeObra.find(m => m.funcao === "Servente").qtd, 6);
  assert.match(wa.para(GUSTAVO).at(-1).texto, /Corrigido/);

  await fala(GUSTAVO, "texto", { texto: "ok" });
  assert.equal((await db.rdo("ita", "2026-12-28")).status, "aprovado");
  assert.ok(deps.ia.chamadas.corrigir === 1);
});

test("mensagem depois do RDO fechado atualiza o RDO", async () => {
  const { wa, fala, db } = mundo("2026-12-28T15:30:00");
  await fala(JOAO, "texto", { texto: "2 pedreiros, sol, fizemos pintura da fachada, equipamento tudo normal, sem foto, nada de material, amanha nada, pode fechar" });
  assert.equal((await db.rdo("sol", "2026-12-28")).status, "enviado");
  assert.equal(wa.para(JOAO).filter(e => e.tipo === "audio").length, 0);   // João prefere texto
  await fala(JOAO, "texto", { texto: "esqueci: falta tinta acrilica" });
  assert.equal((await db.rdo("sol", "2026-12-28")).materiais.length, 1);
  assert.match(wa.para(JOAO).at(-1).texto, /Atualizei/);
});

test("encarregado com duas obras escolhe a obra antes de registrar", async () => {
  const MARIA = "5581955550005";
  const { wa, fala, db } = mundo("2026-12-28T10:00:00", { contatos: [{ id: MARIA, nome: "Maria", papel: "encarregado", obras: ["ita", "sol"], ativo: true, formato: "texto" }] });
  await fala(MARIA, "texto", { texto: "chegou a areia" });
  assert.match(wa.para(MARIA).at(-1).texto, /qual obra\?\n1\. Clínica Ita Vilela\n2\. Instituto Solidare/);
  await fala(MARIA, "texto", { texto: "2" });
  assert.match(wa.para(MARIA).at(-2).texto, /Certo, Instituto Solidare/);
  const dia = await db.dia("2026-12-28", "sol");
  assert.equal(dia.mensagens[0].texto, "chegou a areia");
  assert.equal(await db.dia("2026-12-28", "ita"), null);
});

test("16h: lembrete para quem não fez e lista para os gestores; 17h: resumo", async () => {
  const { wa, fala, db, deps, rel } = mundo("2026-12-28T15:20:00");
  await fala(JOAO, "texto", { texto: "2 pedreiros, sol, fizemos pintura, equipamento tudo normal, sem foto, amanha nada" });
  assert.match(ultimaFala(wa, JOAO), /material/);
  await fala(JOAO, "texto", { texto: "falta massa corrida, urgente" });
  rel.ir("2026-12-28T16:00:00"); wa.limpar();
  const l = await lembrete16h(deps);
  assert.equal(l.pendentes, 1);
  assert.equal(wa.para(ZE)[0].nome, "rdo_lembrete");
  assert.equal(wa.para(JOAO).length, 0);
  assert.equal(wa.para(GUSTAVO)[0].nome, "rdo_registros_pendentes");
  assert.match(wa.para(GUSTAVO)[0].params[1], /Clínica Ita Vilela \(Zé Carlos\)/);

  rel.ir("2026-12-28T17:00:00"); wa.limpar();
  await fala(CHEFE, "texto", { texto: "resumo" });   // chefe com conversa aberta pede o resumo
  const txt = wa.para(CHEFE).at(-1).texto;
  assert.match(txt, /1 de 2 obras mandaram RDO/);
  assert.match(txt, /Sem RDO:\*\n• Clínica Ita Vilela/);
  assert.match(txt, /Instituto Solidare: falta/);
  wa.limpar();
  const s = await resumo17h(deps);
  assert.deepEqual(s, { obras: 2, com: 1 });
  assert.equal(wa.para(GUSTAVO)[0].nome, "rdo_fechamento_dia");     // janela fechada → modelo com botão
  assert.equal(wa.para(CHEFE)[0].tipo, "texto");               // janela aberta → texto completo
  await fala(GUSTAVO, "botao", { payload: "g:resumo:2026-12-28", texto: "Ver resumo" });
  assert.match(wa.para(GUSTAVO).at(-1).texto, /Resumo do dia 28\/12\/2026/);
});

test("fim de semana e feriado: horários não disparam", async () => {
  const sab = mundo("2027-01-02T15:00:00");
  assert.deepEqual(await chamado15h(sab.deps), { pulado: true });
  const fer = mundo("2026-12-28T15:00:00");
  fer.db.config = async () => ({ ativo: true, diasSemana: [1, 2, 3, 4, 5], feriados: ["2026-12-28"] });
  assert.deepEqual(await chamado15h(fer.deps), { pulado: true });
  assert.equal(fer.wa.enviados.length, 0);
});

test("pergunta livre do gestor vai para a IA com os RDOs recentes", async () => {
  const { wa, fala, deps } = mundo("2026-12-28T15:30:00");
  await fala(JOAO, "texto", { texto: "2 pedreiros, sol, fizemos pintura, equipamento tudo normal, sem foto, falta tinta, amanha nada, pode fechar" });
  await fala(GUSTAVO, "texto", { texto: "o que o Solidare pediu essa semana?" });
  assert.equal(deps.ia.chamadas.responder, 1);
  assert.match(wa.para(GUSTAVO).at(-1).texto, /com 1 RDO/);
});

test("resumo do dia em texto", () => {
  const r = conteudoRdo({ efetivo: [{ funcao: "Pedreiro", qtd: 3 }], climaManha: "Bom", climaTarde: "Chuva forte", atividades: [{ descricao: "Reboco" }],
    materiais: [{ item: "cimento", quantidade: "10 sacos", urgente: true }], amanha: "areia" }, []);
  assert.equal(r.clima.condicao, "parcial");
  const t = textoResumoDia("2026-12-28", [{ obraNome: "A", encarregado: "Zé", rdo: { ...r, status: "enviado" } }, { obraNome: "B", encarregado: "João", rdo: null }]);
  assert.match(t, /⚠️ \*Urgente:\*\n• A: falta 10 sacos cimento/);
  assert.match(t, /📅 \*Para amanhã:\*\n• A: areia/);
});

test("boas-vindas do Vini: encarregado com a lista de obras, gestor sem obra; botão abre a conversa", async () => {
  const MARIA = "5581955550005";
  const { wa, fala, deps, db } = mundo("2026-12-28T10:00:00", { contatos: [{ id: MARIA, nome: "Maria Souza", papel: "encarregado", obras: ["ita", "sol", "velha"], ativo: true }] });
  assert.deepEqual(await boasVindas(await db.contato(MARIA), deps), { enviado: "rdo_boas_vindas" });
  const m = wa.para(MARIA)[0];
  assert.deepEqual(m.params, ["Maria", "Clínica Ita Vilela e Instituto Solidare"]);
  assert.deepEqual(m.payloads, ["e:oi"]);
  await boasVindas(await db.contato(GUSTAVO), deps);
  assert.equal(wa.para(GUSTAVO)[0].nome, "rdo_boas_vindas_gestor");
  wa.limpar();
  await fala(ZE, "botao", { payload: "e:oi", texto: "Oi, Vini!" });
  assert.match(ultimaFala(wa, ZE), /Oi, Zé! Tudo certo/);
  assert.equal(await db.dia("2026-12-28", "ita"), null);   // o "oi" não entra no diário
});

test("quem é encarregado e gestor: 'diário' ou áudio abre o diário; 'oi' e 'resumo' ficam com o gestor", async () => {
  const BIA = "5581966660006";
  const { wa, fala, db } = mundo("2026-12-28T16:30:00", { contatos: [{ id: BIA, nome: "Bia", papel: "ambos", obras: ["ita"], ativo: true, formato: "texto" }] });
  await fala(BIA, "texto", { texto: "oi" });
  assert.match(wa.para(BIA).at(-1).texto, /mande \*diário\*/);
  await fala(BIA, "texto", { texto: "diário" });
  assert.match(wa.para(BIA).at(-1).texto, /Aqui é o Vini.*Quantas pessoas/);
  await fala(BIA, "audio", { midiaId: "audio:3 pedreiros" });
  assert.match(wa.para(BIA).at(-1).texto, /tempo/);
  assert.equal((await db.dia("2026-12-28", "ita")).mensagens.filter(m => !m.deRobo).length, 1);
});

test("texto de enchimento da IA não conta como resposta", async () => {
  const { semInfo } = await import("../src/util.js");
  const { respondidos } = await import("../src/perguntas.js");
  for (const t of ["Nenhuma informação informada sobre o que é necessário para amanhã.", "Não informado", "Nenhuma ocorrência informada.", ""]) assert.ok(semInfo(t), t);
  assert.ok(!semInfo("Precisa de areia amanhã"));
  assert.equal(respondidos({ amanha: "Nenhuma informação informada sobre o que é necessário para amanhã." }, 0).amanha, false);
  const r = conteudoRdo({ atividades: [{ descricao: "Pintura de três salas", local: "Não informado" }], ocorrencias: "Nenhuma ocorrência informada." }, []);
  assert.equal(r.atividades[0].descricao, "Pintura de três salas");
  assert.equal(r.ocorrencias, "");
});

const EQ = [
  { id: "b1", nome: "Betoneira 400 L", qtd: 1, local: "ita", situacao: "Operando" }, { id: "a1", nome: "Andaime", qtd: 10, local: "ita", situacao: "Operando" },
  { id: "c1", nome: "Compactador", qtd: 1, local: "escritorio", situacao: "Operando" }, { id: "m1", nome: "Martelete", qtd: 1, local: "sol", situacao: "Operando" }
];

test("equipamentos: pergunta cita os da obra; resposta entra no RDO e a lista muda só na aprovação", async () => {
  const { wa, fala, db } = mundo("2026-12-28T15:30:00", { equipamentos: EQ });
  await fala(GUSTAVO, "texto", { texto: "oi" });
  await fala(ZE, "texto", { texto: "3 pedreiros, sol, fizemos reboco" });
  assert.match(ultimaFala(wa, ZE), /Na obra estão: Betoneira 400 L e Andaime\. Hoje chegou algum, saiu algum, ou algum deu problema\?/);
  await fala(ZE, "texto", { texto: "a betoneira nao, quebrou a betoneira o motor nao liga" });
  await fala(ZE, "texto", { texto: "chegou o compactador" });
  await fala(ZE, "texto", { texto: "sem foto, nada de material, amanha nada" });
  const r = await db.rdo("ita", "2026-12-28");
  assert.deepEqual(r.equipMov.map(m => [m.tipo, m.nome]), [["problema", "betoneira"], ["chegou", "compactador"]]);
  assert.deepEqual(r.equipamentos.map(e => [e.nome, e.situacao]), [["Betoneira 400 L", "Com problema"], ["Andaime", "Operando"], ["Compactador", "Operando"]]);
  assert.match(wa.para(GUSTAVO).at(-1).texto, /Equipamentos:\*\n• Deu problema: betoneira — o motor nao liga ⚠️\n• Chegou: compactador/);
  assert.equal(db.S.equip.find(e => e.id === "c1").local, "escritorio");   // ainda não aprovado
  await fala(GUSTAVO, "texto", { texto: "ok" });
  assert.equal(db.S.equip.find(e => e.id === "c1").local, "ita");
  assert.equal(db.S.equip.find(e => e.id === "b1").problema, "o motor nao liga");
  assert.match(textoResumoDia("2026-12-28", [{ obraNome: "A", rdo: r }]), /Urgente:\*\n• A: betoneira com problema \(o motor nao liga\)/);
});

test("equipamentos: 'é só isso' ainda recebe a pergunta uma vez; 'sem serviço' não recebe", async () => {
  const { wa, fala, db } = mundo("2026-12-28T15:30:00", { equipamentos: EQ });
  await fala(ZE, "texto", { texto: "3 pedreiros, sol, fizemos reboco, e so isso" });
  assert.match(ultimaFala(wa, ZE), /máquinas e equipamentos/);
  assert.equal(await db.rdo("ita", "2026-12-28"), null);
  await fala(ZE, "texto", { texto: "sei la" });
  assert.equal((await db.rdo("ita", "2026-12-28")).status, "enviado");
  await fala(JOAO, "texto", { texto: "hoje sem servico" });
  assert.equal((await db.rdo("sol", "2026-12-28")).status, "enviado");
});

test("equipamentos: regras da lista da empresa", async () => {
  const { aplicarMovimentos: ap, nomesEquip } = await import("../src/equipamentos.js");
  const m = (tipo, nome, x = {}) => ({ tipo, nome, ...x }), limpa = l => l.map(({ desfaz, ...e }) => e);
  const acha = (l, id) => l.find(e => e.id === id);
  // saiu: sem destino fica "a conferir"; com escritório vai para a reserva
  assert.equal(acha(ap(EQ, "ita", [m("saiu", "betoneira")], "2026-12-28"), "b1").local, "");
  assert.equal(acha(ap(EQ, "ita", [m("saiu", "betoneira", { obs: "foi pro escritório" })], "2026-12-28"), "b1").local, "escritorio");
  // saiu só uma parte
  const p = ap(EQ, "ita", [m("saiu", "andaime", { qtd: 4 })], "2026-12-28");
  assert.equal(acha(p, "a1").qtd, 6); assert.equal(p.at(-1).qtd, 4); assert.equal(p.length, 5);
  // equipamento de outra obra não é puxado sozinho: entra como novo, para conferir
  const n = ap(EQ, "ita", [m("chegou", "martelete")], "2026-12-28");
  assert.equal(acha(n, "m1").local, "sol"); assert.equal(n.at(-1).novo, true);
  // aprovar de novo não duplica; corrigir desfaz o que tinha mudado
  assert.deepEqual(ap(p, "ita", [m("saiu", "andaime", { qtd: 4 })], "2026-12-28"), p);
  assert.deepEqual(limpa(ap(p, "ita", [], "2026-12-28")), EQ);
  assert.deepEqual(limpa(ap(n, "ita", [], "2026-12-28")), EQ);
  // obra que não tem o equipamento: "saiu" não mexe em nada
  assert.deepEqual(ap(EQ, "sol", [m("saiu", "betoneira")], "2026-12-28"), EQ);
  assert.equal(nomesEquip(EQ), "Betoneira 400 L, Andaime, Compactador e Martelete");
});
