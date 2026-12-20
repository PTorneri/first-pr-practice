// Correção por IA no servidor: autenticação, cota e chamada ao Gemini.
//
// O navegador deixa de falar com o modelo. Quem chama é esta função, com a
// chave no Secret Manager, depois de reservar a cota numa transação do
// Firestore. Sem isso o LIMITE_DIARIO do localStorage era um pedido educado:
// qualquer um o apagava e gastava a conta do projeto.
//
// O formato HTTP é o mesmo de criarCheckout: onRequest, Bearer com o ID token
// do Firebase Auth, e-mail verificado, CORS na mão. Callable exigiria o SDK
// de Functions no cliente; o app já sabe fazer fetch autenticado.

const {
  contarPalavras,
  maxPalavras,
  minPalavras,
  montarPedido,
  corpoGemini,
  MODELO,
} = require("./ia-prompt");

const TESTE_DIAS = 7;
const FUSO = "America/Sao_Paulo";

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

const ORIGENS_PERMITIDAS = [
  "https://sagaxedu.com.br",
  "https://www.sagaxedu.com.br",
  "https://ptorneri.github.io",
  "http://localhost:8844",
  "http://127.0.0.1:8844",
];

function origemPermitida(origem) {
  if (!origem) return false;
  if (ORIGENS_PERMITIDAS.indexOf(origem) !== -1) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origem);
}

function aplicarCors(req, res) {
  const origem = req.headers.origin;
  if (origemPermitida(origem)) {
    res.set("Access-Control-Allow-Origin", origem);
    res.set("Vary", "Origin");
  }
  res.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Firebase-AppCheck");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
}

function lerBearer(req) {
  const h = (req.headers && (req.headers.authorization || req.headers.Authorization)) || "";
  if (typeof h !== "string" || h.indexOf("Bearer ") !== 0) return "";
  return h.slice(7).trim();
}

function lerAppCheck(req) {
  const h =
    (req.headers && (req.headers["x-firebase-appcheck"] || req.headers["X-Firebase-AppCheck"])) ||
    "";
  return typeof h === "string" ? h.trim() : "";
}

function normalizarEmail(bruto) {
  const e = String(bruto || "")
    .trim()
    .toLowerCase();
  if (!e) return null;
  if (!/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(e)) return null;
  return e;
}

function paraMillis(v) {
  if (!v) return 0;
  if (typeof v === "number") return v;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v === "string") {
    const t = Date.parse(v);
    return isNaN(t) ? 0 : t;
  }
  return 0;
}

// Mesma régua de assinatura.js: `ativa` explícito, e expiraEm no passado
// derruba mesmo com ativa true. Sem prazo (cortesia) continua valendo.
function assinaturaAtiva(dados, agora) {
  if (!dados || dados.ativa !== true) return false;
  const expiraEm = paraMillis(dados.expiraEm);
  if (expiraEm && expiraEm <= agora) return false;
  return true;
}

function partesBRT(agora) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: FUSO,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const dia = fmt.format(new Date(agora));
  return { dia: dia, mes: dia.slice(0, 7) };
}

function mapaNumero(obj) {
  return obj && typeof obj === "object" ? obj : {};
}

function podarMapa(mapa, manter) {
  const saida = {};
  Object.keys(mapa).forEach((k) => {
    if (manter(k)) saida[k] = mapa[k];
  });
  return saida;
}

function cotaDe(plano, dados, agora) {
  const { dia, mes } = partesBRT(agora);
  const diario = Number(mapaNumero(dados.diario)[dia] || 0);
  const mensal = Number(mapaNumero(dados.mensal)[mes] || 0);
  const trialTotal = Number(dados.trial_total || 0);

  if (plano === "trial") {
    const restDia = Math.max(0, LIMITE_TRIAL_DIA - diario);
    const restTotal = Math.max(0, LIMITE_TRIAL_TOTAL - trialTotal);
    return {
      plano: "trial",
      restantesHoje: Math.min(restDia, restTotal),
      restantesPeriodo: restTotal,
      limiteDiario: LIMITE_TRIAL_DIA,
      limitePeriodo: LIMITE_TRIAL_TOTAL,
      usadasHoje: diario,
      usadasPeriodo: trialTotal,
    };
  }

  const restDia = Math.max(0, LIMITE_PAGO_DIA - diario);
  const restMes = Math.max(0, LIMITE_PAGO_MES - mensal);
  return {
    plano: "pago",
    restantesHoje: Math.min(restDia, restMes),
    restantesPeriodo: restMes,
    limiteDiario: LIMITE_PAGO_DIA,
    limitePeriodo: LIMITE_PAGO_MES,
    usadasHoje: diario,
    usadasPeriodo: mensal,
  };
}

function mensagemLimite(plano, dados, agora) {
  const cota = cotaDe(plano, dados, agora);
  if (plano === "trial") {
    if (cota.restantesPeriodo <= 0) return MSG_LIMITE_TRIAL;
    return MSG_LIMITE_TRIAL_DIA;
  }
  return MSG_LIMITE_PAGO;
}

function erroHttp(status, codigo, mensagem, extra) {
  const err = new Error(mensagem);
  err.status = status;
  err.codigo = codigo;
  err.extra = extra || null;
  return err;
}

// Reserva a cota ANTES de chamar o Gemini. Sem rollback se a API falhar:
// o pedido pode ter sido cobrado mesmo com erro de rede ou JSON truncado, e
// devolver o crédito abriria uma tempestade de retries pagos. É a mesma
// disciplina que o cliente já tinha — contar na saída, não no sucesso.
async function reservarCota(db, uid, plano, agora) {
  const ref = db.collection("uso_ia").doc(uid);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const dados = snap.exists ? snap.data() || {} : {};
    const { dia, mes } = partesBRT(agora);
    const diarioMap = Object.assign({}, mapaNumero(dados.diario));
    const mensalMap = Object.assign({}, mapaNumero(dados.mensal));
    const diario = Number(diarioMap[dia] || 0);
    const mensal = Number(mensalMap[mes] || 0);
    const trialTotal = Number(dados.trial_total || 0);

    if (plano === "trial") {
      if (trialTotal >= LIMITE_TRIAL_TOTAL || diario >= LIMITE_TRIAL_DIA) {
        throw erroHttp(429, "limite", mensagemLimite(plano, dados, agora), {
          cota: cotaDe(plano, dados, agora),
        });
      }
    } else if (diario >= LIMITE_PAGO_DIA || mensal >= LIMITE_PAGO_MES) {
      throw erroHttp(429, "limite", mensagemLimite(plano, dados, agora), {
        cota: cotaDe(plano, dados, agora),
      });
    }

    diarioMap[dia] = diario + 1;
    mensalMap[mes] = mensal + 1;

    const corteDia = partesBRT(agora - 14 * 86400000).dia;
    const corteMes = partesBRT(agora - 70 * 86400000).mes;

    const novo = {
      diario: podarMapa(diarioMap, (k) => k >= corteDia),
      mensal: podarMapa(mensalMap, (k) => k >= corteMes),
      trial_total: plano === "trial" ? trialTotal + 1 : trialTotal,
      atualizadoEm: agora,
    };
    tx.set(ref, novo, { merge: true });
    return cotaDe(plano, novo, agora);
  });
}

async function lerCota(db, uid, plano, agora) {
  const snap = await db.collection("uso_ia").doc(uid).get();
  const dados = snap.exists ? snap.data() || {} : {};
  return cotaDe(plano, dados, agora);
}

async function determinarPlano({ db, email, usuarioAuth, agora }) {
  const snap = await db.collection("assinaturas").doc(email).get();
  const dados = snap.exists ? snap.data() : null;
  if (assinaturaAtiva(dados, agora)) return "pago";

  const criado = usuarioAuth && usuarioAuth.metadata && usuarioAuth.metadata.creationTime;
  const nasceu = criado ? Date.parse(criado) : NaN;
  if (!isNaN(nasceu) && agora < nasceu + TESTE_DIAS * 86400000) return "trial";
  return null;
}

function validarEntrada(corpo) {
  const tipo = corpo && corpo.tipo;
  if (tipo !== "dissertativa" && tipo !== "redacao") {
    throw erroHttp(400, "invalid-argument", "Tipo de correção inválido.");
  }
  const texto = String((corpo && corpo.texto) || "");
  const palavras = contarPalavras(texto);
  const minimo = minPalavras(tipo);
  const maximo = maxPalavras(tipo);
  if (palavras < minimo) {
    throw erroHttp(
      400,
      "invalid-argument",
      "Escreva pelo menos " + minimo + " palavras antes de pedir correção."
    );
  }
  if (palavras > maximo) {
    throw erroHttp(
      400,
      "invalid-argument",
      tipo === "redacao"
        ? "A redação passou de 1.200 palavras. Encurte o texto e peça de novo."
        : "A dissertativa passou de 500 palavras. Encurte o texto e peça de novo."
    );
  }
  const pontos = corpo && corpo.pontosEsperados;
  if (!Array.isArray(pontos) || pontos.length === 0) {
    throw erroHttp(400, "invalid-argument", "A grade de correção veio vazia.");
  }
  return { tipo: tipo, texto: texto, palavras: palavras };
}

async function chamarGemini({ apiKey, pedido, fetchImpl }) {
  if (!apiKey) {
    throw erroHttp(500, "indisponivel", "A correção por IA não está configurada neste projeto.");
  }
  const fetchFn = fetchImpl || fetch;
  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(pedido.modelo) +
    ":generateContent";
  const resposta = await fetchFn(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(corpoGemini(pedido)),
  });
  const json = await resposta.json().catch(() => ({}));
  if (!resposta.ok) {
    const texto = JSON.stringify(json);
    if (resposta.status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(texto)) {
      throw erroHttp(429, "cota-google", "A cota do Google para correção por IA acabou. Tente de novo mais tarde.");
    }
    throw erroHttp(502, "gemini", "Não consegui corrigir agora. Tente de novo em instantes.");
  }
  const partes =
    json &&
    json.candidates &&
    json.candidates[0] &&
    json.candidates[0].content &&
    json.candidates[0].content.parts;
  const bruto = partes && partes[0] && partes[0].text ? String(partes[0].text) : "";
  if (!bruto) {
    throw erroHttp(502, "gemini", "O corretor devolveu uma resposta vazia. Tente de novo em instantes.");
  }
  try {
    return JSON.parse(bruto);
  } catch (e) {
    throw erroHttp(502, "gemini", "O corretor devolveu uma resposta ilegível. Tente de novo em instantes.");
  }
}

async function autenticar(req, deps) {
  const tokenJwt = lerBearer(req);
  if (!tokenJwt) throw erroHttp(401, "unauthenticated", "Entre na sua conta pra usar a correção.");

  let usuario;
  try {
    usuario = await deps.verifyIdToken(tokenJwt);
  } catch (e) {
    throw erroHttp(401, "unauthenticated", "Sessão inválida. Entre de novo para corrigir.");
  }
  if (!usuario || !usuario.uid) {
    throw erroHttp(401, "unauthenticated", "Sessão inválida. Entre de novo para corrigir.");
  }
  if (usuario.email_verified !== true) {
    throw erroHttp(401, "unauthenticated", "Confirme o e-mail da conta para usar a correção.");
  }
  const email = normalizarEmail(usuario.email);
  if (!email) throw erroHttp(400, "invalid-argument", "A conta não tem e-mail utilizável.");
  return { usuario: usuario, email: email };
}

// App Check já está inicializado no cliente (firebase-init.js). A imposição
// no console do Firebase continua valendo para o AI Logic; nesta função a
// verificação é feita aqui, no código, para o token inválido cair mesmo que
// a imposição do console ainda não cubra Cloud Functions.
//
// Token AUSENTE não derruba o pedido: o cache de 10 minutos do GitHub Pages
// pode servir um ia.js antigo no intervalo do deploy, e o checkout atual
// também não exige App Check. Token PRESENTE e inválido é recusado.
async function checarAppCheck(req, deps) {
  const token = lerAppCheck(req);
  if (!token) {
    if (deps.logger) deps.logger.warn("[ia] pedido sem App Check");
    return { presente: false, ok: true };
  }
  if (!deps.verifyAppCheck) return { presente: true, ok: true };
  try {
    await deps.verifyAppCheck(token);
    return { presente: true, ok: true };
  } catch (e) {
    throw erroHttp(401, "app-check", "Não consegui confirmar que o pedido veio do app. Recarregue a página.");
  }
}

async function tratarCorrigirIA(req, res, deps) {
  aplicarCors(req, res);
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ erro: "metodo nao permitido" });
    return;
  }

  const agora = typeof deps.agora === "function" ? deps.agora() : deps.agora || Date.now();

  try {
    await checarAppCheck(req, deps);
    const { usuario, email } = await autenticar(req, deps);
    const registro = await deps.getUser(usuario.uid);
    const plano = await determinarPlano({
      db: deps.db,
      email: email,
      usuarioAuth: registro,
      agora: agora,
    });
    if (!plano) {
      throw erroHttp(
        403,
        "sem-acesso",
        "A correção por IA vale no teste de 7 dias e na assinatura. Assine a Sagax para continuar."
      );
    }

    const corpo = req.body || {};
    if (corpo.acao === "cota") {
      const cota = await lerCota(deps.db, usuario.uid, plano, agora);
      res.status(200).json({ ok: true, cota: cota });
      return;
    }

    validarEntrada(corpo);
    const pedido = montarPedido(corpo.tipo, corpo);
    const cota = await reservarCota(deps.db, usuario.uid, plano, agora);

    let dados;
    try {
      dados = await chamarGemini({
        apiKey: deps.getApiKey(),
        pedido: pedido,
        fetchImpl: deps.fetchImpl,
      });
    } catch (err) {
      if (deps.logger) {
        deps.logger.error("[ia] falha no Gemini depois de reservar cota", {
          uid: usuario.uid,
          tipo: corpo.tipo,
          erro: err.message,
        });
      }
      throw err;
    }

    res.status(200).json({
      ok: true,
      dados: dados,
      cota: cota,
      modelo: MODELO,
      maxOutputTokens: pedido.maxOutputTokens,
    });
  } catch (err) {
    const status = err.status || 500;
    if (!err.status && deps.logger) {
      deps.logger.error("[ia] falha inesperada", { erro: err.message });
    }
    res.status(status).json({
      ok: false,
      codigo: err.codigo || "erro",
      erro: err.message || "Não consegui corrigir agora. Tente de novo em instantes.",
      cota: err.extra && err.extra.cota ? err.extra.cota : undefined,
    });
  }
}

module.exports = {
  tratarCorrigirIA,
  reservarCota,
  cotaDe,
  determinarPlano,
  assinaturaAtiva,
  partesBRT,
  validarEntrada,
  autenticar,
  MSG_LIMITE_TRIAL,
  MSG_LIMITE_PAGO,
  MSG_LIMITE_TRIAL_DIA,
  LIMITE_TRIAL_DIA,
  LIMITE_TRIAL_TOTAL,
  LIMITE_PAGO_DIA,
  LIMITE_PAGO_MES,
  TESTE_DIAS,
};
