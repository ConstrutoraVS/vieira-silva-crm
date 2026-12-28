// O que os PDFs para o cliente (RDO e medição) têm em comum: cores, fontes e logo da marca.
export const COR = { marinho: [33, 33, 79], azul: [44, 116, 221], celeste: [143, 195, 255], claro: [212, 238, 255], trilho: [60, 63, 120], linha: [221, 229, 241], gelo: [244, 247, 252], texto: [40, 48, 78], suave: [93, 100, 128], aviso: [255, 205, 120], branco: [255, 255, 255] };

const base64 = async url => {
  const r = await fetch(url); if (!r.ok) throw new Error("Não foi possível carregar " + url);
  const b = new Uint8Array(await r.arrayBuffer()); let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(s);
};
export const imagem = src => new Promise((ok, erro) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => erro(new Error("imagem")); i.src = src; });
async function logoPng() {
  const i = await imagem("marca/logo-escuro.svg"), c = document.createElement("canvas");
  c.width = 842; c.height = 399; c.getContext("2d").drawImage(i, 0, 0, 842, 399);
  return c.toDataURL("image/png");
}
/** Abre o documento já com as fontes e o logo da marca. */
export async function abrirPdf(jsPDF) {
  const pdf = new jsPDF({ unit: "mm", format: "a4" });
  const [texto, negrito, titulo, logo] = await Promise.all([base64("marca/pdf-texto.ttf"), base64("marca/pdf-negrito.ttf"), base64("marca/pdf-titulo.ttf"), logoPng()]);
  for (const [arq, dados, nome, estilo] of [["t.ttf", texto, "Archivo", "normal"], ["n.ttf", negrito, "Archivo", "bold"], ["s.ttf", titulo, "Sora", "bold"]]) { pdf.addFileToVFS(arq, dados); pdf.addFont(arq, nome, estilo); }
  const fonte = (nome, estilo, tam, cor) => { pdf.setFont(nome, estilo); pdf.setFontSize(tam); pdf.setTextColor(...cor); };
  const quebrar = (t, w, tam, estilo = "normal", nome = "Archivo") => { pdf.setFont(nome, estilo); pdf.setFontSize(tam); return pdf.splitTextToSize(String(t), w); };
  return { pdf, logo, fonte, quebrar };
}
