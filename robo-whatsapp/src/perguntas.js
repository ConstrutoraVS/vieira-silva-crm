import { limpo } from "./util.js";
import { nomesEquip } from "./equipamentos.js";

// O que o RDO precisa ter e como o robô pergunta cada coisa.
// A ordem aqui é a ordem das perguntas.

export const ITENS = [
  { id: "efetivo", texto: "Quantas pessoas trabalharam hoje na obra? Pode falar por função, tipo dois pedreiros e três serventes." },
  { id: "clima", texto: "Como estava o tempo de manhã e de tarde? Fez sol, nublou ou choveu?" },
  { id: "atividades", texto: "O que foi feito hoje? Me conta os serviços e onde foram feitos." },
  { id: "equipamentos", texto: lista => lista.length
    ? `E as máquinas e equipamentos? Na obra estão: ${nomesEquip(lista)}. Hoje chegou algum, saiu algum, ou algum deu problema?`
    : "E de máquinas e equipamentos: hoje chegou algum, saiu algum, ou algum deu problema?" },
  { id: "fotos", texto: "Agora me manda umas fotos dos serviços de hoje." },
  { id: "materiais", texto: "Está faltando algum material? Se sim, fala o que é, quanto, e se é urgente." },
  { id: "amanha", texto: "E pra amanhã, vai precisar de alguma coisa? Material, gente, ou alguma liberação?" }
];

/** Quantas vezes o robô repete uma pergunta sem resposta antes de seguir em frente. */
export const MAX_TENTATIVAS = 2;

/** Itens já respondidos, a partir do que a IA extraiu e das fotos recebidas. */
export function respondidos(campos = {}, qtdFotos = 0) {
  const r = campos.respondidos || {};
  return {
    efetivo: !!r.efetivo || (campos.efetivo || []).some(e => Number(e.qtd) > 0),
    clima: !!(campos.climaManha && campos.climaTarde),
    atividades: !!r.atividades || (campos.atividades || []).length > 0,
    equipamentos: !!r.equipamentos || (campos.equipamentos || []).length > 0,
    fotos: qtdFotos > 0 || !!r.fotos,
    materiais: !!r.materiais || (campos.materiais || []).length > 0,
    amanha: !!r.amanha || !!limpo(campos.amanha)
  };
}

/**
 * Próxima pergunta a fazer, ou null quando o RDO pode ser fechado.
 * Pula o que já foi perguntado MAX_TENTATIVAS vezes sem resposta.
 */
export function proximaPergunta(campos, qtdFotos, tentativas = {}) {
  const ok = respondidos(campos, qtdFotos);
  return ITENS.find(i => !ok[i.id] && (tentativas[i.id] || 0) < MAX_TENTATIVAS) || null;
}

/** Texto da pergunta; a de equipamentos cita os que estão cadastrados na obra. */
export const textoPergunta = (item, equipamentos = []) => (typeof item.texto === "function" ? item.texto(equipamentos) : item.texto);

/**
 * Quando o encarregado diz "é só isso" antes da hora: os equipamentos ainda são perguntados uma vez,
 * porque essa pergunta é diária. Só não pergunta se hoje não teve serviço.
 */
export function perguntaAntesDeEncerrar(campos, tentativas = {}) {
  if (/sem servi[cç]o/i.test(campos.observacoes || "") || respondidos(campos).equipamentos || tentativas.equipamentos) return null;
  return ITENS.find(i => i.id === "equipamentos");
}

/** O que ficou sem resposta (para avisar o gestor). */
export const faltando = (campos, qtdFotos) => {
  const ok = respondidos(campos, qtdFotos);
  return ITENS.filter(i => !ok[i.id]).map(i => i.id);
};

export const NOMES_ITENS = { efetivo: "efetivo", clima: "clima", atividades: "atividades", equipamentos: "equipamentos", fotos: "fotos", materiais: "material", amanha: "pedido para amanhã" };
