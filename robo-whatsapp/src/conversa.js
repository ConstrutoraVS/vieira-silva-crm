// Conversa do robô: o que fazer com cada mensagem recebida.
// Tudo que fala com o mundo de fora vem em `deps`, para os testes poderem simular:
//   deps = { db, wa, ia, voz, foto, agora, log }
import crypto from "node:crypto";
import { dataLocal, horaLocal, fmtData, semAcento, paramModelo, somaDias, telefoneLegivel } from "./util.js";
import { proximaPergunta, textoPergunta, perguntaAntesDeEncerrar, faltando } from "./perguntas.js";
import { conteudoRdo, rdoParaCampos, textoRdo, textoConfirmacao, resumoCurto, textoResumoDia, ROBO_UID } from "./rdo.js";

export const HORA_CHAMADO = 15;
const JANELA_MS = 23.5 * 3600e3;          // janela de atendimento da Meta (24 h) com folga
const REPETIR_APOS_MS = 45e3;             // não repete a mesma pergunta em menos de 45 s (várias fotos seguidas)
const CORRECAO_VALIDA_MS = 2 * 3600e3;

export const MODELOS = {
  // Textos de serviço (registro do diário), para a Meta classificar como Utilidade, que é bem mais barato que Marketing.
  chamado: "rdo_registro_diario", lembrete: "rdo_lembrete", pronto: "rdo_pronto", pendentes: "rdo_registros_pendentes", resumo: "rdo_fechamento_dia",
  boasVindas: "rdo_boas_vindas", boasVindasGestor: "rdo_boas_vindas_gestor"
};

/** Nome do assistente nas conversas. */
export const ASSISTENTE = process.env.ROBO_NOME || "Vini";

/** Para onde enviar: o número exatamente como o WhatsApp mandou (alguns celulares antigos vêm sem o 9). */
const dest = c => c.waId || c.id;
const ehGestor = c => c && ["gestor", "ambos"].includes(c.papel);
const ehEncarregado = c => c && ["encarregado", "ambos"].includes(c.papel);
export const janelaAberta = (c, agora) => !!c?.ultimaEntradaEm && agora - new Date(c.ultimaEntradaEm) < JANELA_MS;
const primeiroNome = n => String(n || "").trim().split(/\s+/)[0] || "";
const horaHHMM = (iso) => new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Recife", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

// ---------------------------------------------------------------------
// Falar com as pessoas
// ---------------------------------------------------------------------
async function audioDaPergunta(deps, texto) {
  const hash = crypto.createHash("sha1").update((process.env.ROBO_VOZ || "padrao") + "|" + texto).digest("hex");
  const c = await deps.db.audioCache(hash);
  if (c && deps.agora() - new Date(c.em) < 25 * 86400e3) return c.midiaId;
  const midiaId = await deps.wa.subirAudio(await deps.voz.falar(texto));
  await deps.db.salvarAudioCache(hash, { midiaId, texto, em: deps.agora().toISOString() });
  return midiaId;
}

/** Fala com o encarregado no formato dele (áudio, texto ou os dois). Áudio que falhar vira texto. */
async function dizer(deps, contato, texto) {
  const fmt = contato.formato || "audio";
  if (fmt !== "texto") {
    try { await deps.wa.audio(dest(contato), await audioDaPergunta(deps, texto)); }
    catch (e) { deps.log?.("falha no áudio, mandando texto", e.message); await deps.wa.texto(dest(contato), texto); return; }
  }
  if (fmt !== "audio") await deps.wa.texto(dest(contato), texto);
}

async function gestores(deps, obraId) {
  return (await deps.db.contatos()).filter(c => ehGestor(c) && (!(c.obrasGestor || []).length || c.obrasGestor.includes(obraId)));
}

const msgRobo = (texto, agora) => ({ deRobo: true, tipo: "texto", texto, em: agora.toISOString(), hora: horaHHMM(agora) });

// ---------------------------------------------------------------------
// Entrada
// ---------------------------------------------------------------------
export async function processarMensagem(msg, deps) {
  const agora = deps.agora();
  const contato = await deps.db.contato(msg.de);
  if (!contato || contato.ativo === false) return desconhecido(msg, deps);
  const estavaAberta = janelaAberta(contato, agora);
  await deps.db.atualizarContato(contato.id, { ultimaEntradaEm: agora.toISOString(), waId: msg.de });
  Object.assign(contato, { ultimaEntradaEm: agora.toISOString(), waId: msg.de, janelaEstavaAberta: estavaAberta });
  deps.wa.marcarLida?.(msg.wamid);

  const payload = msg.payload || "";
  if (payload.startsWith("g:") && ehGestor(contato)) return mensagemGestor(msg, contato, deps);
  if (payload.startsWith("e:") && ehEncarregado(contato)) return mensagemEncarregado(msg, contato, deps);
  if (contato.papel === "ambos") {
    const hoje = dataLocal(agora);
    // Quem é encarregado e gestor ao mesmo tempo: foto, áudio e "diário"/"rdo" vão para o diário de obra;
    // o resto (resumo, ok, perguntas) vai para o lado de gestor, a não ser que já esteja fazendo o diário hoje.
    const ativo = contato.obraAtiva?.data === hoje || (contato.escolhendoObra?.data === hoje);
    if (/^\s*(diario|rdo|fazer (o )?(diario|rdo)|comecar)\b/.test(semAcento(msg.texto)) && msg.tipo === "texto") {
      const obras = await obrasDoEncarregado(contato, deps);
      const obra = obras.length === 1 ? obras[0] : obras.find(o => o.id === contato.obraAtiva?.obraId);
      return mensagemEncarregado(obra ? { ...msg, payload: `e:comecar:${obra.id}` } : msg, contato, deps);
    }
    const doDiario = ["imagem", "audio", "video", "documento"].includes(msg.tipo) && !g_corrigindo(contato, agora);
    return ativo || doDiario ? mensagemEncarregado(msg, contato, deps) : mensagemGestor(msg, contato, deps);
  }
  return ehGestor(contato) ? mensagemGestor(msg, contato, deps) : mensagemEncarregado(msg, contato, deps);
}

async function desconhecido(msg, deps) {
  const primeiraVez = await deps.db.registrarDesconhecido(msg.de, { nomePerfil: msg.nomePerfil || "", ultimaMensagem: (msg.texto || `[${msg.tipo}]`).slice(0, 300) });
  if (primeiraVez) await deps.wa.texto(msg.de, `Olá! Eu sou o ${ASSISTENTE}, assistente virtual do Diário de Obra da Construtora Vieira & Silva. Seu número ainda não está cadastrado. Fale com o Gustavo para liberar o acesso.`);
}

/** Texto da mensagem: áudio vira transcrição. */
async function textoDe(msg, deps, caminhoAudio) {
  if (msg.tipo !== "audio") return msg.texto || "";
  const { buffer } = await deps.wa.baixar(msg.midiaId);
  return deps.voz.transcrever(buffer, { caminho: caminhoAudio });
}

// ---------------------------------------------------------------------
// Encarregado
// ---------------------------------------------------------------------
async function obrasDoEncarregado(contato, deps) {
  const out = [];
  for (const id of contato.obras || []) {
    const o = await deps.db.obra(id);
    if (o && !["concluida", "paralisada"].includes(o.situacao)) out.push({ id, nome: o.nome || id });
  }
  return out;
}

function escolherObra(texto, obras) {
  const t = semAcento(texto);
  const n = parseInt(t, 10);
  if (n >= 1 && n <= obras.length && /^\s*\d+\s*$/.test(t)) return obras[n - 1];
  return obras.find(o => t.includes(semAcento(o.nome))) || obras.find(o => semAcento(o.nome).split(/\s+/).some(p => p.length > 3 && t.includes(p))) || null;
}

const textoEscolha = (obras, nome) => `${nome ? nome + ", isso" : "Isso"} é de qual obra?\n${obras.map((o, i) => `${i + 1}. ${o.nome}`).join("\n")}\nResponda com o número ou o nome da obra.`;

async function mensagemEncarregado(msg, contato, deps) {
  const agora = deps.agora(), hoje = dataLocal(agora);
  const obras = await obrasDoEncarregado(contato, deps);
  if (!obras.length) { await deps.wa.texto(dest(contato), "Seu número não está ligado a nenhuma obra em andamento. Fale com o Gustavo."); return; }

  let obraId = obras.length === 1 ? obras[0].id : (contato.obraAtiva?.data === hoje ? contato.obraAtiva.obraId : null);
  const [, acao, obraPayload] = (msg.payload || "").split(":");
  if (acao === "comecar" && obras.some(o => o.id === obraPayload)) obraId = obraPayload;
  if (/^\s*trocar( de)? obra\b/.test(semAcento(msg.texto)) && obras.length > 1) {
    await deps.db.atualizarContato(contato.id, { obraAtiva: null, escolhendoObra: { data: hoje, pendentes: [] } });
    await deps.wa.texto(dest(contato), textoEscolha(obras)); return;
  }

  // Várias obras e ainda não sabe de qual é: guarda a mensagem e pergunta.
  if (!obraId) {
    const esc = contato.escolhendoObra?.data === hoje ? contato.escolhendoObra : { data: hoje, pendentes: [] };
    const texto = msg.tipo === "texto" ? msg.texto : "";
    const escolhida = esc.perguntou && texto ? escolherObra(texto, obras) : null;
    if (!escolhida) {
      esc.pendentes = [...(esc.pendentes || []), msg].slice(-30);
      const perguntar = !esc.perguntou || agora - new Date(esc.perguntouEm) > REPETIR_APOS_MS;
      if (perguntar) { esc.perguntou = true; esc.perguntouEm = agora.toISOString(); }
      await deps.db.atualizarContato(contato.id, { escolhendoObra: esc });
      if (perguntar) await deps.wa.texto(dest(contato), textoEscolha(obras, primeiroNome(contato.nome)));
      return;
    }
    obraId = escolhida.id;
    await deps.db.atualizarContato(contato.id, { obraAtiva: { data: hoje, obraId }, escolhendoObra: null });
    contato.obraAtiva = { data: hoje, obraId };
    await deps.wa.texto(dest(contato), `Certo, ${escolhida.nome}. Se mudar de obra, mande "trocar obra".`);
    const pend = esc.pendentes || [];
    for (let i = 0; i < pend.length; i++) await registrarNoDia(pend[i], contato, obras.find(o => o.id === obraId), deps, { avaliar: i === pend.length - 1 });
    if (pend.length) return;
    await avaliarDia(hoje, obraId, contato, obras.find(o => o.id === obraId), deps, {});
    return;
  } else if (obras.length > 1 && contato.obraAtiva?.obraId !== obraId) {
    await deps.db.atualizarContato(contato.id, { obraAtiva: { data: hoje, obraId } });
  }

  const obra = obras.find(o => o.id === obraId);
  if (acao === "oi") {
    await dizer(deps, contato, `Oi, ${primeiroNome(contato.nome)}! Tudo certo, estamos conectados. Às ${HORA_CHAMADO} horas eu te chamo pra gente fazer o diário de obra. Se quiser, pode ir me mandando fotos e áudios durante o dia.`);
    return;
  }
  if (acao === "comecar") {
    await deps.db.mudarDia(hoje, obraId, d => ({ ...novoDia(contato, obra, d), modo: "coletando" }));
    return avaliarDia(hoje, obraId, contato, obra, deps, { comecar: true });
  }
  return registrarNoDia(msg, contato, obra, deps, { avaliar: true });
}

function novoDia(contato, obra, d) {
  return d || { obraNome: obra.nome, telefone: contato.id, encarregado: contato.nome || "", modo: "aguardando", status: "aberto",
    mensagens: [], fotos: [], campos: {}, tentativas: {}, versao: 0, camposVersao: -1 };
}

/** Guarda a mensagem no dia da obra (fotos já vão para o CRM) e decide a próxima fala. */
async function registrarNoDia(msg, contato, obra, deps, { avaliar }) {
  const agora = deps.agora(), hoje = dataLocal(new Date(msg.em || agora));
  const entrada = { wamid: msg.wamid, tipo: msg.tipo, em: msg.em || agora.toISOString(), hora: horaHHMM(msg.em || agora), texto: "" };
  let foto = null;
  if (msg.tipo === "imagem") {
    const { buffer } = await deps.wa.baixar(msg.midiaId);
    const red = await deps.foto(buffer);
    const meta = await deps.db.salvarArquivo(obra.id, { ...red, nome: `whatsapp-${hoje}-${String(msg.wamid).slice(-8)}.jpg`, tipo: "image/jpeg",
      contexto: { tipo: "rdo", id: hoje }, autorNome: `${contato.nome || contato.id} (WhatsApp)` });
    foto = { ...meta, legenda: msg.texto || "" };
    entrada.texto = msg.texto ? `[foto] ${msg.texto}` : "[foto]";
  } else if (msg.tipo === "audio" || msg.tipo === "texto" || msg.tipo === "botao") {
    try { entrada.texto = await textoDe(msg, deps, `robo-audios/${hoje}/${obra.id}/${msg.wamid}.ogg`); }
    catch (e) { deps.log?.("transcrição falhou", e.message); entrada.texto = "[áudio não entendido]"; entrada.falhou = true; }
  } else if (msg.tipo === "video") {
    await deps.wa.texto(dest(contato), "Vídeo eu ainda não consigo guardar. Manda foto, por favor 📷"); return;
  } else if (msg.tipo === "documento") {
    entrada.texto = `[documento: ${msg.nomeArquivo || "arquivo"}] ${msg.texto || ""}`.trim();
  } else return;

  const dia = await deps.db.mudarDia(hoje, obra.id, d => {
    d = novoDia(contato, obra, d);
    if (d.mensagens.some(m => m.wamid === msg.wamid)) return null;
    const hr = horaLocal(agora).hora;
    return { ...d, modo: d.modo === "aguardando" && hr >= HORA_CHAMADO ? "coletando" : d.modo,
      mensagens: [...d.mensagens, entrada], fotos: foto ? [...d.fotos, foto] : d.fotos, versao: (d.versao || 0) + 1 };
  });
  if (!dia) return;   // mensagem repetida
  if (entrada.falhou) await deps.wa.texto(dest(contato), "Não consegui ouvir esse áudio direito. Pode mandar de novo, ou escrever?");
  if (avaliar) await avaliarDia(hoje, obra.id, contato, obra, deps, { versaoVista: dia.versao, novaFoto: !!foto });
}

const equipDaObra = async (obraId, deps) => (await deps.db.equipamentos()).filter(e => e.local === obraId);
const conteudoDoDia = async (campos, fotos, obraId, data, deps) => conteudoRdo(campos, fotos, { lista: await deps.db.equipamentos(), obraId, data });

/** Releitura do dia pela IA e próxima pergunta (ou fechamento do RDO). */
async function avaliarDia(data, obraId, contato, obra, deps, { versaoVista = null, comecar = false, novaFoto = false } = {}) {
  let dia = await deps.db.dia(data, obraId);
  if (!dia) dia = await deps.db.mudarDia(data, obraId, d => novoDia(contato, obra, d));
  if (versaoVista != null && dia.versao !== versaoVista) return;   // chegou mensagem mais nova; ela é que responde

  // Só chama a IA quando chegou texto/áudio novo (foto não muda os campos).
  const precisaIA = dia.camposVersao !== dia.versao && (!novaFoto || dia.mensagens.slice(-1)[0]?.texto !== "[foto]");
  let campos = dia.campos || {};
  if (precisaIA && dia.mensagens.some(m => !m.deRobo && m.texto && m.texto !== "[foto]")) {
    campos = await deps.ia.extrair({ equipamentos: await equipDaObra(obraId, deps), obraNome: obra.nome, encarregado: contato.nome || "", mensagens: dia.mensagens });
    const ok = await deps.db.mudarDia(data, obraId, d => (d && d.versao === dia.versao ? { ...d, campos, camposVersao: d.versao } : null));
    if (!ok) return;   // chegou mensagem nova enquanto a IA lia
  }
  dia = { ...dia, campos };

  if (dia.status === "concluido") return atualizarRdoConcluido(data, obra, contato, dia, deps);
  if (dia.status === "fechando") return;

  const hr = horaLocal(deps.agora()).hora;
  const coletando = comecar || dia.modo === "coletando" || hr >= HORA_CHAMADO;
  if (!coletando) {
    // Antes das 15 h só confirma o recebimento, uma vez.
    if (!dia.avisouAnotado) {
      await deps.db.mudarDia(data, obraId, d => ({ ...d, avisouAnotado: true }));
      await deps.wa.texto(dest(contato), `Anotado ✅ Vou guardando tudo da ${obra.nome}. Às ${HORA_CHAMADO}h te chamo pra fechar o RDO.`);
    }
    return;
  }

  const prox = campos.encerrar ? perguntaAntesDeEncerrar(campos, dia.tentativas) : proximaPergunta(campos, (dia.fotos || []).length, dia.tentativas);
  if (!prox) return fecharRdo(data, obra, contato, dia, deps);

  const agora = deps.agora();
  if (dia.perguntaAtual === prox.id && dia.perguntaEm && agora - new Date(dia.perguntaEm) < REPETIR_APOS_MS && !comecar) return;
  const pergunta = textoPergunta(prox, prox.id === "equipamentos" ? await equipDaObra(obraId, deps) : []);
  const primeira = !Object.keys(dia.tentativas || {}).length;
  const repetindo = dia.perguntaAtual === prox.id;
  const texto = primeira ? `E aí, ${primeiroNome(contato.nome) || "tudo bem"}! Aqui é o ${ASSISTENTE}. Bora fechar o diário de hoje da ${obra.nome}. ${pergunta}` : repetindo ? `Só pra confirmar: ${pergunta.charAt(0).toLowerCase()}${pergunta.slice(1)}` : pergunta;
  await deps.db.mudarDia(data, obraId, d => ({ ...d, modo: "coletando", perguntaAtual: prox.id, perguntaEm: agora.toISOString(),
    tentativas: { ...(d.tentativas || {}), [prox.id]: ((d.tentativas || {})[prox.id] || 0) + 1 }, mensagens: [...d.mensagens, msgRobo(texto, agora)] }));
  await dizer(deps, contato, texto);
}

async function fecharRdo(data, obra, contato, dia, deps) {
  // Só um processamento fecha o RDO (várias mensagens podem chegar juntas).
  const vez = await deps.db.mudarDia(data, obra.id, d => (d && d.status === "aberto" ? { ...d, status: "fechando" } : null));
  if (!vez) return;
  const conteudo = await conteudoDoDia(dia.campos, dia.fotos, obra.id, data, deps);
  const autor = `${contato.nome || contato.id} (WhatsApp)`;
  let res;
  try { res = await deps.db.gravarRdoRobo(obra.id, data, conteudo, autor); }
  catch (e) { await deps.db.mudarDia(data, obra.id, d => ({ ...d, status: "aberto" })); throw e; }
  const faltou = faltando(dia.campos, (dia.fotos || []).length);
  await deps.db.mudarDia(data, obra.id, d => ({ ...d, status: "concluido", concluidoEm: deps.agora().toISOString(), faltou, resultado: res.acao }));
  if (res.acao === "bloqueado") {
    await deps.wa.texto(dest(contato), `Recebi tudo da ${obra.nome} ✅ O RDO de hoje já tinha sido ${res.status === "aprovado" ? "aprovado" : "mexido"} no sistema, então avisei o Gustavo pra conferir.`);
    for (const g of await gestores(deps, obra.id)) if (janelaAberta(g, deps.agora()))
      await deps.wa.texto(dest(g), `ℹ️ ${contato.nome} mandou informações do RDO da ${obra.nome} de ${fmtData(data)}, mas o RDO já estava ${res.status === "aprovado" ? "aprovado" : "editado no CRM"}. As mensagens ficaram guardadas no robô; confira no CRM.`);
    return;
  }
  await dizer(deps, contato, `Pronto, ${primeiroNome(contato.nome)}! RDO de hoje enviado. Obrigado!`);
  if ((contato.formato || "audio") === "audio") await deps.wa.texto(dest(contato), textoConfirmacao(conteudo, obra.nome));
  await notificarGestores(obra, data, conteudo, autor, faltou, deps);
  await proximaObraDoDia(contato, data, deps);
}

/** Mensagem que chega depois do RDO fechado: atualiza o RDO e avisa só quem está com a conversa aberta. */
async function atualizarRdoConcluido(data, obra, contato, dia, deps) {
  const conteudo = await conteudoDoDia(dia.campos, dia.fotos, obra.id, data, deps);
  const autor = `${contato.nome || contato.id} (WhatsApp)`;
  const res = await deps.db.gravarRdoRobo(obra.id, data, conteudo, autor);
  if (res.acao === "bloqueado") { await deps.wa.texto(dest(contato), `Anotei ✅ O RDO de hoje da ${obra.nome} já foi ${res.status === "aprovado" ? "aprovado" : "conferido"}; vou avisar o Gustavo.`); }
  else await deps.wa.texto(dest(contato), `Atualizei o RDO de hoje da ${obra.nome} ✅`);
  for (const g of await gestores(deps, obra.id)) if (janelaAberta(g, deps.agora()))
    await deps.wa.texto(dest(g), `✏️ ${contato.nome} complementou o RDO da ${obra.nome} de ${fmtData(data)}${res.acao === "bloqueado" ? " (o RDO já estava aprovado/editado; confira no CRM)" : ""}.`);
}

/** Encarregado com mais de uma obra: depois de fechar uma, chama a próxima pendente. */
async function proximaObraDoDia(contato, data, deps) {
  const obras = await obrasDoEncarregado(contato, deps);
  if (obras.length < 2) return;
  for (const o of obras) {
    const d = await deps.db.dia(data, o.id);
    if (d?.status === "concluido") continue;
    if (d?.encarregado && d.telefone !== contato.id) continue;   // outro encarregado cuida dessa
    await deps.db.atualizarContato(contato.id, { obraAtiva: { data, obraId: o.id } });
    await deps.db.mudarDia(data, o.id, x => ({ ...novoDia(contato, o, x), modo: "coletando" }));
    await deps.wa.texto(dest(contato), `Agora vamos para a obra *${o.nome}*. Se hoje não teve nada lá, responda "sem serviço".`);
    return avaliarDia(data, o.id, { ...contato, obraAtiva: { data, obraId: o.id } }, o, deps, { comecar: true });
  }
}

// ---------------------------------------------------------------------
// Gestor
// ---------------------------------------------------------------------
async function notificarGestores(obra, data, conteudo, autor, faltou, deps) {
  for (const g of await gestores(deps, obra.id)) {
    const id = `${obra.id}:${data}`;
    if (janelaAberta(g, deps.agora())) {
      await deps.wa.botoes(dest(g), textoRdo(conteudo, { obraNome: obra.nome, data, autor, faltou }),
        [{ id: `g:aprovar:${id}`, titulo: "Aprovar" }, { id: `g:corrigir:${id}`, titulo: "Corrigir" }]);
    } else {
      await deps.wa.modelo(dest(g), MODELOS.pronto, [paramModelo(obra.nome, 60), fmtData(data), paramModelo(autor, 60), paramModelo(resumoCurto(conteudo), 300)],
        [`g:ver:${id}`, `g:aprovar:${id}`, `g:corrigir:${id}`]);
    }
    await deps.db.atualizarContato(g.id, { ultimoRdo: { obraId: obra.id, data, em: deps.agora().toISOString() } });
  }
}

async function mostrarRdo(g, obraId, data, deps, prefixo = "") {
  const r = await deps.db.rdo(obraId, data), o = await deps.db.obra(obraId);
  if (!r) { await deps.wa.texto(dest(g), "Não achei esse RDO."); return; }
  const corpo = prefixo + textoRdo(r, { obraNome: o?.nome || obraId, data, autor: r.autorNome });
  if (r.status === "enviado") await deps.wa.botoes(dest(g), corpo, [{ id: `g:aprovar:${obraId}:${data}`, titulo: "Aprovar" }, { id: `g:corrigir:${obraId}:${data}`, titulo: "Corrigir" }]);
  else await deps.wa.texto(dest(g), corpo + `\n\nSituação: ${r.status}`);
}

async function aprovar(g, obraId, data, deps) {
  const res = await deps.db.aprovarRdo(obraId, data, { uid: g.uid || ROBO_UID, nome: `${g.nome || g.id} (WhatsApp)` });
  const o = await deps.db.obra(obraId), nome = o?.nome || obraId;
  const resp = res.ok ? `✅ RDO da ${nome} de ${fmtData(data)} aprovado.`
    : res.motivo === "ja_aprovado" ? `Esse RDO já estava aprovado${res.por ? ` por ${res.por}` : ""}.`
    : res.motivo === "tarefas" ? `Esse RDO tem tarefas da EAP vinculadas. Aprove pelo CRM, para a produção entrar nas tarefas: construtoravs.net.br`
    : res.motivo === "nao_existe" ? "Não achei esse RDO." : `Não dá para aprovar: o RDO está "${res.status}".`;
  await deps.wa.texto(dest(g), resp);
}

const g_corrigindo = (c, agora) => c.corrigindo && agora - new Date(c.corrigindo.em) < CORRECAO_VALIDA_MS;
const ehOk = t => /^(ok|okay|blz|beleza|aprovad[oa]|aprova|aprovar|pode aprovar|sim|👍|✅)[\s!.]*$/i.test(String(t || "").trim());

async function mensagemGestor(msg, g, deps) {
  const agora = deps.agora(), hoje = dataLocal(agora);
  const [, acao, a, b] = (msg.payload || "").split(":");
  if (acao === "ver") return mostrarRdo(g, a, b, deps);
  if (acao === "aprovar") return aprovar(g, a, b, deps);
  if (acao === "corrigir") {
    await deps.db.atualizarContato(g.id, { corrigindo: { obraId: a, data: b, em: agora.toISOString() } });
    await deps.wa.texto(dest(g), "Pode mandar o que precisa corrigir, por texto ou áudio. Ex.: \"eram 6 serventes, não 4\".");
    return;
  }
  if (acao === "resumo") return enviarResumoTexto(g, a || hoje, deps);
  if (acao === "oi") {
    await deps.wa.texto(dest(g), `Oi, ${primeiroNome(g.nome)}! Tudo certo. Quando um RDO ficar pronto eu te mando aqui pra aprovar, e às 17h chega o resumo do dia. Pode me perguntar sobre as obras quando quiser, ou mandar *resumo*.`);
    return;
  }

  let texto;
  try { texto = await textoDe(msg, deps, `robo-audios/${hoje}/gestor/${msg.wamid}.ogg`); }
  catch { await deps.wa.texto(dest(g), "Não consegui ouvir esse áudio. Pode escrever?"); return; }
  if (!texto.trim()) return;

  if (g.corrigindo && agora - new Date(g.corrigindo.em) < CORRECAO_VALIDA_MS) {
    const { obraId, data } = g.corrigindo;
    const r = await deps.db.rdo(obraId, data);
    if (!r) { await deps.wa.texto(dest(g), "Não achei o RDO para corrigir."); return; }
    const novos = await deps.ia.corrigir({ rdo: rdoParaCampos(r), correcao: texto });
    const conteudo = await conteudoDoDia(novos, r.fotos || [], obraId, data, deps);
    // a correção não falou de equipamento: mantém a lista como estava no RDO
    if (JSON.stringify(conteudo.equipMov) === JSON.stringify(r.equipMov || [])) conteudo.equipamentos = r.equipamentos || [];
    conteudo.atividades = [...(r.atividades || []).filter(x => x.itemId), ...conteudo.atividades];
    try { await deps.db.corrigirRdo(obraId, data, conteudo, { uid: g.uid || ROBO_UID, nome: `${g.nome || g.id} (WhatsApp)` }); }
    catch (e) { await deps.wa.texto(dest(g), e.message); return; }
    await deps.db.atualizarContato(g.id, { corrigindo: null, ultimoRdo: { obraId, data, em: agora.toISOString() } });
    return mostrarRdo(g, obraId, data, deps, "✏️ Corrigido:\n\n");
  }
  if (ehOk(texto) && g.ultimoRdo && agora - new Date(g.ultimoRdo.em) < 12 * 3600e3) return aprovar(g, g.ultimoRdo.obraId, g.ultimoRdo.data, deps);
  if (/^\s*resumo\b/i.test(texto)) return enviarResumoTexto(g, hoje, deps);
  if (/^(oi|ola|opa|e ai|bom dia|boa tarde|boa noite|tudo bem)[\s!?.,]*$/.test(semAcento(texto))) {
    await deps.wa.texto(dest(g), `Oi, ${primeiroNome(g.nome)}! Aqui é o ${ASSISTENTE}. Mande *resumo* para ver o dia, ou pergunte sobre os diários (ex.: "o que a Ita Vilela pediu essa semana?").${ehEncarregado(g) ? " Para fazer o diário de obra de hoje, mande *diário* ou um áudio." : ""}`);
    return;
  }

  // Pergunta livre: responde com base nos RDOs das últimas duas semanas.
  const obrasIds = [...new Set((await deps.db.contatos()).flatMap(c => c.obras || []))];
  const rdos = (await deps.db.rdosDesde(obrasIds, somaDias(hoje, -14))).filter(r => r.status !== "cancelado").map(r => ({
    obra: r.obraId, data: r.data, situacao: r.status, efetivo: r.maoDeObra, clima: r.clima, atividades: (r.atividades || []).map(x => x.descricao),
    equipamentos: r.equipamentos, mudancasEquipamentos: r.equipMov, materiais: r.materiais, amanha: r.amanha, ocorrencias: r.ocorrencias, impedimentos: r.impedimentos, observacoes: r.observacoes, fotos: (r.fotos || []).length
  }));
  const nomes = {};
  for (const id of obrasIds) nomes[id] = (await deps.db.obra(id))?.nome || id;
  const resposta = await deps.ia.responder({ pergunta: texto, rdos: rdos.map(r => ({ ...r, obra: nomes[r.obra] })), hoje: fmtData(hoje) });
  await deps.wa.texto(dest(g), resposta || "Não encontrei nada sobre isso nos RDOs.");
}

// ---------------------------------------------------------------------
// Horários (15 h, 16 h, 17 h)
// ---------------------------------------------------------------------
async function diaUtil(deps) {
  const cfg = await deps.db.config(), agora = deps.agora();
  const hoje = dataLocal(agora), { diaSemana } = horaLocal(agora);
  if (cfg.ativo === false || !(cfg.diasSemana || []).includes(diaSemana) || (cfg.feriados || []).includes(hoje)) return null;
  return hoje;
}

/** Para cada encarregado: a primeira obra dele que ainda não tem RDO fechado hoje. */
async function pendentesDoDia(hoje, deps) {
  const out = [];
  for (const c of (await deps.db.contatos()).filter(ehEncarregado)) {
    const obras = await obrasDoEncarregado(c, deps);
    const pend = [];
    for (const o of obras) {
      const d = await deps.db.dia(hoje, o.id);
      if (d?.status === "concluido") continue;
      const r = await deps.db.rdo(o.id, hoje);
      if (r && ["enviado", "aprovado"].includes(r.status)) continue;   // já feito pelo CRM
      pend.push(o);
    }
    if (pend.length) out.push({ contato: c, obras: pend });
  }
  return out;
}

export async function chamado15h(deps) {
  const hoje = await diaUtil(deps); if (!hoje) return { pulado: true };
  let n = 0;
  for (const { contato, obras } of await pendentesDoDia(hoje, deps)) {
    const obra = obras[0];
    await deps.db.atualizarContato(contato.id, { obraAtiva: { data: hoje, obraId: obra.id } });
    await deps.db.mudarDia(hoje, obra.id, d => ({ ...novoDia(contato, obra, d), modo: "coletando", chamadoEm: deps.agora().toISOString() }));
    try {
      if (janelaAberta(contato, deps.agora())) await avaliarDia(hoje, obra.id, contato, obra, deps, { comecar: true });
      else await deps.wa.modelo(dest(contato), MODELOS.chamado, [paramModelo(primeiroNome(contato.nome) || "encarregado", 40), paramModelo(obra.nome, 60), fmtData(hoje)], [`e:comecar:${obra.id}`]);
      n++;
    } catch (e) { deps.log?.("chamado falhou", contato.id, e.message); }
  }
  return { enviados: n };
}

export async function lembrete16h(deps) {
  const hoje = await diaUtil(deps); if (!hoje) return { pulado: true };
  const pend = await pendentesDoDia(hoje, deps);
  for (const { contato, obras } of pend) {
    const obra = obras.find(o => o.id === contato.obraAtiva?.obraId) || obras[0];
    try {
      if (janelaAberta(contato, deps.agora())) {
        await deps.db.mudarDia(hoje, obra.id, d => ({ ...novoDia(contato, obra, d), modo: "coletando", perguntaEm: null, lembreteEm: deps.agora().toISOString() }));
        await dizer(deps, contato, `${primeiroNome(contato.nome)}, ainda falta fechar o RDO de hoje da ${obra.nome}.`);
        await avaliarDia(hoje, obra.id, contato, obra, deps, { comecar: true });
      } else await deps.wa.modelo(dest(contato), MODELOS.lembrete, [paramModelo(primeiroNome(contato.nome) || "Olá", 40), paramModelo(obra.nome, 60)], [`e:comecar:${obra.id}`]);
    } catch (e) { deps.log?.("lembrete falhou", contato.id, e.message); }
  }
  // Lista para o gestor ligar cobrando.
  const lista = pend.flatMap(p => p.obras.map(o => `${o.nome} (${p.contato.nome || p.contato.id})`));
  if (lista.length) for (const g of (await deps.db.contatos()).filter(ehGestor)) {
    try {
      if (janelaAberta(g, deps.agora())) await deps.wa.texto(dest(g), `⏰ Ainda sem RDO hoje (${fmtData(hoje)}):\n${pend.flatMap(p => p.obras.map(o => `• ${o.nome} — ${p.contato.nome || ""} ${telefoneLegivel(p.contato.id)}`)).join("\n")}`);
      else await deps.wa.modelo(dest(g), MODELOS.pendentes, [fmtData(hoje), paramModelo(lista.join(", "), 900)]);
    } catch (e) { deps.log?.("pendentes falhou", g.id, e.message); }
  }
  return { pendentes: lista.length };
}

async function dadosResumo(data, deps) {
  const enc = (await deps.db.contatos()).filter(ehEncarregado);
  const porObra = new Map();
  for (const c of enc) for (const id of c.obras || []) if (!porObra.has(id)) porObra.set(id, c.nome || c.id);
  const out = [];
  for (const [obraId, encarregado] of porObra) {
    const o = await deps.db.obra(obraId);
    if (!o || ["concluida", "paralisada"].includes(o.situacao)) continue;
    const r = await deps.db.rdo(obraId, data);
    out.push({ obraId, obraNome: o.nome || obraId, encarregado, rdo: r && ["enviado", "aprovado"].includes(r.status) ? r : null });
  }
  return out;
}

async function enviarResumoTexto(g, data, deps) {
  await deps.wa.texto(dest(g), textoResumoDia(data, await dadosResumo(data, deps)));
}

export async function resumo17h(deps) {
  const hoje = await diaUtil(deps); if (!hoje) return { pulado: true };
  const obras = await dadosResumo(hoje, deps);
  if (!obras.length) return { semObras: true };
  const com = obras.filter(o => o.rdo).length;
  for (const g of (await deps.db.contatos()).filter(ehGestor)) {
    try {
      if (janelaAberta(g, deps.agora())) await deps.wa.texto(dest(g), textoResumoDia(hoje, obras));
      else await deps.wa.modelo(dest(g), MODELOS.resumo, [fmtData(hoje), String(com), String(obras.length)], [`g:resumo:${hoje}`]);
    } catch (e) { deps.log?.("resumo falhou", g.id, e.message); }
  }
  return { obras: obras.length, com };
}

// ---------------------------------------------------------------------
// Apresentação (quando a pessoa é cadastrada no CRM)
// ---------------------------------------------------------------------
/**
 * Manda o modelo de boas-vindas. Encarregado: nome + obras dele. Gestor: só o nome.
 * Quem é "ambos" recebe a de encarregado (que é a que precisa do botão para abrir a conversa).
 */
export async function boasVindas(contato, deps) {
  if (!contato || contato.ativo === false) return { pulado: "inativo" };
  if (ehEncarregado(contato)) {
    const obras = await obrasDoEncarregado(contato, deps);
    if (!obras.length) return { pulado: "sem_obra" };
    const nomes = obras.map(o => o.nome);
    const lista = nomes.length > 1 ? nomes.slice(0, -1).join(", ") + " e " + nomes.at(-1) : nomes[0];
    await deps.wa.modelo(dest(contato), MODELOS.boasVindas, [paramModelo(primeiroNome(contato.nome) || "tudo bem", 40), paramModelo(lista, 200)], ["e:oi"]);
    return { enviado: MODELOS.boasVindas };
  }
  await deps.wa.modelo(dest(contato), MODELOS.boasVindasGestor, [paramModelo(primeiroNome(contato.nome) || "tudo bem", 40)], ["g:oi"]);
  return { enviado: MODELOS.boasVindasGestor };
}
