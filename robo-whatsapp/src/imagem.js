// Fotos do WhatsApp → mesmo padrão do CRM: JPEG de até 1600 px (data URL) + miniatura de 240 px.
export async function reduzirFoto(buffer) {
  const { default: sharp } = await import("sharp");
  let lado = 1600, q = 75, dados;
  do {
    const b = await sharp(buffer).rotate().resize(lado, lado, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: q }).toBuffer();
    dados = "data:image/jpeg;base64," + b.toString("base64");
    lado -= 300; q = Math.max(50, q - 8);
  } while (dados.length > 900000 && lado >= 600);
  const t = await sharp(buffer).rotate().resize(240, 240, { fit: "inside" }).flatten({ background: "#ffffff" }).jpeg({ quality: 60 }).toBuffer();
  return { dados, thumb: "data:image/jpeg;base64," + t.toString("base64") };
}
