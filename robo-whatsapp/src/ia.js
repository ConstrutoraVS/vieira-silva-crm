// Inteligência do robô: entender as mensagens do dia (Claude), transcrever áudio e falar (Google Cloud).
import Anthropic from "@anthropic-ai/sdk";
import { CLIMA } from "./util.js";

export const MODELO = process.env.ROBO_MODELO || "claude-haiku-5-5";

const CAMPOS_SCHEMA = {
  type: "object",
  properties: {
    efetivo: { type: "array", description: "Pessoas que trabalharam hoje, por função", items: { type: "object", properties: {
      funcao: { type: "string", description: "Pedreiro, Servente, Carpinteiro, Armador, Eletricista, Encanador, Pintor, Gesseiro, Azulejista, Encarregado, Mestre de obras… Se não disser a função, use 'Não informado'" },
      qtd: { type: "integer" }, empresa: { type: "string", description: "Empreiteira, se falou que não é da Vieira & Silva; senão vazio" } }, required: ["funcao", "qtd"] } },
    climaManha: { type: "string", enum: ["", ...CLIMA] },
    climaTarde: { type: "string", enum: ["", ...CLIMA] },
    impactoClima: { type: "string", description: "Se o tempo atrapalhou algum serviço, o que aconteceu" },
    horasParadas: { type: "number", description: "Horas paradas por chuva, se disse" },
    atividades: { type: "array", items: { type: "object", properties: {
      descricao: { type: "string", description: "Serviço feito, escrito de forma clara e técnica (ex.: 'Reboco interno das paredes')" },
      local: { type: "string", description: "Onde (ex.: '2º andar, consultório 3')" }, obs: { type: "string" } }, required: ["descricao"] } },
    materiais: { type: "array", description: "Material que está faltando ou que foi pedido", items: { type: "object", properties: {
      item: { type: "string" }, quantidade: { type: "string", description: "Com unidade, ex.: '10 sacos', '2 m³'" }, urgente: { type: "boolean" } }, required: ["item"] } },
    equipamentos: { type: "array", description: "Só o que MUDOU hoje com máquinas e equipamentos: chegou, saiu, deu problema ou voltou a funcionar. Não liste os que continuam normais", items: { type: "object", properties: {
      tipo: { type: "string", enum: ["chegou", "saiu", "problema", "resolvido"] },
      nome: { type: "string", description: "Se for um dos equipamentos cadastrados na obra, copie o nome igual ao cadastro" },
      qtd: { type: "integer", description: "Quantos, só se ele disse" },
      obs: { type: "string", description: "O defeito, ou para onde foi / de onde veio, se disse" } }, required: ["tipo", "nome"] } },
    amanha: { type: "string", description: "O que precisa para amanhã (material, gente, liberação, visita)" },
    ocorrencias: { type: "string", description: "Acidente, visita, problema, entrega de material, algo fora do normal" },
    impedimentos: { type: "string", description: "O que impediu ou atrasou o serviço" },
    observacoes: { type: "string" },
    respondidos: { type: "object", description: "true quando o encarregado respondeu o item, inclusive com 'não', 'nada' ou 'nenhum'", properties: {
      efetivo: { type: "boolean" }, atividades: { type: "boolean" }, fotos: { type: "boolean", description: "true se disse que não tem foto ou não vai mandar" },
      equipamentos: { type: "boolean", description: "true se respondeu sobre máquinas e equipamentos, inclusive dizendo que nada mudou" },
      materiais: { type: "boolean" }, amanha: { type: "boolean" } } },
    encerrar: { type: "boolean", description: "true se o encarregado disse que acabou, que é só isso, ou pediu para fechar o relatório" }
  },
  required: ["efetivo", "climaManha", "climaTarde", "atividades", "equipamentos", "materiais", "amanha", "ocorrencias", "respondidos", "encerrar"]
};

const SISTEMA_EXTRAIR = `Você monta o Relatório Diário de Obra (RDO) da Construtora Vieira & Silva, em Recife, a partir das mensagens que o encarregado da obra mandou hoje pelo WhatsApp (muitas são áudios transcritos automaticamente, com erros de transcrição e fala informal).
Regras:
- Use só o que está nas mensagens. Não invente quantidades, funções, serviços nem materiais.
- Quando uma informação não foi dita, deixe o campo vazio (""). Nunca escreva "não informado", "nenhuma informação" ou parecido. Marque em respondidos só o que o encarregado de fato respondeu, inclusive quando respondeu "nada" ou "não".
- Quando uma informação aparece mais de uma vez, vale a mais recente.
- Clima: "sol", "tempo bom", "limpo" = Bom; "nublado", "fechado" = Nublado; "garoa", "chuvisco", "chuva fraca" = Chuva fraca; "chuva forte", "temporal", "parou tudo por chuva" = Chuva forte; se não deu pra trabalhar por causa do tempo = Impraticável. Se disse um tempo só para o dia todo, use para manhã e tarde.
- Material é urgente se o encarregado disse urgente, que acabou, ou que o serviço vai parar sem ele.
- Equipamento é máquina ou ferramenta de obra (betoneira, compactador, andaime, martelete, gerador, serra). Cimento, areia, tinta e outros insumos são material, não equipamento. Equipamento que falta ou foi pedido vai em materiais.
- Escreva as descrições em português correto e claro, como num relatório técnico de obra.
- Se o encarregado disse que hoje não teve serviço nessa obra, marque encerrar = true e escreva "Sem serviço hoje" em observacoes.
- "[foto]" indica que ele mandou uma foto; o texto depois de [foto] é a legenda.
- As mensagens marcadas [ROBÔ] são as perguntas que o robô fez: use para entender a que pergunta cada resposta se refere.`;

export function criarIA({ apiKey = process.env.ANTHROPIC_API_KEY, cliente } = {}) {
  const c = cliente || new Anthropic({ apiKey });
  async function chamarFerramenta(sistema, conteudo, nome, schema, maxTokens = 2000) {
    const r = await c.messages.create({
      model: MODELO, max_tokens: maxTokens, system: sistema,
      tools: [{ name: nome, description: "Registra o resultado", input_schema: schema }],
      tool_choice: { type: "tool", name: nome },
      messages: [{ role: "user", content: conteudo }]
    });
    const uso = r.content.find(b => b.type === "tool_use");
    if (!uso) throw new Error("A IA não devolveu o resultado esperado");
    return uso.input;
  }
  return {
    /** Extrai os campos do RDO de todas as mensagens do dia. */
    async extrair({ obraNome, encarregado, mensagens, equipamentos = [] }) {
      const linhas = mensagens.map(m => `[${m.hora || ""}] ${m.deRobo ? "[ROBÔ]" : `[${m.tipo === "audio" ? "áudio" : m.tipo}]`} ${m.texto || ""}`).join("\n");
      return chamarFerramenta(SISTEMA_EXTRAIR, `Obra: ${obraNome}\nEncarregado: ${encarregado}\nEquipamentos cadastrados nesta obra: ${[...new Set(equipamentos.map(e => e.nome))].join("; ") || "nenhum"}\n\nMensagens de hoje:\n${linhas}`, "registrar_rdo", CAMPOS_SCHEMA);
    },
    /** Aplica a correção pedida pelo gestor no RDO. */
    async corrigir({ rdo, correcao }) {
      return chamarFerramenta(`Você corrige um Relatório Diário de Obra conforme o pedido do gestor. Mude só o que ele pediu e mantenha todo o resto igual. Responda com o relatório completo corrigido.`,
        `Relatório atual (JSON):\n${JSON.stringify(rdo)}\n\nCorreção pedida pelo gestor:\n${correcao}`, "registrar_rdo", CAMPOS_SCHEMA);
    },
    /** Responde pergunta do gestor com base nos RDOs recentes. */
    async responder({ pergunta, rdos, hoje }) {
      const r = await c.messages.create({
        model: MODELO, max_tokens: 800,
        system: `Você é o robô de RDO da Construtora Vieira & Silva e responde perguntas do gestor pelo WhatsApp, usando apenas os relatórios diários abaixo. Hoje é ${hoje}. Seja direto e curto (é WhatsApp), em português. Se a informação não estiver nos relatórios, diga que não há registro. Use *negrito* do WhatsApp com moderação.`,
        messages: [{ role: "user", content: `Relatórios (JSON, um por obra e dia):\n${JSON.stringify(rdos)}\n\nPergunta: ${pergunta}` }]
      });
      return r.content.filter(b => b.type === "text").map(b => b.text).join("\n").trim();
    }
  };
}

/** Transcrição (Google Speech-to-Text) e voz (Google Text-to-Speech), no mesmo projeto do Firebase. */
export async function criarVoz({ bucket }) {
  const [{ default: speech }, { default: tts }] = await Promise.all([import("@google-cloud/speech"), import("@google-cloud/text-to-speech")]);
  const stt = new speech.SpeechClient(), voz = new tts.TextToSpeechClient();
  return {
    /** Áudio do WhatsApp (OGG/Opus) → texto. Usa o Storage para aceitar áudios longos. */
    async transcrever(buffer, { caminho }) {
      const arq = bucket.file(caminho);
      await arq.save(buffer, { contentType: "audio/ogg" });
      const config = { encoding: "OGG_OPUS", languageCode: "pt-BR", enableAutomaticPunctuation: true, model: "latest_long" };
      let ultimoErro;
      for (const sampleRateHertz of [16000, 48000]) {
        try {
          const [op] = await stt.longRunningRecognize({ config: { ...config, sampleRateHertz }, audio: { uri: `gs://${bucket.name}/${caminho}` } });
          const [res] = await op.promise();
          return (res.results || []).map(r => r.alternatives?.[0]?.transcript || "").join(" ").trim();
        } catch (e) { ultimoErro = e; if (!/sample.?rate/i.test(String(e.message))) throw e; }
      }
      throw ultimoErro;
    },
    /** Texto → áudio OGG/Opus (formato de mensagem de voz do WhatsApp). */
    async falar(texto) {
      const [r] = await voz.synthesizeSpeech({
        input: { text: texto },
        voice: { languageCode: "pt-BR", name: process.env.ROBO_VOZ || "pt-BR-Neural2-B" },
        audioConfig: { audioEncoding: "OGG_OPUS", speakingRate: 0.95 }
      });
      return Buffer.from(r.audioContent);
    }
  };
}
