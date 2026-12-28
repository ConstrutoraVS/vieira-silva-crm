// PDF do Relatório Diário de Obra, com a marca e o campo de assinaturas.
// Vai para o cliente: não mostra pedido de material, problema nem entrada e saída de equipamento.
// Recebe tudo pronto (obra, relatório e fotos) e só desenha: não lê o banco.
const COR = { marinho: [33, 33, 79], azul: [44, 116, 221], celeste: [143, 195, 255], claro: [212, 238, 255], trilho: [60, 63, 120], linha: [221, 229, 241], gelo: [244, 247, 252], texto: [40, 48, 78], suave: [93, 100, 128], aviso: [255, 205, 120], branco: [255, 255, 255] };
const SEMANA = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];
const FIM = 280, ASSIN = 34;   // fim da área útil e altura das assinaturas, em mm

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
export async function montarPdfRdo({ jsPDF, obra, r, fotos = [], fmt }) {
  const pdf = new jsPDF({ unit: "mm", format: "a4" });
  const [texto, negrito, titulo, logo] = await Promise.all([base64("marca/pdf-texto.ttf"), base64("marca/pdf-negrito.ttf"), base64("marca/pdf-titulo.ttf"), logoPng()]);
  for (const [arq, dados, nome, estilo] of [["t.ttf", texto, "Archivo", "normal"], ["n.ttf", negrito, "Archivo", "bold"], ["s.ttf", titulo, "Sora", "bold"]]) { pdf.addFileToVFS(arq, dados); pdf.addFont(arq, nome, estilo); }
  const fonte = (nome, estilo, tam, cor) => { pdf.setFont(nome, estilo); pdf.setFontSize(tam); pdf.setTextColor(...cor); };
  const quebrar = (t, w, tam, estilo = "normal", nome = "Archivo") => { pdf.setFont(nome, estilo); pdf.setFontSize(tam); return pdf.splitTextToSize(String(t), w); };
  const dia = new Date(r.data + "T12:00"), data = fmt.data(r.data), semana = SEMANA[dia.getDay()];
  const limpo = n => String(n || "").replace(/\s*\(WhatsApp\)\s*$/i, "");

  // A primeira página tem a faixa lateral; as seguintes usam a largura toda.
  let X = 74, W = 123, y = 21;
  const novaPagina = () => { pdf.addPage(); X = 14; W = 182; y = 27; };

  // ---------- faixa lateral ----------
  pdf.setFillColor(...COR.marinho); pdf.rect(0, 0, 62, 297, "F");
  pdf.addImage(logo, "PNG", 9, 14, 42, 19.9);
  fonte("Archivo", "normal", 8.5, COR.claro); pdf.text(semana[0].toUpperCase() + semana.slice(1), 9, 48);
  fonte("Sora", "bold", 18, COR.branco); pdf.text(data, 9, 55.5);
  let ly = 61;
  const aviso = r.status === "cancelado" ? "RDO CANCELADO" : r.status === "aprovado" ? "" : "Prévia, ainda não aprovada";
  if (aviso) { fonte("Archivo", "bold", 8.5, COR.aviso); pdf.text(aviso, 9, ly + 0.5); ly += 5; }
  const grupo = t => { ly += 7; fonte("Sora", "bold", 9, COR.celeste); pdf.text(t, 9, ly); ly += 6; };
  const alturaPar = (k, v) => Math.max(quebrar(k, v === "" ? 44 : 31, 9.3).length, 1) * 4 + 2;
  const par = (k, v) => {
    const estreito = String(v).length > 5, ks = quebrar(k, v === "" ? 44 : estreito ? 22 : 34, 9.3), vs = quebrar(v, estreito ? 24 : 12, 9.3, "bold");
    fonte("Archivo", "normal", 9.3, COR.branco); pdf.text(ks, 9, ly);
    fonte("Archivo", "bold", 9.3, COR.branco); pdf.text(vs, 53, ly, { align: "right" });
    ly += Math.max(ks.length, vs.length) * 4 + 1.6;
  };

  const inicio = obra.inicioPrev && new Date(obra.inicioPrev + "T12:00"), fim = obra.fimPrev && new Date(obra.fimPrev + "T12:00");
  const passou = inicio && fim ? Math.round((dia - inicio) / 864e5) + 1 : 0, total = passou > 0 ? Math.round((fim - inicio) / 864e5) + 1 : 0;
  if (total > 0) {
    grupo("Prazo da obra");
    fonte("Archivo", "bold", 9.3, COR.branco); pdf.text(`Dia ${passou} de ${total}`, 9, ly); ly += 2.6;
    pdf.setFillColor(...COR.trilho); pdf.rect(9, ly, 44, 2, "F"); pdf.setFillColor(...COR.azul); pdf.rect(9, ly, 44 * Math.min(1, passou / total), 2, "F"); ly += 4;
  }
  const c = r.clima || {};
  grupo("Tempo");
  for (const [k, v] of [["Manhã", c.manha], ["Tarde", c.tarde], ["Noite", c.noite], ["Trabalho", c.condicao && fmt.condicao(c.condicao)]]) if (v) par(k, v);
  par("Horas paradas", fmt.num(c.horasParadas || 0));

  // lista que não couber na faixa vai para a coluna principal
  const equipe = (r.maoDeObra || []).map(m => [`${m.funcao || "Não informado"}${m.empresa && !/^própria$/i.test(m.empresa) ? ` (${m.empresa})` : ""}`, String(m.qtd ?? "")]);
  const maquinas = (r.equipamentos || []).map(m => [m.nome || "Equipamento", String(m.qtd ?? 1)]);
  const pessoas = (r.maoDeObra || []).reduce((s, m) => s + (Number(m.qtd) || 0), 0), fora = [];
  const lista = (t, itens, reserva) => {
    if (!itens.length) return;
    if (ly + 13 + itens.reduce((s, i) => s + alturaPar(...i), 0) > 285 - reserva) { fora.push([t, itens]); return; }
    grupo(t); itens.forEach(i => par(...i));
  };
  const resp = obra.responsavel ? 18 : 0;
  lista(`Equipe${pessoas ? `, ${pessoas} ${pessoas === 1 ? "pessoa" : "pessoas"}` : ""}`, equipe, resp);
  lista("Equipamentos", maquinas, resp);
  if (obra.responsavel) { grupo("Responsável"); fonte("Archivo", "normal", 9.3, COR.branco); pdf.text(quebrar(obra.responsavel, 44, 9.3), 9, ly); }

  // ---------- título ----------
  fonte("Archivo", "normal", 8.5, COR.suave); pdf.text("Relatório diário de obra", X, 17.5);
  const nome = quebrar(obra.nome + (obra.demo ? " (demonstração, dados fictícios)" : ""), W, 17, "bold", "Sora");
  y = 25; fonte("Sora", "bold", 17, COR.marinho); pdf.text(nome, X, y); y += (nome.length - 1) * 6.9 + 5.6;
  const quem = quebrar([obra.cliente, obra.endereco].filter(Boolean).join(" · "), W, 10.5, "bold");
  if (quem[0]) { fonte("Archivo", "bold", 10.5, COR.azul); pdf.text(quem, X, y); y += quem.length * 4.6; }
  y += 8;

  // ---------- blocos ----------
  const cabe = h => { if (y + h > FIM) novaPagina(); };
  const secao = (t, minimo) => { cabe(minimo); fonte("Sora", "bold", 11.5, COR.marinho); pdf.text(t, X, y); y += 3.4; };
  const linha = () => { pdf.setDrawColor(...COR.linha); pdf.setLineWidth(0.2); pdf.line(X, y, X + W, y); };

  const atividades = (r.atividades || []).map(a => [a.descricao || "", [a.codigo && `Item ${a.codigo}`, a.qtd != null && a.qtd !== "" ? `${fmt.num(a.qtd)} ${a.unidade || ""}`.trim() + " no dia" : a.percentual != null && a.percentual !== "" ? `até ${fmt.pct(a.percentual)}` : "", a.obs].filter(Boolean).join(" · ")]);
  secao("Atividades do dia", 18);
  if (!atividades.length) { fonte("Archivo", "normal", 10, COR.suave); pdf.text("Nenhuma atividade informada.", X, y + 3); y += 6; }
  atividades.forEach(([t, det], i) => {
    const h = () => [quebrar(t, W - 10, 10), det ? quebrar(det, W - 10, 8.5) : []];
    let [a, b] = h(); if (y + a.length * 4.5 + b.length * 3.8 + 4 > FIM) { novaPagina(); [a, b] = h(); }
    linha(); y += 5.6;
    fonte("Sora", "bold", 10, COR.azul); pdf.text(String(i + 1), X + 1, y);
    fonte("Archivo", "normal", 10, COR.texto); pdf.text(a, X + 10, y); y += (a.length - 1) * 4.5;
    if (b.length) { y += 4.2; fonte("Archivo", "normal", 8.5, COR.suave); pdf.text(b, X + 10, y); y += (b.length - 1) * 3.8; }
    y += 3;
  });
  y += 7;

  const corridos = [...fora.map(([t, itens]) => [t, itens.map(([k, v]) => v ? `${k}: ${v}` : k).join(" · ")]),
    ["Impacto do tempo", c.impacto], ["Ocorrências", r.ocorrencias], ["Impedimentos", r.impedimentos], ["Observações", r.observacoes], ["Próximo dia", r.amanha]].filter(x => String(x[1] || "").trim());
  const alturaTexto = corridos.reduce((s, [, v]) => s + quebrar(v, W, 9.8).length * 4.5 + 12, 0);

  // ---------- fotos na primeira página, só se tudo couber junto ----------
  const foto = async (f, x, topo, w, h, linhas) => {
    try { pdf.addImage(await enquadrar(f.src, w, h), "JPEG", x, topo, w, h); } catch { pdf.setFillColor(...COR.gelo); pdf.rect(x, topo, w, h, "F"); }
    if (!f.legenda) return;
    const ls = quebrar(f.legenda, w, 8), corte = ls.slice(0, linhas);
    if (ls.length > linhas) corte[linhas - 1] = corte[linhas - 1].replace(/.{2}$/, "…");
    fonte("Archivo", "normal", 8, COR.suave); pdf.text(corte, x, topo + h + 3.6);
  };
  const ARRANJO = { 1: [1], 2: [2], 3: [1, 2], 4: [2, 2], 5: [2, 3], 6: [3, 3] }, IDEAL = { 1: 72, 2: 50, 3: 31 };
  let resto = fotos;
  const folga = FIM + 5 - ASSIN - y - alturaTexto - 5;
  if (pdf.internal.getNumberOfPages() === 1 && fotos.length) {
    // tenta todas; se não der, deixa as primeiras aqui e as outras em página própria
    for (const n of [Math.min(fotos.length, 6), 3, 2, 1].filter((n, i, l) => n <= fotos.length && l.indexOf(n) === i)) {
      if (fotos.length > 6 && n > 3) continue;
      const fila = ARRANJO[n], fixo = fila.length * 10 + 9, k = Math.min(1, (folga - fixo) / fila.reduce((s, q) => s + IDEAL[q], 0));
      if (k < 0.68) continue;
      secao(n < fotos.length ? "Fotos (continuam na próxima página)" : "Fotos", 10); y += 0.6;
      let i = 0;
      for (const q of fila) {
        const w = (W - (q - 1) * 3) / q, h = IDEAL[q] * k;
        for (let j = 0; j < q; j++, i++) await foto(fotos[i], X + j * (w + 3), y, w, h, 2);
        y += h + 10;
      }
      y += 5; resto = fotos.slice(n); break;
    }
  }

  // ---------- textos ----------
  for (const [t, v] of corridos) {
    secao(t, 16); y += 1.8;
    let ls = quebrar(v, W, 9.8);
    while (ls.length) {
      const n = Math.max(0, Math.floor((FIM - y) / 4.5)) + 1, agora = ls.slice(0, n);
      fonte("Archivo", "normal", 9.8, COR.texto); pdf.text(agora, X, y); y += agora.length * 4.5;
      ls = ls.slice(n);
      if (ls.length) { novaPagina(); ls = quebrar(ls.join(" "), W, 9.8); }
    }
    y += 6;
  }

  // ---------- assinaturas, no pé da folha ----------
  if (y > FIM + 5 - ASSIN) novaPagina();
  const ay = 264, aw = (W - 10) / 3;
  [["Encarregado da obra", limpo(r.autorNome)], ["Vieira & Silva", r.status === "aprovado" ? limpo(r.aprovadorNome) : ""], ["Cliente", ""]].forEach(([papel, quem], i) => {
    const x = X + i * (aw + 5);
    pdf.setDrawColor(...COR.marinho); pdf.setLineWidth(0.3); pdf.line(x, ay, x + aw, ay);
    fonte("Archivo", "bold", 8.8, COR.marinho); pdf.text(papel, x, ay + 4.4);
    fonte("Archivo", "normal", 8.5, COR.suave); pdf.text(quem ? quebrar(quem, aw, 8.5)[0] : "Nome:", x, ay + 9); pdf.text("Data:", x, ay + 13.6);
  });

  // ---------- demais fotos, em páginas próprias ----------
  if (resto.length) {
    novaPagina();
    secao(resto.length < fotos.length ? "Mais fotos do dia" : "Fotos do dia", 10); y += 1;
    for (let i = 0; i < resto.length; i += 2) {
      if (y + 58 > 284) novaPagina();
      for (const [j, f] of resto.slice(i, i + 2).entries()) await foto(f, X + j * 93, y, 89, 54, 1);
      y += 61.5;
    }
  }

  // ---------- topo e rodapé ----------
  const n = pdf.internal.getNumberOfPages();
  for (let p = 1; p <= n; p++) {
    pdf.setPage(p);
    if (p > 1) {
      pdf.setFillColor(...COR.marinho); pdf.rect(0, 0, 210, 15, "F"); pdf.addImage(logo, "PNG", 14, 3, 19, 9);
      fonte("Archivo", "normal", 8.8, COR.claro); pdf.text(`${quebrar(obra.nome, 120, 8.8)[0]} · ${data}`, 196, 9, { align: "right" });
    }
    if (n > 1) { fonte("Archivo", "normal", 8, COR.suave); pdf.text(`Página ${p} de ${n}`, 196.5, 290.5, { align: "right" }); }
  }
  return pdf;
}
