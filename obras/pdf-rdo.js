// PDF do Relatório Diário de Obra, com a marca e o campo de assinaturas.
// Recebe tudo pronto (obra, relatório e fotos) e só desenha: não lê o banco.
const COR = { marinho: [33, 33, 79], azul: [44, 116, 221], claro: [212, 238, 255], gelo: [244, 247, 252], linha: [221, 229, 241], texto: [40, 42, 78], suave: [93, 100, 128], alerta: [155, 28, 28], alertaFundo: [253, 236, 236] };
const SEMANA = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];
const L = 14, LARG = 182, FIM = 280;   // margens da folha A4, em mm

const base64 = async url => {
  const r = await fetch(url); if (!r.ok) throw new Error("Não foi possível carregar " + url);
  const b = new Uint8Array(await r.arrayBuffer()); let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(s);
};
const imagem = src => new Promise((ok, erro) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => erro(new Error("imagem")); i.src = src; });
async function logoPng() {
  const i = await imagem("marca/logo-escuro.svg"), c = document.createElement("canvas");
  c.width = 842; c.height = 399; c.getContext("2d").drawImage(i, 0, 0, 842, 399);
  return c.toDataURL("image/png");
}
/** Corta a foto para preencher o quadro sem deformar. */
async function enquadrar(src, w, h) {
  const i = await imagem(src), c = document.createElement("canvas"), k = Math.min(1100 / w, Math.max(i.width / w, 1));
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  const e = Math.max(c.width / i.width, c.height / i.height), iw = i.width * e, ih = i.height * e;
  c.getContext("2d").drawImage(i, (c.width - iw) / 2, (c.height - ih) / 2, iw, ih);
  return c.toDataURL("image/jpeg", 0.8);
}

/**
 * obra: { nome, cliente, endereco, responsavel, inicioPrev, fimPrev, demo }
 * r: o RDO já normalizado · fotos: [{ src, legenda }] · fmt: formatadores do CRM
 */
export async function montarPdfRdo({ jsPDF, obra, r, fotos = [], situacao, fmt }) {
  const pdf = new jsPDF({ unit: "mm", format: "a4" });
  const [texto, negrito, titulo, logo] = await Promise.all([base64("marca/pdf-texto.ttf"), base64("marca/pdf-negrito.ttf"), base64("marca/pdf-titulo.ttf"), logoPng()]);
  for (const [arq, dados, nome, estilo] of [["t.ttf", texto, "Archivo", "normal"], ["n.ttf", negrito, "Archivo", "bold"], ["s.ttf", titulo, "Sora", "bold"]]) { pdf.addFileToVFS(arq, dados); pdf.addFont(arq, nome, estilo); }
  const fonte = (nome, estilo, tam, cor) => { pdf.setFont(nome, estilo); pdf.setFontSize(tam); pdf.setTextColor(...cor); };
  const dia = new Date(r.data + "T12:00"), data = fmt.data(r.data);
  let y;

  // ---------- cabeçalho ----------
  pdf.setFillColor(...COR.marinho); pdf.rect(0, 0, 210, 34, "F");
  pdf.setFillColor(...COR.azul); pdf.rect(0, 34, 210, 1.2, "F");
  pdf.addImage(logo, "PNG", L, 8, 38, 18);
  fonte("Sora", "bold", 15, [255, 255, 255]); pdf.text("Relatório Diário de Obra", 196, 15.5, { align: "right" });
  fonte("Archivo", "normal", 10.5, COR.claro); pdf.text(`${data}, ${SEMANA[dia.getDay()]}`, 196, 21.5, { align: "right" });
  fonte("Archivo", "bold", 8.5, r.status === "cancelado" ? [255, 190, 190] : COR.claro); pdf.text(situacao, 196, 27, { align: "right" });

  // ---------- identificação ----------
  y = 45;
  fonte("Sora", "bold", 14, COR.marinho);
  const nome = pdf.splitTextToSize(obra.nome + (obra.demo ? " (demonstração, dados fictícios)" : ""), LARG);
  pdf.text(nome, L, y); y += nome.length * 6 + 1.5;
  const passou = obra.inicioPrev && obra.fimPrev ? Math.round((dia - new Date(obra.inicioPrev + "T12:00")) / 864e5) + 1 : 0;
  const total = passou > 0 ? Math.round((new Date(obra.fimPrev + "T12:00") - new Date(obra.inicioPrev + "T12:00")) / 864e5) + 1 : 0;
  const dados = [["Cliente", obra.cliente], ["Endereço", obra.endereco], ["Responsável", obra.responsavel], ["Prazo da obra", total > 0 ? `Dia ${passou} de ${total}${passou > total ? " (passou do previsto)" : ""}` : ""]].filter(d => d[1]);
  for (let i = 0; i < dados.length; i += 2) {
    let alt = 0;
    dados.slice(i, i + 2).forEach(([k, v], c) => {
      const x = L + c * 94, ls = (fonte("Archivo", "normal", 9.5, COR.texto), pdf.splitTextToSize(String(v), 86));
      fonte("Archivo", "normal", 8, COR.suave); pdf.text(k, x, y);
      fonte("Archivo", "bold", 9.5, COR.texto); pdf.text(ls, x, y + 4.4);
      alt = Math.max(alt, 6.5 + ls.length * 4.2);
    });
    y += alt;
  }

  // ---------- números do dia ----------
  const pessoas = (r.maoDeObra || []).reduce((s, m) => s + (Number(m.qtd) || 0), 0);
  const equip = (r.equipamentos || []).reduce((s, m) => s + (Number(m.qtd) || 1), 0);
  const nums = [[pessoas, pessoas === 1 ? "pessoa na obra" : "pessoas na obra"], [(r.atividades || []).length, (r.atividades || []).length === 1 ? "atividade" : "atividades"], [equip, equip === 1 ? "equipamento" : "equipamentos"], [(r.fotos || []).length, (r.fotos || []).length === 1 ? "foto" : "fotos"]];
  nums.forEach(([n, t], i) => {
    const x = L + i * 46.3, w = 43.1;
    pdf.setFillColor(...(i ? COR.gelo : COR.claro)); pdf.roundedRect(x, y, w, 17, 2.5, 2.5, "F");
    fonte("Sora", "bold", 16, COR.marinho); pdf.text(String(n), x + 4, y + 8.3);
    fonte("Archivo", "normal", 8, COR.suave); pdf.text(t, x + 4, y + 13.3);
  });
  y += 25;

  // ---------- blocos ----------
  const novaPagina = () => { pdf.addPage(); y = 24; };
  const cabe = h => { if (y + h > FIM) novaPagina(); };
  const secao = (t, minimo = 18) => { cabe(minimo); pdf.setFillColor(...COR.azul); pdf.rect(L, y - 3.4, 1.2, 4.4, "F"); fonte("Sora", "bold", 10.5, COR.marinho); pdf.text(t, L + 3.5, y); y += 3.5; };
  const tabela = (head, body, colunas = {}, extra = {}) => {
    pdf.autoTable({ startY: y, head: [head], body, margin: { left: L, right: L, top: 24, bottom: 17 }, theme: "plain", rowPageBreak: "avoid",
      styles: { font: "Archivo", fontSize: 9, cellPadding: { top: 1.8, bottom: 1.8, left: 2.5, right: 2.5 }, textColor: COR.texto, lineColor: COR.linha, lineWidth: { bottom: 0.2 } },
      headStyles: { font: "Archivo", fontStyle: "bold", fontSize: 8, fillColor: COR.gelo, textColor: COR.suave }, columnStyles: colunas, ...extra });
    y = pdf.lastAutoTable.finalY + 8;
  };
  const paragrafo = (t, v) => {
    if (!v) return;
    const ls = (fonte("Archivo", "normal", 9.5, COR.texto), pdf.splitTextToSize(String(v), LARG));
    secao(t, 14); y += 1.5;
    for (const l of ls) { if (y > FIM) novaPagina(); fonte("Archivo", "normal", 9.5, COR.texto); pdf.text(l, L, y); y += 4.5; }
    y += 4;
  };

  const c = r.clima || {};
  secao("Tempo");
  const tempo = [["Manhã", c.manha], ["Tarde", c.tarde], ["Noite", c.noite]].filter(t => t[1]);
  tabela([...tempo.map(t => t[0]), "Condição de trabalho", "Horas paradas", ...(c.impacto ? ["Impacto"] : [])], [[...tempo.map(t => t[1]), fmt.condicao(c.condicao), fmt.num(c.horasParadas || 0), ...(c.impacto ? [c.impacto] : [])]]);

  secao("Mão de obra");
  tabela(["Função", "Empresa", "Quantidade"], (r.maoDeObra || []).length ? r.maoDeObra.map(m => [m.funcao || "Não informado", m.empresa || "Própria", String(m.qtd ?? "")]) : [["Nada informado", "", ""]], { 2: { halign: "right", cellWidth: 28 } }, { didParseCell: h => { if (h.section === "head" && h.column.index === 2) h.cell.styles.halign = "right"; } });

  secao("Atividades realizadas");
  const at = r.atividades || [], comAv = at.some(a => (a.qtd != null && a.qtd !== "") || (a.percentual != null && a.percentual !== "")), comObs = at.some(a => a.obs), comCod = at.some(a => a.codigo);
  tabela([...(comCod ? ["Item"] : []), "Serviço", ...(comAv ? ["Feito no dia"] : []), ...(comObs ? ["Observação"] : [])],
    at.length ? at.map(a => [...(comCod ? [a.codigo || ""] : []), a.descricao, ...(comAv ? [a.qtd != null && a.qtd !== "" ? `${fmt.num(a.qtd)} ${a.unidade || ""}`.trim() : a.percentual != null && a.percentual !== "" ? `até ${fmt.pct(a.percentual)}` : ""] : []), ...(comObs ? [a.obs || ""] : [])]) : [["Nada informado"]], comCod ? { 0: { cellWidth: 18 } } : {});

  if ((r.equipamentos || []).length || (r.equipMov || []).length) {
    secao("Máquinas e equipamentos");
    const vermelho = { didParseCell: h => { if (h.section === "body" && /problema/i.test(String(h.cell.raw))) { h.cell.styles.textColor = COR.alerta; h.cell.styles.fontStyle = "bold"; } } };
    if ((r.equipamentos || []).length) tabela(["Equipamento na obra", "Situação", "Quantidade"], r.equipamentos.map(m => [m.nome, m.situacao || "Operando", String(m.qtd ?? 1)]), { 1: { cellWidth: 45 }, 2: { cellWidth: 28, halign: "right" } },
      { didParseCell: h => { vermelho.didParseCell(h); if (h.section === "head" && h.column.index === 2) h.cell.styles.halign = "right"; } });
    if ((r.equipMov || []).length) { if ((r.equipamentos || []).length) y -= 4; cabe(18); tabela(["O que mudou hoje", "Equipamento", "Detalhe"], r.equipMov.map(m => [fmt.movimento(m.tipo), `${m.nome}${m.qtd ? ` (${m.qtd})` : ""}`, m.obs || ""]), { 0: { cellWidth: 45 } }, vermelho); }
  }
  if ((r.materiais || []).length) { secao("Material solicitado"); tabela(["Material", "Quantidade", "Prioridade"], r.materiais.map(m => [m.item, m.quantidade || "", m.urgente ? "Urgente" : "Normal"]), { 1: { cellWidth: 45 }, 2: { cellWidth: 28 } }); }
  paragrafo("Para amanhã", r.amanha); paragrafo("Ocorrências", r.ocorrencias); paragrafo("Impedimentos", r.impedimentos); paragrafo("Observações", r.observacoes);

  // ---------- assinaturas (antes das fotos, junto do que está sendo assinado) ----------
  cabe(52); secao("Assinaturas", 48); y += 21;
  const autor = String(r.autorNome || "").replace(/\s*\(WhatsApp\)\s*$/i, "");
  [["Encarregado da obra", autor], ["Vieira & Silva", r.status === "aprovado" ? String(r.aprovadorNome || "").replace(/\s*\(WhatsApp\)\s*$/i, "") : ""], ["Cliente", ""]].forEach(([papel, quem], i) => {
    const x = L + i * 62.5, w = 57;
    pdf.setDrawColor(...COR.marinho); pdf.setLineWidth(0.3); pdf.line(x, y, x + w, y);
    fonte("Archivo", "bold", 9, COR.marinho); pdf.text(papel, x, y + 4.6);
    fonte("Archivo", "normal", 8.5, COR.suave);
    pdf.text(quem ? pdf.splitTextToSize(quem, w)[0] : "Nome:", x, y + 9.6);
    pdf.text("Data: ____/____/________", x, y + 14.6);
  });
  y += 24;

  // ---------- fotos ----------
  if (fotos.length) {
    const w = 89, h = 60;
    secao("Fotos do dia", h + 16); y += 1.5;
    for (let i = 0; i < fotos.length; i += 2) {
      const par = fotos.slice(i, i + 2);
      cabe(h + 8);
      for (let j = 0; j < par.length; j++) {
        const x = L + j * 93;
        try { pdf.addImage(await enquadrar(par[j].src, w, h), "JPEG", x, y, w, h); } catch { pdf.setFillColor(...COR.gelo); pdf.rect(x, y, w, h, "F"); }
        fonte("Archivo", "normal", 8.5, COR.suave);
        if (par[j].legenda) { const ls = pdf.splitTextToSize(par[j].legenda, w); pdf.text(ls.length > 1 ? ls[0].replace(/.{2}$/, "…") : ls[0], x, y + h + 4); }
      }
      y += h + (par.some(p => p.legenda) ? 9 : 4);
    }
    y += 4;
  }

  // ---------- topo e rodapé das páginas ----------
  const n = pdf.internal.getNumberOfPages();
  for (let p = 1; p <= n; p++) {
    pdf.setPage(p);
    if (p > 1) { pdf.setFillColor(...COR.marinho); pdf.rect(0, 0, 210, 13, "F"); pdf.addImage(logo, "PNG", L, 2.5, 16.9, 8); fonte("Archivo", "normal", 8.5, COR.claro); pdf.text(`RDO de ${data}`, 196, 8, { align: "right" }); }
    pdf.setDrawColor(...COR.linha); pdf.setLineWidth(0.2); pdf.line(L, 286, 196, 286);
    fonte("Archivo", "normal", 8, COR.suave);
    pdf.text(pdf.splitTextToSize([obra.cliente, obra.nome].filter(Boolean).join(" · "), 145)[0], L, 290.5); pdf.text(`Página ${p} de ${n}`, 196, 290.5, { align: "right" });
  }
  return pdf;
}
