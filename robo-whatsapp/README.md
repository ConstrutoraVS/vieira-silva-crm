# Robô de RDO pelo WhatsApp

O encarregado conversa por áudio com o **Vini**, o assistente virtual no número **(81) 99503-0502**, e o RDO do dia já cai no CRM (`obras/<obra>/rdos/<data>`) como **Enviado**, aguardando aprovação.

## Como funciona

| Quando | O que o robô faz |
|---|---|
| Durante o dia | Guarda fotos, áudios e textos que o encarregado mandar. Antes das 15h só responde "Anotado ✅", uma vez. |
| **15h** | Chama cada encarregado que ainda não fechou o RDO e vai perguntando, por áudio, só o que falta: efetivo, tempo de manhã e de tarde, o que foi feito, máquinas e equipamentos (chegou, saiu ou deu problema), fotos, material faltando e o que precisa para amanhã. |
| Quando completa | Grava o RDO no CRM, confirma para o encarregado e avisa os gestores com os botões **Aprovar** e **Corrigir**. |
| **16h** | Cobra quem não respondeu e manda aos gestores a lista de quem falta, para ligar cobrando. |
| **17h** | Manda aos gestores o resumo do dia: quem mandou RDO, o que está urgente e o material separado por obra. |

O gestor também pode:
- responder **ok** para aprovar o último RDO que recebeu;
- tocar em **Corrigir** e mandar a correção por texto ou áudio (ex.: "eram 6 serventes");
- mandar **resumo** a qualquer hora;
- perguntar livremente: "o que a Ita Vilela pediu essa semana?".

**Máquinas e equipamentos:** a lista da empresa fica no CRM (RDO › Equipamentos), em `robo_config/equipamentos`. Todo dia o robô cita os que estão na obra e pergunta se algum chegou, saiu ou deu problema. A resposta vai para o RDO, e a lista só muda quando o RDO é aprovado. Equipamento que saiu sem destino informado aparece no CRM em "Falta dizer onde está".

Outros detalhes:
- Quem cuida de mais de uma obra: o robô pergunta de qual obra é, e o comando "trocar obra" muda de obra.
- Se alguém manda mensagem depois do RDO fechado, o robô atualiza o RDO.
- Se o RDO já foi aprovado ou editado no CRM, o robô não sobrescreve: guarda as mensagens e avisa o gestor.
- Número sem cadastro recebe um aviso uma vez e aparece no CRM para ser incluído.

**RDO com tarefas da EAP:** o robô grava as atividades como texto, sem tarefa vinculada, e a aprovação pelo WhatsApp não lança produção. Para lançar produção nas tarefas, vincule as atividades no CRM e aprove por lá. Se o RDO tiver tarefa vinculada, o robô pede para aprovar pelo CRM.

## Cadastro (no CRM)

No módulo **RDO → 🤖 Robô do WhatsApp** (somente admin):
- **Contatos:** nome, WhatsApp, papel (encarregado, gestor ou os dois), obras, e se o robô fala com a pessoa em áudio, texto ou os dois.
- **Funcionamento:** liga e desliga o robô, escolhe os dias da semana em que ele chama e lista os feriados.

## Peças

| Arquivo | Função |
|---|---|
| `index.js` | Funções do Firebase: `webhook`, `processar` (fila), `chamado15h`, `lembrete16h`, `resumo17h` |
| `src/conversa.js` | Toda a conversa: encarregado, gestor e horários |
| `src/perguntas.js` | As perguntas e a ordem delas |
| `src/rdo.js` | Monta o RDO no formato do CRM e os textos do WhatsApp |
| `src/ia.js` | Claude (entende as mensagens), Google Speech-to-Text (transcreve) e Text-to-Speech (fala) |
| `src/whatsapp.js` | API oficial do WhatsApp (Cloud API da Meta) |
| `src/armazem.js` | Firestore |
| `test/` | Testes com WhatsApp e IA simulados: `npm test` |

## Colocar no ar (uma vez)

### 1. Firebase no plano Blaze (por uso)
Console do Firebase → projeto **vieira-silva-crm** → Upgrade → **Blaze**, com cartão. Cloud Functions, Storage, transcrição e voz só funcionam nesse plano. Sugestão: criar um **alerta de orçamento** de R$ 300/mês no Google Cloud.

Ative também, no Google Cloud do mesmo projeto: **Cloud Speech-to-Text API** e **Cloud Text-to-Speech API**.

Confira em Firestore → Dados → **Local** onde o banco foi criado e coloque a região correspondente em `robo-whatsapp/.env` (`REGIAO_FIRESTORE`): `nam5` → `us-central1`; `southamerica-east1` → `southamerica-east1`.

### 2. Forma de pagamento na Meta
WhatsApp Manager → **Faturamento** → incluir cartão na conta "Construtora Vieira & Silva". Sem isso, as mensagens que o robô inicia (chamado das 15h, avisos e resumo) não saem.

### 3. Chave permanente da Meta (token)
Meta Business Suite → Configurações → **Usuários do sistema** → Adicionar "robo-rdo" (Admin) → Atribuir ativos: app **RDO Vieira e Silva** (controle total) e a conta do WhatsApp → **Gerar token** com as permissões `whatsapp_business_messaging` e `whatsapp_business_management`, validade **Nunca**.

Também é preciso a **Chave secreta do app**: developers.facebook.com → RDO Vieira e Silva → Configurações do app → Básico → Chave secreta.

### 4. Chave da Anthropic (Claude)
console.anthropic.com → criar a conta da empresa, incluir cartão e criar uma **API key**. É a parte que entende o que o encarregado falou.

### 5. Guardar as chaves (Secret Manager)
```bash
firebase functions:secrets:set WHATSAPP_TOKEN
firebase functions:secrets:set WHATSAPP_APP_SECRET
firebase functions:secrets:set WHATSAPP_VERIFY_TOKEN   # uma senha inventada, usada no passo 7
firebase functions:secrets:set ANTHROPIC_API_KEY
```

### 6. Publicar as funções e as regras
```bash
cd robo-whatsapp && npm install && npm test && cd ..
firebase deploy --only functions,firestore:rules
```
Ao terminar, o terminal mostra o endereço da função `webhook`.

### 7. Ligar o webhook na Meta
developers.facebook.com → RDO Vieira e Silva → WhatsApp → Configuração → **Webhook**:
- URL de callback: o endereço da função `webhook`;
- Verificar token: o mesmo valor de `WHATSAPP_VERIFY_TOKEN`;
- Em "Campos do webhook", assinar **messages**.

### 8. Modelos de mensagem (WhatsApp Manager → Modelos)
São as mensagens que o robô manda quando a pessoa não falou com ele nas últimas 24 h. Todos são da categoria **Utilidade**, no idioma **Português (BR)**, com exatamente estes nomes:

| Nome | Texto | Botões (resposta rápida) |
|---|---|---|
| `rdo_boas_vindas` | Olá, {{1}}! Eu sou o Vini, assistente virtual da Construtora Vieira & Silva. A partir de agora sou eu que vou te ajudar com o Diário de Obra da {{2}}. Todo dia, às 15h, eu te chamo aqui e você me conta como foi o dia. Pode ser por áudio, do seu jeito. Salve este número como "Vini - Vieira & Silva". Para começar, toque no botão abaixo. | Oi, Vini! |
| `rdo_boas_vindas_gestor` | Olá, {{1}}! Eu sou o Vini, assistente virtual da Construtora Vieira & Silva. Vou te mandar aqui os Diários de Obra para aprovar e, às 17h, o resumo do dia das obras. Salve este número como "Vini - Vieira & Silva". Para começar, toque no botão abaixo. | Oi, Vini! |
| `rdo_registro_diario` (antes `rdo_chamado`) | Olá, {{1}}! Aqui é o Vini. Está na hora do diário de obra de hoje da {{2}}. Toque em Começar ou responda esta mensagem, pode ser por áudio. | Começar |
| `rdo_lembrete` | {{1}}, aqui é o Vini. Ainda falta o diário de obra de hoje da {{2}}. Toque em Começar ou responda esta mensagem, pode ser por áudio. | Começar |
| `rdo_pronto` | RDO da obra {{1}} de {{2}} pronto, enviado por {{3}}. {{4}} | Ver RDO · Aprovar · Corrigir |
| `rdo_registros_pendentes` (antes `rdo_pendentes`) | Ainda sem RDO hoje ({{1}}): {{2}}. | — |
| `rdo_fechamento_dia` (antes `resumo_pronto`) | Resumo do dia {{1}}: {{2}} de {{3}} obras mandaram RDO. Toque em Ver resumo para ver urgências e materiais. | Ver resumo |

O texto exato de cada modelo está em `modelos.json`; para cadastrar todos de uma vez: `WHATSAPP_TOKEN=... node scripts/criar-modelos.mjs`. Evite tom de convite ou promoção: a Meta classifica como Marketing, que custa várias vezes mais.

Exemplos para a análise da Meta: {{1}} = Zé, {{2}} = Clínica Ita Vilela; para `rdo_pronto`, {{4}} = 8 pessoas · tempo Bom/Nublado · 3 atividades · 5 fotos.

### 9. Primeiro teste
1. No CRM, cadastre o encarregado da obra piloto e você mesmo como gestor.
2. Do celular do encarregado, mande "oi" para (81) 99503-0502.
3. Para testar sem esperar as 15h: Console do Google Cloud → Cloud Scheduler → `chamado15h` → **Forçar execução**.

## Custos (por uso, estimativa para 10 obras e 22 dias úteis)

| Item | Mês |
|---|---|
| Mensagens da Meta (~15 por obra por dia, 1.000 de atendimento grátis por mês) | ~R$ 100 |
| Transcrição dos áudios (~5 min por obra por dia) | ~R$ 100 |
| Claude (entender as mensagens) | ~R$ 50 |
| Voz das perguntas (os áudios repetidos ficam guardados) e Firebase | < R$ 20 |

Com uma obra só no piloto, o custo fica perto de um décimo disso.
