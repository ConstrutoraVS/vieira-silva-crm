// PDF da medição para o cliente, no mesmo estilo do RDO.
// Recebe a medição pronta e só desenha: não lê o banco nem refaz conta.
import { COR, abrirPdf } from "./pdf-base.js";
const FIM = 280, ASSIN = 34;   // fim da área útil e altura das assinaturas, em mm

/**
 * obra: { nome, cliente, endereco, proposta }
 * m: { numero, desc, data, valor, contrato, antes, etapas: [{ descricao, antes, ate, valor }], itens: [{ etapa, descricao, de, ate, valor }], ajuste, aprovada, aprovador }
 * fmt: { data, dinheiro, pct }
 */
export async function montarPdfMedicao({ jsPDF, obra, m, fmt }) {
  const { pdf, logo, fonte, quebrar } = await abrirPdf(jsPDF);
  const data = fmt.data(m.data), ordem = `${m.numero}ª medição`, acumulado = m.antes + m.valor, parte = m.contrato > 0 ? Math.min(100, acumulado / m.contrato * 100) : null;

  // A primeira página tem a faixa lateral; as seguintes usam a largura toda.
  let X = 74, W = 123, y = 21;
  const novaPagina = () => { pdf.addPage(); X = 14; W = 182; y = 27; };

  // ---------- faixa lateral ----------
  pdf.setFillColor(...COR.marinho); pdf.rect(0, 0, 62, 297, "F");
  pdf.addImage(logo, "PNG", 9, 14, 42, 19.9);
  fonte("Archivo", "normal", 8.5, COR.claro); pdf.text(data, 9, 48);
  fonte("Sora", "bold", 17, COR.branco); pdf.text(ordem, 9, 55.5);
  let ly = 61;
  if (!m.aprovada) { fonte("Archivo", "bold", 8.5, COR.aviso); pdf.text("Prévia, ainda não aprovada", 9, ly + 0.5); ly += 5; }
  const grupo = t => { ly += 7; fonte("Sora", "bold", 9, COR.celeste); pdf.text(t, 9, ly); ly += 6; };
  grupo("Valor desta medição");
  const v = fmt.dinheiro(m.valor); let tam = 16; while (quebrar(v, 46, tam, "bold", "Sora").length > 1 && tam > 9) tam--;
  fonte("Sora", "bold", tam, COR.branco); pdf.text(v, 9, ly + 1.5); ly += 5;
  if (parte != null) {
    grupo("Contrato");
    const par = (k, valor) => { fonte("Archivo", "normal", 8.8, COR.claro); pdf.text(k, 9, ly); fonte("Archivo", "bold", 10.5, COR.branco); pdf.text(fmt.dinheiro(valor), 9, ly + 4.6); ly += 11; };
    par("Valor do contrato", m.contrato); par("Medido antes", m.antes); par("Total medido com esta", acumulado); par("Falta medir", Math.max(0, m.contrato - acumulado));
    fonte("Archivo", "bold", 9.3, COR.branco); pdf.text(`${fmt.pct(parte)} do contrato medido`, 9, ly); ly += 2.6;
    pdf.setFillColor(...COR.trilho); pdf.rect(9, ly, 44, 2, "F"); pdf.setFillColor(...COR.azul); pdf.rect(9, ly, 44 * parte / 100, 2, "F"); ly += 4;
  }
  if (obra.proposta) { grupo("Proposta"); fonte("Archivo", "bold", 9.3, COR.branco); pdf.text(quebrar(obra.proposta, 44, 9.3, "bold"), 9, ly); }

  // ---------- título ----------
  fonte("Archivo", "normal", 8.5, COR.suave); pdf.text("Medição de serviços", X, 17.5);
  const nome = quebrar(obra.nome, W, 17, "bold", "Sora");
  y = 25; fonte("Sora", "bold", 17, COR.marinho); pdf.text(nome, X, y); y += (nome.length - 1) * 6.9 + 5.6;
  const quem = quebrar([obra.cliente, obra.endereco].filter(Boolean).join(" · "), W, 10.5, "bold");
  if (quem[0]) { fonte("Archivo", "bold", 10.5, COR.azul); pdf.text(quem, X, y); y += quem.length * 4.6; }
  if (m.desc && m.desc.trim().toLowerCase() !== ordem) { const d = quebrar(m.desc, W, 9.8); fonte("Archivo", "normal", 9.8, COR.texto); pdf.text(d, X, y + 1.4); y += d.length * 4.5 + 1.4; }
  y += 8;

  // ---------- tabelas ----------
  const linha = () => { pdf.setDrawColor(...COR.linha); pdf.setLineWidth(0.2); pdf.line(X, y, X + W, y); };
  const direita = (t, x) => pdf.text(t, x, y, { align: "right" });
  let cabecalho = null;
  const cabe = h => { if (y + h > FIM) { novaPagina(); if (cabecalho) cabecalho(); return true; } return false; };
  const secao = (t, colunas, minimo) => {
    cabecalho = null; if (y + minimo > FIM) novaPagina();
    fonte("Sora", "bold", 11.5, COR.marinho); pdf.text(t, X, y); y += 5.6;
    cabecalho = () => { fonte("Archivo", "normal", 8.5, COR.suave); colunas(); y += 2.4; };
    cabecalho();
  };
  const total = (t, valor) => {
    cabe(9); pdf.setFillColor(...COR.gelo); pdf.rect(X, y, W, 8, "F"); y += 5.4;
    fonte("Archivo", "bold", 10, COR.marinho); pdf.text(t, X + 2, y); direita(fmt.dinheiro(valor), X + W - 2); y += 2.6;
  };
  const desconto = () => {
    if (Math.abs(m.ajuste || 0) < 0.01) return;
    cabe(8); linha(); y += 5.2; fonte("Archivo", "normal", 9.8, COR.texto); pdf.text(m.ajuste < 0 ? "Desconto do que já foi medido antes" : "Acerto de medições anteriores", X, y); direita(fmt.dinheiro(m.ajuste), X + W); y += 2.8;
  };

  if (m.etapas.length) {
    const colBarra = () => X + W - 72, colPct = () => X + W - 30;
    secao("Resumo por etapa", () => { pdf.text("Etapa", X, y); pdf.text("Medido até agora", colBarra(), y); direita("Nesta medição", X + W); }, 26);
    for (const e of m.etapas) {
      let ls = quebrar(e.descricao, W - 76, 9.8); if (cabe(ls.length * 4.3 + 4)) ls = quebrar(e.descricao, W - 76, 9.8);
      linha(); y += 5.2;
      fonte("Archivo", "normal", 9.8, COR.texto); pdf.text(ls, X, y);
      const b = colBarra();
      pdf.setFillColor(...COR.linha); pdf.rect(b, y - 2.3, 28, 2, "F");
      if (e.ate > 0) { pdf.setFillColor(...COR.azul); pdf.rect(b, y - 2.3, 28 * Math.min(1, e.ate / 100), 2, "F"); }
      if (e.antes > 0) { pdf.setFillColor(...COR.marinho); pdf.rect(b, y - 2.3, 28 * Math.min(1, e.antes / 100), 2, "F"); }
      fonte("Archivo", "normal", 9.3, COR.texto); direita(fmt.pct(e.ate), colPct() - 1);
      fonte("Archivo", e.valor ? "bold" : "normal", 9.8, e.valor ? COR.marinho : COR.suave); direita(e.valor ? fmt.dinheiro(e.valor) : "—", X + W);
      y += (ls.length - 1) * 4.3 + 2.8;
    }
    desconto(); total("Total desta medição", m.valor);
    y += 2.8;
    let lx = X; for (const [cor, t] of [[COR.marinho, "Medido antes"], [COR.azul, "Nesta medição"]]) { pdf.setFillColor(...cor); pdf.rect(lx, y - 0.4, 2, 2, "F"); fonte("Archivo", "normal", 8, COR.suave); pdf.text(t, lx + 3.2, y + 1.4); lx += 26; }
    y += 11;
  }

  if (m.itens.length) {
    secao("Serviços desta medição", () => { pdf.text("Serviço", X, y); direita("Avanço", X + W - 30); direita("Valor", X + W); }, 30);
    let etapa = null;
    for (const i of m.itens) {
      const h = () => quebrar(i.descricao, W - 58, 9.3); let ls = h(); const muda = i.etapa && i.etapa !== etapa;
      if (cabe(ls.length * 4.1 + 4 + (muda ? 7 : 0))) ls = h();
      if (muda) { etapa = i.etapa; linha(); y += 5.2; fonte("Archivo", "bold", 9.3, COR.azul); pdf.text(quebrar(etapa, W, 9.3, "bold")[0], X, y); y += 2.4; ls = h(); }
      linha(); y += 4.9;
      fonte("Archivo", "normal", 9.3, COR.texto); pdf.text(ls, X, y);
      direita(i.de > 0 ? `${fmt.pct(i.de)} a ${fmt.pct(i.ate)}` : `até ${fmt.pct(i.ate)}`, X + W - 30);
      fonte("Archivo", "bold", 9.3, COR.marinho); direita(fmt.dinheiro(i.valor), X + W);
      y += (ls.length - 1) * 4.1 + 2.8;
    }
    if (!m.etapas.length) { desconto(); total("Total desta medição", m.valor); }
  } else if (!m.etapas.length) {
    secao("Serviços desta medição", () => { pdf.text("Descrição", X, y); direita("Valor", X + W); }, 24);
    const ls = quebrar(m.desc || ordem, W - 36, 9.8); linha(); y += 5.2;
    fonte("Archivo", "normal", 9.8, COR.texto); pdf.text(ls, X, y); fonte("Archivo", "bold", 9.8, COR.marinho); direita(fmt.dinheiro(m.valor), X + W); y += (ls.length - 1) * 4.5 + 2.8;
    total("Total desta medição", m.valor);
  }

  // ---------- assinaturas, no pé da folha ----------
  cabecalho = null; if (y > FIM + 5 - ASSIN) novaPagina();
  const ay = 264, aw = (W - 10) / 2;
  [["Vieira & Silva", m.aprovada ? m.aprovador : ""], ["Cliente", ""]].forEach(([papel, n], i) => {
    const x = X + i * (aw + 10);
    pdf.setDrawColor(...COR.marinho); pdf.setLineWidth(0.3); pdf.line(x, ay, x + aw, ay);
    fonte("Archivo", "bold", 8.8, COR.marinho); pdf.text(papel, x, ay + 4.4);
    fonte("Archivo", "normal", 8.5, COR.suave); pdf.text(n ? quebrar(n, aw, 8.5)[0] : "Nome:", x, ay + 9); pdf.text("Data:", x, ay + 13.6);
  });

  // ---------- topo e rodapé ----------
  const n = pdf.internal.getNumberOfPages();
  for (let p = 1; p <= n; p++) {
    pdf.setPage(p);
    if (p > 1) {
      pdf.setFillColor(...COR.marinho); pdf.rect(0, 0, 210, 15, "F"); pdf.addImage(logo, "PNG", 14, 3, 19, 9);
      fonte("Archivo", "normal", 8.8, COR.claro); pdf.text(`${quebrar(obra.nome, 110, 8.8)[0]} · ${ordem} · ${data}`, 196, 9, { align: "right" });
    }
    if (n > 1) { fonte("Archivo", "normal", 8, COR.suave); pdf.text(`Página ${p} de ${n}`, 196.5, 290.5, { align: "right" }); }
  }
  return pdf;
}
