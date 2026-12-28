// Descobre de qual tarefa do Cronograma o encarregado está falando no RDO.
// É só sugestão, feita por comparação de palavras: quem aprova confirma. Sem tela e sem banco.

const limpar = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const SOLTAS = new Set("a o as os um uma de do da dos das no na nos nas em e ou para por pelo pela com sem ate ao aos inclusive conforme tipo cor esp espessura lado parte area local servico servicos execucao executado executar feito feita fazer fizemos foi foram continuacao continuamos inicio iniciamos terminamos termino concluido concluida finalizado hoje dia obra andar pavimento sala geral".split(" "));
// jeito de falar na obra → palavra do orçamento
const IGUAIS = [["alvenaria", /^(alvenar|pared|tijol|bloco)/], ["pintura", /^(pint|latex|lixa|lixam|selador|demao|demaos|tinta)/], ["massacorrida", /^(emassa)/], ["reboco", /^(reboc|embocad?|emboco|emboca)/], ["chapisco", /^chapis/],
  ["contrapiso", /^(contrapis|regulariz)/], ["ceramica", /^(ceramic|porcelanat|azulej|revestim)/], ["piso", /^piso/], ["demolicao", /^(demol|quebr|derrub|retirad|remoc|remov|retira)/], ["concreto", /^(concret|graute|grautea)/], ["armacao", /^(armac|armad|ferrag|vergalh)/], ["forma", /^(forma|formas|desform)$/],
  ["eletrica", /^(eletric|eletrod|fiac|tomad|cabeam|quadro|iluminac|luminar|refletor)/], ["hidraulica", /^(hidra|hidros|tubul|cano|canos|esgot|encanam)/], ["cobertura", /^(cobertur|telhad|telha|telham|terca)/], ["limpeza", /^(limp)/], ["forro", /^(forro|gesso|drywall)/], ["escavacao", /^(escav|cavar|cava$)/],
  ["mobilizacao", /^(mobiliz|canteiro|placa)/], ["impermeabilizacao", /^(imperm|manta)/], ["porta", /^(porta|portas|esquadri|janela)/], ["estrutura", /^(estrutur|metalic|portico)/], ["solda", /^(sold)/], ["calha", /^(calha|rufo)/]];
export function palavras(texto) {
  const r = new Set();
  for (const p of limpar(texto).split(/[^a-z0-9]+/)) {
    if (p.length < 3 || SOLTAS.has(p) || /^\d+$/.test(p)) continue;
    const igual = IGUAIS.find(([, re]) => re.test(p));
    r.add(igual ? igual[0] : p.replace(/(oes|aes)$/, "ao").replace(/s$/, "").slice(0, 7));
  }
  return r;
}
/** tarefas: [{ id, descricao, etapa, concluida }] → { id, certeza } ou null quando nada combina bem ou duas empatam. */
export function sugerirTarefa(texto, tarefas) {
  const ditas = palavras(texto); if (!ditas.size || !tarefas.length) return null;
  const base = tarefas.map(t => ({ t, p: palavras(t.descricao), e: palavras(t.etapa) })), quantas = new Map();
  for (const b of base) for (const w of b.p) quantas.set(w, (quantas.get(w) || 0) + 1);
  const peso = w => Math.log(1 + base.length / (quantas.get(w) || base.length));   // palavra rara diz mais
  const total = [...ditas].reduce((a, w) => a + peso(w), 0) || 1;
  const notas = base.map(b => {
    let n = 0, achou = 0;
    for (const w of ditas) if (b.p.has(w)) { n += peso(w); achou++; } else if (b.e.has(w)) n += peso(w) * .3;
    const cobre = achou / Math.max(1, b.p.size), principal = ditas.has([...b.p][0]) ? .3 : 0;   // a primeira palavra da tarefa é o serviço em si
    return { id: b.t.id, achou, nota: achou ? n / total + cobre * .25 + principal - (b.t.concluida ? .3 : 0) : 0 };
  }).sort((a, b) => b.nota - a.nota);
  const [a, b] = notas;
  if (!a.achou || a.nota < .4 || (b && a.nota - b.nota < .06)) return null;
  return { id: a.id, certeza: a.nota };
}
const UND = { "m²": /^(m2|m²|metros? quadrados?)$/, "m³": /^(m3|m³|metros? cubicos?)$/, m: /^(m|metros?|ml|metros? lineares?)$/, kg: /^(kg|quilos?|kilos?)$/, un: /^(un|und|unid|unidades?|pecas?|pcs?)$/ };
const unidade = u => { const x = limpar(u).trim(); return Object.keys(UND).find(k => UND[k].test(x) || limpar(k) === x) || x; };
/** Quantidade dita no texto, só quando a unidade é a mesma da tarefa e aparece uma vez só. */
export function quantidadeNoTexto(texto, und) {
  const achadas = [];
  for (const m of limpar(texto).matchAll(/(?<!\d[.,x]?)(?<!(?:^|[\s\d])x\s?)(\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?)\s*(metros? quadrados?|metros? cubicos?|metros? lineares?|metros?|m2|m²|m3|m³|ml|m|kg|quilos?|kilos?|unidades?|unid|und|un|pecas?|pcs?)(?![a-z0-9²³])(?!\s*(?:x|por|de (?:altura|comprimento|largura))\b)/g))
    if (unidade(m[2]) === unidade(und)) achadas.push(Number(/\.\d{3}(\D|$)/.test(m[1]) ? m[1].replace(/\./g, "").replace(",", ".") : m[1].replace(",", ".")));
  return achadas.length === 1 && achadas[0] > 0 ? achadas[0] : null;
}
