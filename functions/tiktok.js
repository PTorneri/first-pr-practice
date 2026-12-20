// A parte do envio ao TikTok que não fala com ninguém: decidir se o evento é
// uma conversão, gerar o hash do e-mail e montar o corpo.
//
// Separado da Cloud Function de propósito. É aqui que um erro custa dinheiro —
// uma renovação contada como venda nova infla o ROAS todo mês —, e só o que é
// puro dá para testar sem emulador. Ver tiktok.test.js.

const crypto = require("crypto");

const ENDPOINT = "https://business-api.tiktok.com/open_api/v1.3/event/track/";

// O pixel é público: ele vai no HTML servido. Quem é segredo é o token de
// acesso, e esse mora no Secret Manager (TIKTOK_TOKEN).
const PIXEL = "DA2VL8JC77U74CG8DEO0";

// Recompra de 90 dias de quem já pagou NÃO volta a contar como conversão.
const ENVIAR_RECOMPRA = false;

function deveEnviar(marca) {
  if (!marca) return false;
  if (marca.primeiraCompra !== true) {
    if (ENVIAR_RECOMPRA && marca.tipoConversao === "recompra") {
      return marca.acao === "liberar" || marca.acao === "assinatura-cobranca";
    }
    return false;
  }
  return marca.acao === "liberar" || marca.acao === "assinatura-cobranca";
}

function hashEmail(email) {
  return crypto
    .createHash("sha256")
    .update(String(email).trim().toLowerCase(), "utf8")
    .digest("hex");
}

function hashUid(uid) {
  return crypto.createHash("sha256").update(String(uid), "utf8").digest("hex");
}

const OFERTAS = {
  gmrnc42: "plano-90-dias",
  rddoaeh: "plano-mensal",
  "plano-90-dias": "plano-90-dias",
  "plano-mensal": "plano-mensal",
  noventa: "plano-90-dias",
  mensal: "plano-mensal",
};

function idDoPlano(oferta) {
  if (!oferta) return "sagax-assinatura";
  return OFERTAS[oferta] || String(oferta);
}

function conversaoIdDe(marca) {
  if (marca && marca.conversaoId) return String(marca.conversaoId);
  const acao = marca && marca.acao;
  const oferta = marca && (marca.oferta || marca.plano);
  const mensal = oferta === "plano-mensal" || oferta === "mensal" || acao === "assinatura-cobranca";
  if (mensal && marca && marca.assinaturaId && marca.primeiraCompra === true) {
    return "mp:sub:" + String(marca.assinaturaId) + ":primeira";
  }
  if (marca && marca.transacao && !mensal) {
    return "mp:pay:" + String(marca.transacao);
  }
  if (marca && marca.email) return "email:" + hashEmail(marca.email);
  return marca && marca.transacao ? String(marca.transacao) : "sem-id";
}

function montarCorpo({
  email,
  uid,
  transacao,
  conversaoId,
  valor,
  moeda,
  em,
  oferta,
  codigoDeTeste,
  ttclid,
  ttp,
  ip,
  userAgent,
  consentAds,
}) {
  const evento = {
    event: "CompletePayment",
    event_time: Math.floor(em / 1000),
    event_id: String(conversaoId || transacao),
    user: { email: hashEmail(email) },
  };

  if (uid) evento.user.external_id = hashUid(uid);

  // Sem consentimento de anúncio, só o mínimo para casar a venda: e-mail
  // (e uid) com hash. ttclid, ttp, IP e user agent ficam de fora.
  if (consentAds === "sim") {
    if (ttclid) evento.user.ttclid = String(ttclid);
    if (ttp) evento.user.ttp = String(ttp);
    if (ip) evento.user.ip = String(ip);
    if (userAgent) evento.user.user_agent = String(userAgent);
  }

  evento.properties = {
    content_type: "product",
    content_id: idDoPlano(oferta),
  };

  if (valor !== null && valor !== undefined && !Number.isNaN(Number(valor))) {
    evento.properties.value = Number(valor);
    evento.properties.currency = moeda || "BRL";
  }

  const corpo = { event_source: "web", event_source_id: PIXEL, data: [evento] };

  if (codigoDeTeste) corpo.test_event_code = String(codigoDeTeste);

  return corpo;
}

async function enviar(corpo, token, fetchImpl) {
  const buscar = fetchImpl || fetch;
  try {
    const resposta = await buscar(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Access-Token": token,
      },
      body: JSON.stringify(corpo),
    });
    const texto = await resposta.text();
    let json = null;
    try {
      json = texto ? JSON.parse(texto) : null;
    } catch (e) {
      json = null;
    }
    const sucesso = !!(resposta.ok && json && json.code === 0);
    return {
      ok: sucesso,
      http: resposta.status,
      status: resposta.status,
      code: json && json.code != null ? json.code : null,
      message: json && json.message ? json.message : null,
      requestId: json && (json.request_id || json.requestId) ? (json.request_id || json.requestId) : null,
      corpo: texto,
    };
  } catch (err) {
    return {
      ok: false,
      http: 0,
      status: 0,
      code: null,
      message: String(err && err.message),
      requestId: null,
      corpo: String(err && err.message),
    };
  }
}

module.exports = {
  ENDPOINT,
  PIXEL,
  ENVIAR_RECOMPRA,
  deveEnviar,
  hashEmail,
  hashUid,
  conversaoIdDe,
  montarCorpo,
  enviar,
};
