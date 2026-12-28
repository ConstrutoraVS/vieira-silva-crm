// Máquinas e equipamentos da empresa: lista única em robo_config/equipamentos, cadastrada no CRM (RDO › Equipamentos).
// local: "escritorio" · id da obra · "" (saiu da obra e falta dizer para onde foi)
export const NOME_MOV = { chegou: "Chegou", saiu: "Saiu", problema: "Deu problema", resolvido: "Voltou a funcionar" };
export const chaveEquip = t => String(t || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export const equipParaRdo = l => l.map(e => ({ nome: e.nome, situacao: e.situacao || "Operando", qtd: Number(e.qtd) || 1 }));
/** Acha pelo nome: igual, ou um contido no outro. Só responde se não houver dúvida. */
function acharEquip(lista, nome) {
  const n = chaveEquip(nome); if (!n) return null;
  const igual = lista.filter(e => chaveEquip(e.nome) === n); if (igual.length) return igual[0];
  const parte = lista.filter(e => { const k = chaveEquip(e.nome); return ` ${k} `.includes(` ${n} `) || ` ${n} `.includes(` ${k} `); });
  return parte.length === 1 ? parte[0] : null;
}
/**
 * Atualiza a lista da empresa com o que o RDO informou. Aplicar de novo o mesmo RDO (corrigido) desfaz a vez anterior.
 * Mesma regra em obras/gestao-obras.js (CRM): mudou aqui, mude lá.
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

/** "a, b e c", para falar na pergunta. */
export function nomesEquip(lista, max = 8) {
  const n = [...new Set(lista.map(e => e.nome))], v = n.slice(0, max);
  if (n.length > max) return `${v.join(", ")} e mais ${n.length - max}`;
  return v.length > 1 ? `${v.slice(0, -1).join(", ")} e ${v.at(-1)}` : v[0] || "";
}
