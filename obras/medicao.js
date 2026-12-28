// Medição pelo avanço da obra: quanto medir agora, a partir do que já foi feito no Cronograma.
// Só contas, sem tela e sem banco: a janela fica no index.html, em Aprovados.

const cent = v => Math.round((Number(v) || 0) * 100) / 100;
const pct2 = v => Math.round(Math.max(0, Math.min(100, Number(v) || 0)) * 100) / 100;

/**
 * modelo: resultado de derivar(itens) · contrato: valor do contrato · feitas: medições já aprovadas
 * ate: { idDaTarefa: % } quando alguém ajustou ou salvou; sem isso vale o avanço da obra.
 * Regra: esta medição = feito até agora − tudo o que já foi medido (inclusive medição digitada, sem tarefas).
 */
export function calcularMedicao(modelo, contrato, feitas = [], ate = {}) {
  const ts = modelo.tarefas, temValor = t => Number(t.peso) > 0;
  const semValor = ts.filter(t => !temValor(t)).length, iguais = semValor === ts.length;
  const peso = t => iguais ? 1 : temValor(t) ? Number(t.peso) : 0, soma = ts.reduce((a, t) => a + peso(t), 0);

  const antes = new Map();
  for (const m of feitas) for (const i of m.itens || []) {
    const x = antes.get(i.id) || { pct: 0, valor: 0 };
    antes.set(i.id, { pct: Math.max(x.pct, Number(i.ate) || 0), valor: cent(x.valor + (Number(i.valor) || 0)) });
  }
  // os centavos do arredondamento ficam na tarefa de maior valor, para a soma dar o contrato certinho
  const valores = ts.map(t => soma ? cent(contrato * peso(t) / soma) : 0);
  if (soma) { const maior = ts.reduce((k, t, i) => peso(t) > peso(ts[k]) ? i : k, 0); valores[maior] = cent(valores[maior] + contrato - valores.reduce((a, v) => a + v, 0)); }

  const linhas = ts.map((t, i) => {
    const a = antes.get(t.id) || { pct: 0, valor: 0 }, obra = pct2(t.calc.avanco);
    const p = Math.max(pct2(a.pct), ate[t.id] == null ? obra : pct2(ate[t.id])); // nunca volta atrás do que já foi medido
    return { id: t.id, codigo: t.codigo || "", descricao: t.descricao || "", total: valores[i], semValor: !iguais && !temValor(t), obra, antes: pct2(a.pct), ate: p, valor: cent(valores[i] * p / 100 - a.valor) };
  });
  const porId = new Map(linhas.map(l => [l.id, l])), etapaDe = new Map();
  const grupos = modelo.raiz.map(id => modelo.der.get(id)).map(d => {
    const ls = d.tarefas.map(t => porId.get(t.id)).filter(Boolean);
    if (d.tipo !== "tarefa") ls.forEach(l => etapaDe.set(l.id, d.descricao || ""));
    const total = cent(ls.reduce((a, l) => a + l.total, 0));
    const media = k => !ls.length ? 0 : total ? ls.reduce((a, l) => a + l.total * l[k], 0) / total : ls.reduce((a, l) => a + l[k], 0) / ls.length;
    return { id: d.id, codigo: d.codigo || "", descricao: d.descricao || "", linhas: ls, total, valor: cent(ls.reduce((a, l) => a + l.valor, 0)), antes: media("antes"), ate: media("ate") };
  }).filter(g => g.linhas.length);

  const medido = cent(feitas.reduce((a, m) => a + (Number(m.valor) || 0), 0));
  const feito = cent(linhas.reduce((a, l) => a + l.total * l.ate / 100, 0)), novo = cent(linhas.reduce((a, l) => a + l.valor, 0)), valor = cent(feito - medido);
  const etapas = grupos.filter(g => etapaDe.size && g.total).map(g => ({ descricao: g.descricao, antes: pct2(g.antes), ate: pct2(g.ate), valor: g.valor }));
  return { linhas, grupos, etapas, contrato, medido, feito, valor, ajuste: cent(valor - novo), pct: contrato ? feito / contrato * 100 : 0, semValor, iguais, soma: cent(soma),
    itens: linhas.filter(l => Math.abs(l.valor) >= .01 || l.ate > l.antes).map(l => ({ id: l.id, codigo: l.codigo, etapa: etapaDe.get(l.id) || "", descricao: l.descricao, de: l.antes, ate: l.ate, valor: l.valor })) };
}
/** Muda quando alguém lança, apaga ou altera uma medição: evita aprovar em cima de uma conta velha. */
export const marcaDasMedicoes = feitas => (feitas || []).map(m => `${m.id}:${Number(m.valor) || 0}`).join("|");
