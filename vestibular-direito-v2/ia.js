// Correção por IA das dissertativas e das redações (v2).
//
// O app sempre teve o texto do aluno e a grade de correção guardados lado a
// lado, e mesmo assim pedia que a própria pessoa marcasse o que tinha
// cumprido. A tela dizia isso com todas as letras: "é autoavaliação, não
// existe correção automática". O problema conhecido dessa forma de estudo é
// que quem não percebe que errou é justamente quem marca o critério como
// cumprido — faltava o segundo par de olhos.
//
// Este arquivo é esse segundo par de olhos. Ele NÃO substitui a autoavaliação:
// preenche a MESMA grade, em paralelo, e é a divergência entre as duas que
// ensina ("você marcou 5 de 5; o corretor viu 2").
//
// ---------- Por que isto agora passa pelo servidor ----------
//
// Até aqui o Firebase AI Logic falava com o Gemini a partir do navegador. O
// limite diário morava no localStorage e qualquer um o apagava. Com o projeto
// no Blaze isso gasta dinheiro de verdade, e o preço do Gemini sobe em
// 01/01/2027. A Cloud Function corrigirIA autentica a conta, reserva a cota
// em /uso_ia/{uid} e só então chama o modelo. A chave da API fica no Secret
// Manager — não neste arquivo.
//
// O QUE NÃO MUDA: o JSON estruturado, a normalização da grade e a conta da
// nota da redação continuam aqui. O servidor devolve o julgamento; a tela
// continua sendo quem soma.
//
// ---------- O molde ----------
//
// app.js é script clássico e não pode importar módulo ES. O caminho é o mesmo
// que o feedback.js já usa: este módulo importa o SDK, expõe window.VD_IA, e
// auth.js o carrega. app.js só chama.

import { auth, appCheckPronto, tokenAppCheck } from "./firebase-init.js?v=64";

const MODELO = "gemini-3.6-flash";

const ENDPOINT =
  "https://southamerica-east1-app-fgv-insper.cloudfunctions.net/corrigirIA";

const LIMITE_TRIAL_DIA = 2;
const LIMITE_TRIAL_TOTAL = 5;
const LIMITE_PAGO_DIA = 5;
const LIMITE_PAGO_MES = 30;

const MSG_LIMITE_TRIAL =
  "Você usou suas 5 correções gratuitas do teste de 7 dias. Assine a Sagax para liberar até 30 correções por mês.";
const MSG_LIMITE_PAGO =
  "Você atingiu o limite de correções por IA deste período (5 por dia / 30 por mês). Seu saldo renova automaticamente — aproveite para revisar o feedback das correções anteriores.";
const MSG_LIMITE_TRIAL_DIA =
  "Você já usou as 2 correções de hoje do teste grátis. Elas voltam amanhã — aproveite para revisar o feedback das correções anteriores.";

// Abaixo disto não vale gastar uma correção: não há texto a corrigir, e o
// parecer sairia adivinhando. Vale para o item de dissertativa; a redação tem
// um piso próprio, mais alto, logo adiante.
const MINIMO_PALAVRAS_DISSERT = 15;
const MINIMO_PALAVRAS_REDACAO = 60;
const MAXIMO_PALAVRAS_DISSERT = 500;
const MAXIMO_PALAVRAS_REDACAO = 1200;

// `|| null` e não leitura direta: se rubrica.js não carregar (um `<script>` que
// some do template, um 404 de cache), tudo o que depende dela abaixo é montado
// condicionalmente. O motivo é grande: auth.js importa ESTE módulo de forma
// ESTÁTICA, então um erro na avaliação do topo daqui derruba junto o login, o
// sync, o feedback e o portão de assinatura. A correção de redação pode faltar;
// entrar na conta, não.
const RUBRICA = window.VD_RUBRICA || null;

// Último saldo conhecido, vindo do servidor. O localStorage deixou de ser a
// fonte: adulterá-lo não libera correção nenhuma.
let cotaAtual = null;

function planoLocal() {
  const acesso = window.VD_AUTH && window.VD_AUTH.acesso;
  if (acesso && acesso.estado === "teste") return "trial";
  if (acesso && acesso.entra && acesso.estado !== "teste") return "pago";
  return cotaAtual && cotaAtual.plano ? cotaAtual.plano : "trial";
}

function limiteDiario() {
  if (cotaAtual && cotaAtual.limiteDiario) return cotaAtual.limiteDiario;
  return planoLocal() === "pago" ? LIMITE_PAGO_DIA : LIMITE_TRIAL_DIA;
}

function restantesHoje() {
  if (cotaAtual && typeof cotaAtual.restantesHoje === "number") {
    return Math.max(0, cotaAtual.restantesHoje);
  }
  return limiteDiario();
}

function mensagemLimite() {
  if (cotaAtual && cotaAtual.plano === "pago") return MSG_LIMITE_PAGO;
  if (cotaAtual && cotaAtual.restantesPeriodo <= 0) return MSG_LIMITE_TRIAL;
  if (planoLocal() === "pago") return MSG_LIMITE_PAGO;
  if (cotaAtual && cotaAtual.usadasPeriodo >= LIMITE_TRIAL_TOTAL) return MSG_LIMITE_TRIAL;
  return MSG_LIMITE_TRIAL_DIA;
}

function aplicarCota(cota) {
  if (cota && typeof cota === "object") cotaAtual = cota;
}

async function cabecalhos() {
  const user = (window.VD_AUTH && window.VD_AUTH.user) || auth.currentUser;
  if (!user) throw new Error("sem-usuario");
  const token = await user.getIdToken();
  const headers = {
    "Content-Type": "application/json",
    Authorization: "Bearer " + token,
  };
  const appCheck = await tokenAppCheck();
  if (appCheck) headers["X-Firebase-AppCheck"] = appCheck;
  return headers;
}

async function chamarServidor(corpo) {
  const resposta = await fetch(ENDPOINT, {
    method: "POST",
    headers: await cabecalhos(),
    body: JSON.stringify(corpo),
  });
  const dados = await resposta.json().catch(() => ({}));
  if (dados && dados.cota) aplicarCota(dados.cota);
  if (!resposta.ok || dados.ok === false) {
    const err = new Error((dados && dados.erro) || "Não consegui corrigir agora. Tente de novo em instantes.");
    err.codigo = dados && dados.codigo;
    err.status = resposta.status;
    throw err;
  }
  return dados;
}

async function atualizarCota() {
  if (!window.VD_AUTH || !window.VD_AUTH.user) return cotaAtual;
  try {
    const dados = await chamarServidor({ acao: "cota" });
    aplicarCota(dados.cota);
  } catch (e) {
    console.warn("[ia] não consegui ler a cota:", e);
  }
  return cotaAtual;
}

function esperarUsuarioEAtualizarCota() {
  if (window.VD_AUTH && window.VD_AUTH.user) {
    atualizarCota();
    return;
  }
  setTimeout(esperarUsuarioEAtualizarCota, 400);
}
esperarUsuarioEAtualizarCota();

// ---------- Erros ----------

function erroLegivel(err) {
  if (err && err.message && err.codigo) return err.message;

  const texto = String((err && (err.message || err.code)) || err || "");

  if (/app.?check|inactive|PERMISSION_DENIED|403/i.test(texto)) {
    return (
      "A correção por IA ainda não está liberada neste projeto. Falta ligar o App Check " +
      "no console do Firebase."
    );
  }
  if (/quota|RESOURCE_EXHAUSTED|429|limite/i.test(texto)) {
    return mensagemLimite();
  }
  if (/network|fetch|offline|Failed to fetch/i.test(texto)) {
    return "Sem conexão com a internet. Sua resposta continua salva neste aparelho.";
  }
  if (/SAFETY|blocked|BLOCKLIST|PROHIBITED/i.test(texto)) {
    return (
      "O corretor recusou este texto pelos filtros de conteúdo do Google. Se o tema é " +
      "sensível e o texto é legítimo, reformule a passagem mais crua e peça de novo."
    );
  }
  return "Não consegui corrigir agora. Tente de novo em instantes.";
}

function contarPalavras(texto) {
  const limpo = (texto || "").trim();
  return limpo ? limpo.split(/\s+/).length : 0;
}

// Barreiras que valem para os dois corretores, checadas antes de gastar cota.
function checarPreCondicoes(texto, minimoPalavras, maximoPalavras, rotuloLongo) {
  if (!window.VD_AUTH || !window.VD_AUTH.user) {
    return { ok: false, motivo: "sem-usuario", mensagem: "Entre na sua conta pra usar a correção." };
  }
  if (!appCheckPronto) {
    return {
      ok: false,
      motivo: "sem-appcheck",
      mensagem:
        "A correção por IA ainda não foi ligada neste app (falta a chave do App Check em " +
        "firebase-init.js).",
    };
  }
  const palavras = contarPalavras(texto);
  if (palavras < minimoPalavras) {
    return {
      ok: false,
      motivo: "curto",
      mensagem:
        "Escreva pelo menos " + minimoPalavras + " palavras antes de pedir correção — " +
        "com " + palavras + " não há o que corrigir.",
    };
  }
  if (palavras > maximoPalavras) {
    return {
      ok: false,
      motivo: "longo",
      mensagem: rotuloLongo,
    };
  }
  if (cotaAtual && restantesHoje() <= 0) {
    return {
      ok: false,
      motivo: "limite",
      mensagem: mensagemLimite(),
    };
  }
  return { ok: true };
}

// Normaliza um eixo da rubrica. Mesma disciplina que `executar` já aplica aos
// critérios: o schema garante o FORMATO, não a sanidade.
function normalizarEixo(eixo, recebido) {
  const bruto = recebido || {};
  const escolhida = RUBRICA.banda(eixo.chave, bruto.banda);
  if (!escolhida) return null; // eixo inválido derruba a NOTA, não a correção inteira

  let b = escolhida;
  const evidencia = String(bruto.evidencia || "").slice(0, 200).trim();

  // Banda sem citação é opinião, então ela cai um degrau. Quem já está no
  // degrau mais baixo fica onde está — não há para onde cair.
  //
  // E o degrau de baixo NUNCA pode ser "anulado". Essa banda zera a redação
  // inteira e acusa o aluno de ter usado modelo pronto da internet ou de
  // displicência deliberada — o próprio descritor dela diz que "exige evidência
  // forte". Chegar nela por FALTA de evidência é o contrário do que ela pede.
  // Pior: a evidência vazia é provável justamente aí, porque REGRAS_COMUNS
  // ensina que ausência no texto se anota sem citação, e "anulado"/"inadequado"
  // descrevem ausências. Um corretor coerente com a instrução zeraria a prova
  // sem querer.
  if (!evidencia) {
    const i = eixo.bandas.indexOf(b);
    if (i > 0 && eixo.bandas[i - 1].chave !== "anulado") b = eixo.bandas[i - 1];
  }

  // Marcador que não pertence à banda ESCOLHIDA é descartado, sem derrubar o
  // eixo: o defeito pode ser real e a banda também.
  //
  // Validamos contra a banda escolhida, e não contra a rebaixada: os marcadores
  // são a resposta a "por que esta banda, e não a de cima", e o modelo os
  // escolheu olhando para a dele. Validá-los contra a banda rebaixada apagava
  // TODOS eles — e o eixo terminava com nota pior, sem citação e sem marcador,
  // ou seja: sumia o porquê exatamente quando a nota piorava.
  const validos = escolhida.marcadores.map((m) => m.chave);
  const marcadores = (Array.isArray(bruto.marcadores) ? bruto.marcadores : [])
    .filter((chave, i, arr) => validos.indexOf(chave) >= 0 && arr.indexOf(chave) === i)
    .slice(0, 3)
    .map((chave) => escolhida.marcadores.find((m) => m.chave === chave));

  return {
    banda: b.chave,
    rotuloBanda: b.rotulo,
    marcadores: marcadores,
    evidencia: evidencia,
    comentario: String(bruto.comentario || "").slice(0, 400),
  };
}

// Um eixo que não validou vira `null` DENTRO da rubrica, e não uma rubrica
// `null` inteira. A diferença é a tela: com `rubrica: null`, app.js não
// desenhava nada — nem os eixos que vieram bons, nem os critérios de conteúdo,
// nem o recado de "faltou rubrica" — e a correção anterior, essa sim completa,
// era sobrescrita pela inválida. O aluno gastava uma correção, perdia a que
// já tinha e não via explicação nenhuma.
//
// Com os eixos parciais preservados, VD_RUBRICA.calcular continua recusando
// (ok:false, nota:null), que é o certo — nota parcial seria nota inventada —,
// e o recado sobre a rubrica incompleta finalmente tem por onde aparecer.
function normalizarRubrica(bruta) {
  const dados = bruta || {};
  const saida = {};
  for (const eixo of RUBRICA.EIXOS) {
    saida[eixo.chave] = normalizarEixo(eixo, dados[eixo.chave]);
  }
  return saida;
}

// Normaliza o JSON do servidor. O schema garante o FORMATO, não a sanidade:
// o índice pode vir fora da lista e a citação pode vir maior do que o pedido.
function normalizarCorrecao(dados, totalCriterios, medidas) {
  const porIndice = new Map();
  (dados.criterios || []).forEach((c) => {
    const i = Number(c.indice);
    if (!Number.isInteger(i) || i < 0 || i >= totalCriterios) return;
    if (porIndice.has(i)) return;
    porIndice.set(i, {
      indice: i,
      veredito: ["cumprido", "parcial", "nao_cumprido"].includes(c.veredito)
        ? c.veredito
        : "parcial",
      evidencia: c.veredito === "nao_cumprido" ? "" : String(c.evidencia || "").slice(0, 200),
      comentario: String(c.comentario || "").slice(0, 400),
    });
  });

  const criterios = [];
  for (let i = 0; i < totalCriterios; i++) {
    criterios.push(
      porIndice.get(i) || {
        indice: i,
        veredito: "parcial",
        evidencia: "",
        comentario: "O corretor não se pronunciou sobre este ponto. Peça a correção de novo.",
      }
    );
  }

  if (!medidas) {
    return {
      criterios: criterios,
      faixa: ["competitiva", "precisa_ajuste", "refazer"].includes(dados.faixa)
        ? dados.faixa
        : "precisa_ajuste",
      erroMaisCaro: String(dados.erroMaisCaro || "").slice(0, 400),
      oQueFazer: String(dados.oQueFazer || "").slice(0, 600),
      quando: Date.now(),
      modelo: MODELO,
    };
  }

  const rubrica = normalizarRubrica(dados.rubrica);
  const detalhe = RUBRICA.calcular({
    rubrica: rubrica,
    palavras: medidas.palavras,
    temTitulo: medidas.temTitulo,
    formato: medidas.formato,
  });

  return {
    criterios: criterios,
    rubrica: rubrica,
    nota: detalhe.ok ? detalhe.nota : null,
    notaDetalhe: detalhe,
    faixa: detalhe.faixa || "precisa_ajuste",
    erroMaisCaro: String(dados.erroMaisCaro || "").slice(0, 400),
    oQueFazer: String(dados.oQueFazer || "").slice(0, 600),
    quando: Date.now(),
    modelo: MODELO,
  };
}

// ---------- Os dois corretores ----------

async function corrigirDissertativa(entrada) {
  const questao = entrada.questao || {};
  const item = entrada.item || {};
  const resposta = entrada.resposta || "";
  const pontos = item.pontosEsperados || [];

  const pre = checarPreCondicoes(
    resposta,
    MINIMO_PALAVRAS_DISSERT,
    MAXIMO_PALAVRAS_DISSERT,
    "A dissertativa passou de 500 palavras. Encurte o texto e peça de novo."
  );
  if (!pre.ok) return { ok: false, motivo: pre.motivo, mensagem: pre.mensagem };

  try {
    const dados = await chamarServidor({
      tipo: "dissertativa",
      texto: resposta,
      area: questao.area || "",
      textoApoio: questao.texto_apoio || "",
      comando: item.comando || "",
      quantidadeExigida: item.quantidadeExigida || "",
      pontosEsperados: pontos,
    });
    return { ok: true, correcao: normalizarCorrecao(dados.dados, pontos.length) };
  } catch (err) {
    console.warn("[ia] falha ao corrigir dissertativa:", err);
    return { ok: false, motivo: err.codigo || "erro", mensagem: erroLegivel(err) };
  }
}

async function corrigirRedacao(entrada) {
  if (!RUBRICA) {
    return {
      ok: false,
      motivo: "sem-rubrica",
      mensagem:
        "A correção de redação não carregou direito neste aparelho (falta a rubrica). " +
        "Recarregue a página; se continuar, seu texto segue salvo aqui.",
    };
  }

  const proposta = entrada.proposta || {};
  const texto = entrada.texto || "";
  const titulo = String(entrada.titulo || "").trim();
  const pontos = proposta.pontosEsperados || [];

  const pre = checarPreCondicoes(
    texto,
    MINIMO_PALAVRAS_REDACAO,
    MAXIMO_PALAVRAS_REDACAO,
    "A redação passou de 1.200 palavras. Encurte o texto e peça de novo."
  );
  if (!pre.ok) return { ok: false, motivo: pre.motivo, mensagem: pre.mensagem };

  const palavras = contarPalavras(texto);
  const f = RUBRICA.formato(entrada.formato);

  try {
    const dados = await chamarServidor({
      tipo: "redacao",
      texto: texto,
      tema: proposta.tema || "",
      titulo: titulo,
      formato: f.chave,
      modelo: proposta.modelo || "",
      textoApoio: proposta.texto_apoio || "",
      comando: proposta.comando || "",
      pontosEsperados: pontos,
    });
    return {
      ok: true,
      correcao: normalizarCorrecao(dados.dados, pontos.length, {
        palavras: palavras,
        temTitulo: Boolean(titulo),
        formato: f.chave,
      }),
    };
  } catch (err) {
    console.warn("[ia] falha ao corrigir redação:", err);
    return { ok: false, motivo: err.codigo || "erro", mensagem: erroLegivel(err) };
  }
}

window.VD_IA = {
  LIMITE_DIARIO: LIMITE_TRIAL_DIA,
  limiteDiario: limiteDiario,
  MINIMO_PALAVRAS_DISSERT: MINIMO_PALAVRAS_DISSERT,
  MINIMO_PALAVRAS_REDACAO: MINIMO_PALAVRAS_REDACAO,
  MAXIMO_PALAVRAS_DISSERT: MAXIMO_PALAVRAS_DISSERT,
  MAXIMO_PALAVRAS_REDACAO: MAXIMO_PALAVRAS_REDACAO,
  restantesHoje: restantesHoje,
  mensagemLimite: mensagemLimite,
  atualizarCota: atualizarCota,
  pronto: appCheckPronto,
  corrigirDissertativa: corrigirDissertativa,
  corrigirRedacao: corrigirRedacao,
};
