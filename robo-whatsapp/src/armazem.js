// Acesso ao Firestore do CRM (firebase-admin). Coleções do robô:
//   robo_config/geral            dias da semana, feriados, liga/desliga
//   robo_config/equipamentos     máquinas e equipamentos da empresa e onde está cada um
//   robo_contatos/<telefone>     encarregados e gestores (cadastro feito no CRM)
//   robo_dias/<data>__<obra>     conversa do dia por obra (mensagens, campos, perguntas)
//   robo_entrada/<wamid>         fila de mensagens recebidas (evita processar duas vezes)
//   robo_audios/<hash>           cache dos áudios das perguntas já enviados à Meta
//   robo_desconhecidos/<tel>     números que escreveram sem cadastro
// O RDO em si vai para obras/<obra>/rdos/<data>, igual ao CRM.
import { FieldValue } from "firebase-admin/firestore";
import { normalizarTelefone, fmtData } from "./util.js";
import { ROBO_UID } from "./rdo.js";
import { aplicarMovimentos } from "./equipamentos.js";

const agoraISO = () => new Date().toISOString();

export function criarArmazem(fs) {
  const contatoRef = id => fs.collection("robo_contatos").doc(id);
  const diaRef = (data, obraId) => fs.collection("robo_dias").doc(`${data}__${obraId}`);
  const rdoRef = (obraId, data) => fs.collection("obras").doc(obraId).collection("rdos").doc(data);
  const equipRef = fs.collection("robo_config").doc("equipamentos");
  const hist = (tx, obraId, h, por) => tx.set(fs.collection("obras").doc(obraId).collection("historico").doc(),
    { campos: null, ...h, autorUid: por.uid, autorNome: por.nome, em: FieldValue.serverTimestamp(), emISO: agoraISO() });

  return {
    async config() {
      const s = await fs.collection("robo_config").doc("geral").get();
      return { ativo: true, diasSemana: [1, 2, 3, 4, 5], feriados: [], ...(s.exists ? s.data() : {}) };
    },
    /** Todos os equipamentos da empresa. */
    async equipamentos() { const s = await equipRef.get(); return s.exists ? s.data().lista || [] : []; },
    async contato(tel) {
      const id = normalizarTelefone(tel);
      const s = await contatoRef(id).get();
      return s.exists ? { id, ...s.data() } : null;
    },
    atualizarContato: (id, patch) => contatoRef(id).set(patch, { merge: true }),
    async contatos() {
      const s = await fs.collection("robo_contatos").where("ativo", "==", true).get();
      return s.docs.map(d => ({ id: d.id, ...d.data() }));
    },
    async obra(id) {
      const s = await fs.collection("obras").doc(id).get();
      return s.exists ? { id, ...s.data() } : null;
    },
    async dia(data, obraId) { const s = await diaRef(data, obraId).get(); return s.exists ? s.data() : null; },
    /** Atualiza o estado do dia numa transação. fn(atual) devolve o novo estado (ou null para não gravar). */
    mudarDia: (data, obraId, fn) => fs.runTransaction(async tx => {
      const ref = diaRef(data, obraId), s = await tx.get(ref);
      const novo = await fn(s.exists ? s.data() : null);
      if (novo) tx.set(ref, { ...novo, data, obraId, atualizadoEm: agoraISO() });
      return novo;
    }),
    async dias(data) {
      const s = await fs.collection("robo_dias").where("data", "==", data).get();
      return s.docs.map(d => d.data());
    },
    async rdo(obraId, data) { const s = await rdoRef(obraId, data).get(); return s.exists ? { id: s.id, ...s.data() } : null; },

    /**
     * Grava o RDO montado pelo robô. Cria como "enviado"; atualiza se ainda for rascunho ou enviado.
     * Se já foi aprovado ou cancelado no CRM, não mexe e devolve { acao: "bloqueado" }.
     */
    gravarRdoRobo: (obraId, data, conteudo, autor) => fs.runTransaction(async tx => {
      const ref = rdoRef(obraId, data), s = await tx.get(ref);
      const por = { uid: ROBO_UID, nome: autor };
      const ev = acao => ({ acao, porUid: ROBO_UID, porNome: autor, emISO: agoraISO() });
      if (!s.exists) {
        tx.set(ref, { data, status: "enviado", versao: 0, ...conteudo, lancamentos: [], origem: "whatsapp", autorUid: ROBO_UID, autorNome: autor,
          criadoEm: FieldValue.serverTimestamp(), atualizadoEm: FieldValue.serverTimestamp(), eventos: [ev("criar"), ev("enviar")] });
        hist(tx, obraId, { alvoTipo: "rdo", alvoId: data, acao: "enviado", resumo: `RDO de ${fmtData(data)} enviado pelo WhatsApp` }, por);
        return { acao: "criado" };
      }
      const r = s.data();
      if (!["rascunho", "enviado"].includes(r.status)) return { acao: "bloqueado", status: r.status };
      // Alguém já mexeu nesse RDO pelo CRM depois do robô: não sobrescreve o trabalho da pessoa.
      if (r.origem && r.origem !== "crm" && r.atualizadoPor && r.atualizadoPor !== ROBO_UID) return { acao: "bloqueado", status: "editado" };
      // Rascunho feito à mão no CRM: o robô completa sem apagar o que já estava lá.
      // O que era manual fica guardado em baseManual, para as atualizações seguintes não duplicarem nada.
      const base = r.baseManual || (r.origem !== "whatsapp" ? { maoDeObra: r.maoDeObra || [], atividades: r.atividades || [], fotos: r.fotos || [], ocorrencias: r.ocorrencias || "", observacoes: r.observacoes || "", equipMov: r.equipMov || [], equipamentos: r.equipamentos || [] } : null);
      const novo = base ? {
        ...conteudo,
        maoDeObra: base.maoDeObra.length ? base.maoDeObra : conteudo.maoDeObra,
        atividades: [...base.atividades, ...conteudo.atividades],
        equipMov: [...(base.equipMov || []), ...conteudo.equipMov],
        equipamentos: conteudo.equipamentos.length ? conteudo.equipamentos : base.equipamentos || [],
        fotos: [...base.fotos, ...conteudo.fotos.filter(f => !base.fotos.some(x => x.id === f.id))],
        ocorrencias: [base.ocorrencias, conteudo.ocorrencias].filter(Boolean).join("\n"),
        observacoes: [base.observacoes, conteudo.observacoes].filter(Boolean).join("\n"),
        baseManual: base
      } : conteudo;
      tx.update(ref, { ...novo, status: "enviado", origem: base ? "crm+whatsapp" : "whatsapp", eventos: [...(r.eventos || []), ev(r.status === "rascunho" ? "enviar" : "salvar")],
        atualizadoEm: FieldValue.serverTimestamp(), atualizadoPor: ROBO_UID });
      if (r.status === "rascunho") hist(tx, obraId, { alvoTipo: "rdo", alvoId: data, acao: "enviado", resumo: `RDO de ${fmtData(data)} completado e enviado pelo WhatsApp`, campos: { status: { antes: "rascunho", depois: "enviado" } } }, por);
      return { acao: "atualizado" };
    }),

    /** Correção pedida pelo gestor: troca o conteúdo e mantém "enviado". */
    corrigirRdo: (obraId, data, conteudo, por) => fs.runTransaction(async tx => {
      const ref = rdoRef(obraId, data), s = await tx.get(ref);
      if (!s.exists) throw new Error("RDO não encontrado");
      const r = s.data();
      if (!["rascunho", "enviado"].includes(r.status)) throw new Error(`O RDO está ${r.status}; corrija pelo CRM.`);
      tx.update(ref, { ...conteudo, eventos: [...(r.eventos || []), { acao: "salvar", porUid: por.uid, porNome: por.nome, emISO: agoraISO(), motivo: "correção pelo WhatsApp" }],
        atualizadoEm: FieldValue.serverTimestamp(), atualizadoPor: por.uid });
      hist(tx, obraId, { alvoTipo: "rdo", alvoId: data, acao: "salvar", resumo: `RDO de ${fmtData(data)} corrigido pelo WhatsApp` }, por);
    }),

    /**
     * Aprovação pelo WhatsApp. Igual à do CRM para RDO sem tarefas vinculadas (não há produção a lançar).
     * Com tarefas vinculadas, devolve { ok: false, motivo: "tarefas" } para aprovar no CRM.
     */
    aprovarRdo: (obraId, data, por) => fs.runTransaction(async tx => {
      const ref = rdoRef(obraId, data), s = await tx.get(ref);
      if (!s.exists) return { ok: false, motivo: "nao_existe" };
      const r = s.data();
      if (r.status === "aprovado") return { ok: false, motivo: "ja_aprovado", por: r.aprovadorNome };
      if (r.status !== "enviado") return { ok: false, motivo: "status", status: r.status };
      if ((r.atividades || []).some(a => a.itemId)) return { ok: false, motivo: "tarefas" };
      const versao = (r.versao || 0) + 1;
      const eq = await tx.get(equipRef), lista = eq.exists ? eq.data().lista || [] : [];
      if ((r.equipMov || []).length || lista.some(e => e.desfaz?.rdo === `${obraId}__${data}`))
        tx.set(equipRef, { lista: aplicarMovimentos(lista, obraId, r.equipMov, data), atualizadoEm: FieldValue.serverTimestamp(), atualizadoPor: por.uid }, { merge: true });
      tx.update(ref, { status: "aprovado", versao, aprovadorUid: por.uid, aprovadorNome: por.nome, aprovadoEm: FieldValue.serverTimestamp(), lancamentos: [],
        eventos: [...(r.eventos || []), { acao: "aprovar", versao, porUid: por.uid, porNome: por.nome, emISO: agoraISO(), motivo: "aprovado pelo WhatsApp" }],
        atualizadoEm: FieldValue.serverTimestamp() });
      hist(tx, obraId, { alvoTipo: "rdo", alvoId: data, acao: "aprovar", resumo: `RDO de ${fmtData(data)} aprovado pelo WhatsApp (versão ${versao})`, campos: { status: { antes: "enviado", depois: "aprovado" } } }, por);
      return { ok: true, versao };
    }),

    async salvarArquivo(obraId, { dados, nome, tipo, thumb, contexto, autorNome }) {
      const ref = fs.collection("obras").doc(obraId).collection("arquivos").doc();
      const meta = { id: ref.id, nome, tipo, tamanho: Math.round(dados.length * 0.75) };
      await ref.set({ ...meta, dados, contexto, autorUid: ROBO_UID, autorNome, em: FieldValue.serverTimestamp() });
      return thumb ? { ...meta, thumb } : meta;
    },
    async rdosDesde(obraIds, desde) {
      const out = [];
      for (const id of obraIds) {
        const s = await fs.collection("obras").doc(id).collection("rdos").where("data", ">=", desde).get();
        for (const d of s.docs) out.push({ obraId: id, id: d.id, ...d.data() });
      }
      return out;
    },
    /** true na primeira vez que vê a mensagem; false se já foi registrada. */
    async registrarEntrada(wamid, dados) {
      try { await fs.collection("robo_entrada").doc(wamid).create({ ...dados, recebidaEm: agoraISO() }); return true; }
      catch (e) { if (e.code === 6 || /already exists/i.test(e.message)) return false; throw e; }
    },
    marcarEntrada: (wamid, patch) => fs.collection("robo_entrada").doc(wamid).set(patch, { merge: true }),
    async audioCache(hash) { const s = await fs.collection("robo_audios").doc(hash).get(); return s.exists ? s.data() : null; },
    salvarAudioCache: (hash, dados) => fs.collection("robo_audios").doc(hash).set(dados),
    /** Guarda quem escreveu sem cadastro (aparece no CRM). true na primeira vez. */
    async registrarDesconhecido(tel, dados) {
      const ref = fs.collection("robo_desconhecidos").doc(normalizarTelefone(tel));
      const ja = (await ref.get()).exists;
      await ref.set({ ...dados, telefone: normalizarTelefone(tel), em: agoraISO() }, { merge: true });
      return !ja;
    }
  };
}
