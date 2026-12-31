import { test } from "node:test";
import assert from "node:assert/strict";
import { conferir, lerParaConferir, ultimoDiaUtil } from "../src/saude.js";

const AGORA = new Date("2027-01-12T10:12:00Z");   // terça, 7h12 em Recife
const base = () => ({
  propostas: [{ id: "a", numero: "001/27", ano: 2027, etapa: 6, clienteId: "c1", cliente: "Fábrica Sigilosa", valor: 1000, srvStatus: "iniciado", obraId: "o1", criadoEm: { seconds: Date.parse("2027-01-10T12:00:00Z") / 1000 },
    srvMedicoes: [{ valor: 400, nfValor: 400, nfStatus: "paga" }] }],
  clientes: [{ id: "c1", nome: "Fábrica Sigilosa" }],
  obras: [{ id: "o1", nome: "Obra", situacao: "em_andamento" }],
  contatos: [{ id: "5581999990000", nome: "Zé", papel: "encarregado", obras: ["o1"], ativo: true }],
  config: {}, rdos: [{ obraId: "o1", data: "2027-01-11", status: "aprovado" }],
  dias: [{ obraId: "o1", data: "2027-01-11", chamadoEm: "x" }], entradas: [{ recebidaEm: "2027-01-11T18:00:00Z", processadaEm: "x" }]
});
const codigos = d => conferir(d, AGORA).achados.map(a => a.codigo).sort();

test("tudo certo: situação ok e sem achados", () => {
  const r = conferir(base(), AGORA);
  assert.deepEqual(r.achados, []); assert.equal(r.situacao, "ok");
  assert.equal(r.entrada.propostasEm7Dias, 1); assert.equal(r.entrada.ultimaProposta, "2027-01-10");
});
test("não vaza nome de cliente, telefone nem valor", () => {
  const d = base(); d.propostas[0].srvMedicoes[0].valor = 98765; d.propostas.push({ id: "z", etapa: 4, cliente: "Fábrica Sigilosa" }); d.contatos[0].boasVindasErro = "falhou 5581999990000";
  const t = JSON.stringify(conferir(d, AGORA));
  for (const x of ["Sigilosa", "5581999990000", "98765", "Zé"]) assert.ok(!t.includes(x), x);
});
test("último dia útil pula fim de semana e feriado", () => {
  assert.equal(ultimoDiaUtil("2027-01-11", {}), "2027-01-08");
  assert.equal(ultimoDiaUtil("2027-01-04", { feriados: ["2027-01-01"] }), "2026-12-31");
});
test("divergências do comercial", () => {
  const d = base();
  d.propostas.push({ id: "b", numero: "001/27", ano: 2027, etapa: 4, clienteId: "c1", valor: 5, data: "2026-12-01" },
    { id: "c", titulo: "Orc_068_26_Piso", etapa: 2, clienteId: "", data: "2027-01-05" }, { id: "d", numero: "002/27", ano: 2027, etapa: 4, clienteId: "c1" });
  d.clientes.push({ id: "c2", nome: " fabrica sigilosa" });
  assert.deepEqual(codigos(d), ["cliente_repetido", "envio_atrasado", "numero_repetido", "sem_cliente", "sem_retorno", "sem_valor"]);
  assert.deepEqual(conferir(d, AGORA).achados.find(a => a.codigo === "envio_atrasado").exemplos, ["068/26"]);
});
test("mesmo número em anos diferentes não é repetição; arquivada não conta", () => {
  const d = base(); d.propostas.push({ id: "b", numero: "001/27", ano: 2026, etapa: 7, clienteId: "c1", valor: 5 }, { id: "c", numero: "001/27", ano: 2027, etapa: 4, arquivada: true });
  assert.deepEqual(codigos(d), []);
});
test("contrato, medição e nota que não fecham", () => {
  const d = base(); Object.assign(d.propostas[0], { srvValorContrato: 900, obraId: "sumiu", srvMedicoes: [{ valor: 950, nfValor: 940, nfStatus: "enviada", nfVencimento: "2027-01-02" }] });
  assert.deepEqual(codigos(d), ["contrato_diferente", "medido_acima", "nota_diferente", "nota_vencida", "obra_sumiu"]);
  assert.equal(conferir(d, AGORA).situacao, "grave");
});
test("robô parado, RDO faltando e mensagens presas", () => {
  const d = base(); d.rdos = [{ obraId: "o1", data: "2027-01-05", status: "enviado" }]; d.dias = [];
  d.entradas = [{ recebidaEm: "2027-01-11T18:00:00Z", erro: "x" }, { recebidaEm: "2027-01-11T18:00:00Z" }, { recebidaEm: "2027-01-12T10:10:00Z" }];
  assert.deepEqual(codigos(d), ["mensagem_com_erro", "mensagem_parada", "rdo_faltando", "rdo_sem_aprovar", "robo_nao_chamou"]);
  d.config = { ativo: false }; assert.ok(!codigos(d).includes("robo_nao_chamou"));
});
test("banco vazio não quebra; obra de demonstração ou guardada é ignorada", () => {
  assert.equal(conferir({}, AGORA).situacao, "ok");
  const d = base(); d.obras.push({ id: "demo", demo: true, situacao: "em_andamento" }, { id: "g", guardada: true, situacao: "em_andamento" }); assert.deepEqual(codigos(d), []);
});
test("leitura: só consulta, nunca grava", async () => {
  const usados = [];
  const col = nome => { const q = { get: async () => ({ docs: nome === "obras" ? [{ id: "o1", data: () => ({ situacao: "em_andamento" }) }] : [] }), where: () => q, select: () => q,
    doc: () => ({ get: async () => ({ exists: false }), collection: n => col(n) }) }; usados.push(nome); return q; };
  const d = await lerParaConferir({ collection: col }, AGORA);
  assert.equal(d.obras.length, 1); assert.ok(usados.includes("rdos"));
});
