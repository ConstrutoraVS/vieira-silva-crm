// Utilitários sem dependências externas (datas no fuso de Recife, telefones, textos).

export const FUSO = "America/Recife";

/** Data AAAA-MM-DD no fuso de Recife. */
export function dataLocal(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: FUSO, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
/** Hora (0-23) e dia da semana (0 = domingo) no fuso de Recife. */
export function horaLocal(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: FUSO, hour: "numeric", hourCycle: "h23", weekday: "short" })
    .formatToParts(d).map(x => [x.type, x.value]));
  return { hora: Number(p.hour), diaSemana: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) };
}
export const fmtData = iso => { const [y, m, d] = String(iso || "").split("-"); return d ? `${d}/${m}/${y}` : "—"; };
export const somaDias = (iso, n) => { const [y, m, d] = iso.split("-").map(Number); const t = new Date(Date.UTC(y, m - 1, d + n)); return t.toISOString().slice(0, 10); };

/**
 * Telefone no formato da Meta (só dígitos, com 55). Celulares do Brasil ficam com o 9:
 * o WhatsApp às vezes manda 12 dígitos (55 + DDD + 8), sem o nono dígito.
 */
export function normalizarTelefone(t) {
  let s = String(t || "").replace(/\D/g, "");
  if (s.length === 10 || s.length === 11) s = "55" + s;
  if (s.length === 12 && s.startsWith("55") && /[6-9]/.test(s[4])) s = s.slice(0, 4) + "9" + s.slice(4);
  return s;
}
export const telefoneLegivel = t => { const s = normalizarTelefone(t); return s.length === 13 ? `(${s.slice(2, 4)}) ${s.slice(4, 9)}-${s.slice(9)}` : s; };

export const semAcento = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

/** Parâmetro de modelo da Meta: sem quebra de linha, tabulação nem 4+ espaços seguidos. */
export const paramModelo = (s, max = 200) => String(s ?? "").replace(/[\n\t]+/g, " · ").replace(/ {2,}/g, " ").trim().slice(0, max) || "—";

export const CLIMA = ["Bom", "Nublado", "Chuva fraca", "Chuva forte", "Impraticável"];

export const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;

/** Texto que a IA às vezes escreve no lugar de deixar vazio ("Não informado", "Nenhuma ocorrência informada."). */
export const semInfo = t => {
  const x = semAcento(String(t || "")).replace(/[.!]+$/, "").trim();
  return !x || /^(nao (foi )?informad|nenhum(a)? (informac|ocorrenc|impediment|observac|pedido|material)|sem informac|nada informad|n\/a$|-$)/.test(x);
};
export const limpo = t => (semInfo(t) ? "" : String(t).trim());
