// Mercado Pago: criação de checkout e webhook.
//
// Este arquivo concentra a lógica testável. O index.js só embrulha as duas
// funções HTTP com região, secrets e CORS. A Cakto continua em index.js,
// intacta, para os assinantes mensais que ainda estão nela durante a troca.
//
// ---------- Por que o e-mail não vai cru em external_reference ----------
//
// O Checkout Pro recusa `@` e `.` nesse campo (só letras, números, hífen e
// underscore, no máximo 64 caracteres). A API de assinaturas recusa dado
// pessoal, e e-mail entra nessa lista. O e-mail normalizado da conta Google
// vai em metadata.email, em payer.email / payer_email, e — quando cabe —
// em hexadecimal no external_reference do Checkout Pro. Nas assinaturas o
// external_reference é um id opaco, e o e-mail mora em mpReferencias/{id}.
// Na ativação a ordem é: metadata, referência gravada, hex, payer.

const crypto = require("crypto");
const tiktok = require("./tiktok");

const MP_API = "https://api.mercadopago.com";
const APP_URL = "https://sagaxedu.com.br/";
const WEBHOOK_URL =
  "https://southamerica-east1-app-fgv-insper.cloudfunctions.net/mercadopagoWebhook";

const PLANO_NOVENTA = {
  id: "noventa",
  oferta: "plano-90-dias",
  titulo: "sagax — 90 dias",
  valor: 49.99,
  dias: 90,
};

const PLANO_MENSAL = {
  id: "mensal",
  oferta: "plano-mensal",
  titulo: "sagax — mensal",
  valor: 19.99,
};

const GRACA_RENOVACAO_MS = 2 * 86400000;
const DIAS_ASSINATURA_FALLBACK = 30;
const MOEDA_ESPERADA = "BRL";

const ORIGENS_PERMITIDAS = [
  "https://sagaxedu.com.br",
  "https://www.sagaxedu.com.br",
  "https://ptorneri.github.io",
  "http://localhost:8844",
  "http://127.0.0.1:8844",
];

function normalizarEmail(bruto) {
  const e = String(bruto || "").trim().toLowerCase();
  if (!e) return null;
  if (!/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(e)) return null;
  return e;
}

function novaValidade(dias, expiraAtual, agora) {
  const t = agora || Date.now();
  return Math.max(t, expiraAtual || 0) + dias * 86400000;
}

function paraMillisISO(v) {
  if (!v) return 0;
  const t = Date.parse(v);
  return isNaN(t) ? 0 : t;
}

const MAX_ATRIB = 512;
const CAMPOS_UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];

function sanitizarTexto(valor, max) {
  if (valor == null) return "";
  const s = String(valor).trim();
  if (!s) return "";
  const teto = max || MAX_ATRIB;
  return s.length > teto ? s.slice(0, teto) : s;
}

function sanitizarTtclid(valor) {
  const s = sanitizarTexto(valor);
  if (!s || !/^[A-Za-z0-9._-]+$/.test(s)) return "";
  return s;
}

function sanitizarToque(bruto) {
  if (!bruto || typeof bruto !== "object") return null;
  const out = {};
  const ttclid = sanitizarTtclid(bruto.ttclid);
  if (ttclid) out.ttclid = ttclid;
  CAMPOS_UTM.forEach((campo) => {
    const v = sanitizarTexto(bruto[campo]);
    if (v) out[campo] = v;
  });
  const landing = sanitizarTexto(bruto.landing);
  if (landing) out.landing = landing;
  const referrer = sanitizarTexto(bruto.referrer);
  if (referrer) out.referrer = referrer;
  const em = Number(bruto.em);
  if (em && !isNaN(em)) out.em = em;
  return Object.keys(out).length ? out : null;
}

function sanitizarAtribuicao(bruto) {
  if (!bruto || typeof bruto !== "object") return null;
  const out = {};
  const primeiro = sanitizarToque(bruto.primeiroToque);
  const ultimo = sanitizarToque(bruto.ultimoToque);
  if (primeiro) out.primeiroToque = primeiro;
  if (ultimo) out.ultimoToque = ultimo;
  const ttp = sanitizarTexto(bruto.ttp);
  if (ttp) out.ttp = ttp;
  const consent = sanitizarTexto(bruto.consentAds, 16);
  if (consent === "sim" || consent === "nao") out.consentAds = consent;
  const pagina = sanitizarTexto(bruto.pagina);
  if (pagina) out.pagina = pagina;
  return Object.keys(out).length ? out : null;
}

function ipDoPedido(req) {
  const xf = req && req.headers && (req.headers["x-forwarded-for"] || req.headers["X-Forwarded-For"]);
  if (xf) {
    const primeiro = String(xf).split(",")[0].trim();
    if (primeiro) return sanitizarTexto(primeiro, 64);
  }
  if (req && req.ip) return sanitizarTexto(req.ip, 64);
  return "";
}

function userAgentDoPedido(req) {
  const ua = req && req.headers && (req.headers["user-agent"] || req.headers["User-Agent"]);
  return sanitizarTexto(ua, MAX_ATRIB);
}

function ehIpnLegado(req) {
  const q = (req && req.query) || {};
  const topic = String(q.topic || "").trim();
  const id = q.id;
  const headers = (req && req.headers) || {};
  const temV2 = !!(headers["x-signature"] || headers["x-request-id"]);
  if (temV2) return false;
  if (!id) return false;
  return topic === "merchant_order" || topic === "payment";
}

function utmDeToque(toque) {
  if (!toque) return null;
  const utm = {};
  CAMPOS_UTM.forEach((campo) => {
    if (toque[campo]) utm[campo] = toque[campo];
  });
  return Object.keys(utm).length ? utm : null;
}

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
  res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
}

// ---------- Assinatura do webhook ----------
//
// Manifesto oficial: id:{data.id};request-id:{x-request-id};ts:{ts};
// Segmento ausente sai inteiro. data.id alfanumérico entra em minúsculas.
// A fonte preferida de data.id é a query string, como o SDK oficial.

function parseXSignature(header) {
  const partes = { ts: "", v1: "" };
  String(header || "")
    .split(",")
    .forEach((p) => {
      const i = p.indexOf("=");
      if (i === -1) return;
      const chave = p.slice(0, i).trim();
      const valor = p.slice(i + 1).trim();
      if (chave === "ts" || chave === "v1") partes[chave] = valor;
    });
  return partes;
}

function dataIdParaManifesto(dataId) {
  if (dataId == null || dataId === "") return "";
  const s = String(dataId);
  if (/^[a-zA-Z0-9]+$/.test(s)) return s.toLowerCase();
  return s;
}

function montarManifesto({ dataId, requestId, ts }) {
  let manifesto = "";
  const id = dataIdParaManifesto(dataId);
  if (id) manifesto += "id:" + id + ";";
  if (requestId) manifesto += "request-id:" + requestId + ";";
  if (ts) manifesto += "ts:" + ts + ";";
  return manifesto;
}

function verificarAssinatura({ xSignature, xRequestId, dataId, secret }) {
  if (!secret || !xSignature) return false;
  const { ts, v1 } = parseXSignature(xSignature);
  if (!ts || !v1) return false;
  const manifesto = montarManifesto({
    dataId: dataId,
    requestId: xRequestId,
    ts: ts,
  });
  const esperado = crypto
    .createHmac("sha256", secret)
    .update(manifesto)
    .digest("hex");
  const a = Buffer.from(esperado, "utf8");
  const b = Buffer.from(String(v1), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function idDaNotificacao(req) {
  const q = (req && req.query) || {};
  if (q["data.id"]) return String(q["data.id"]);
  if (q.data_id) return String(q.data_id);
  const body = (req && req.body) || {};
  if (body.data && body.data.id != null) return String(body.data.id);
  if (body.id != null && body.topic) return String(body.id);
  return "";
}

function topicoDaNotificacao(req) {
  const body = (req && req.body) || {};
  const q = (req && req.query) || {};
  return String(body.type || body.topic || q.topic || q.type || "").trim();
}

// ---------- Referência externa ----------

function emailCabeNoCheckoutPro(email) {
  return Buffer.from(email, "utf8").toString("hex").length <= 64;
}

function codificarEmailCheckoutPro(email) {
  if (!emailCabeNoCheckoutPro(email)) return null;
  return Buffer.from(email, "utf8").toString("hex");
}

function decodificarEmailCheckoutPro(ref) {
  if (!ref || typeof ref !== "string") return null;
  if (!/^[0-9a-f]+$/i.test(ref) || ref.length % 2 !== 0) return null;
  try {
    return normalizarEmail(Buffer.from(ref, "hex").toString("utf8"));
  } catch (e) {
    return null;
  }
}

function novaReferenciaOpaca() {
  return "sgx" + crypto.randomBytes(12).toString("hex");
}

function referenciaDoCheckoutPro(email) {
  return codificarEmailCheckoutPro(email) || novaReferenciaOpaca();
}

// ---------- Cliente HTTP do Mercado Pago ----------

async function mpFetch(caminho, { method, token, body, fetchImpl }) {
  const buscar = fetchImpl || fetch;
  const resposta = await buscar(MP_API + caminho, {
    method: method || "GET",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const texto = await resposta.text();
  let json = null;
  try {
    json = texto ? JSON.parse(texto) : null;
  } catch (e) {
    json = { raw: texto };
  }
  return { ok: resposta.ok, status: resposta.status, json: json };
}

async function buscarRecurso(topico, id, token, fetchImpl) {
  if (topico === "payment") {
    return mpFetch("/v1/payments/" + encodeURIComponent(id), {
      token: token,
      fetchImpl: fetchImpl,
    });
  }
  if (topico === "subscription_preapproval") {
    return mpFetch("/preapproval/" + encodeURIComponent(id), {
      token: token,
      fetchImpl: fetchImpl,
    });
  }
  if (topico === "subscription_authorized_payment") {
    return mpFetch("/authorized_payments/" + encodeURIComponent(id), {
      token: token,
      fetchImpl: fetchImpl,
    });
  }
  return { ok: false, status: 0, json: null };
}

// ---------- Resolução do aluno ----------

async function emailDaReferencia(db, ref) {
  if (!ref || !db) return null;
  const direto = normalizarEmail(ref);
  if (direto) return direto;
  const hex = decodificarEmailCheckoutPro(String(ref));
  if (hex) return hex;
  const snap = await db.collection("mpReferencias").doc(String(ref)).get();
  if (snap.exists) return normalizarEmail(snap.data().email);
  return null;
}

async function resolverEmail({ db, metadata, externalReference, payerEmail }) {
  const meta = metadata && typeof metadata === "object" ? metadata : {};
  const peloMeta = normalizarEmail(meta.email || meta.Email);
  if (peloMeta) return peloMeta;
  const pelaRef = await emailDaReferencia(db, externalReference);
  if (pelaRef) return pelaRef;
  return normalizarEmail(payerEmail);
}

async function lerReferencia(db, id) {
  if (!db || !id) return null;
  const snap = await db.collection("mpReferencias").doc(String(id)).get();
  return snap.exists ? snap.data() : null;
}

async function resolverAtribuicao({
  db,
  externalReference,
  preapprovalId,
  preferenceId,
  uid,
}) {
  const ordem = [externalReference, preapprovalId, preferenceId];
  for (let i = 0; i < ordem.length; i++) {
    const ref = await lerReferencia(db, ordem[i]);
    if (ref && (ref.atribuicao || ref.ip || ref.userAgent || ref.uid)) {
      const attr = Object.assign({}, ref.atribuicao || {});
      if (ref.uid) attr.uid = ref.uid;
      if (ref.ip) attr.ip = ref.ip;
      if (ref.userAgent) attr.userAgent = ref.userAgent;
      if (attr.ttp) attr.ttp = attr.ttp;
      if (ref.atribuicao && ref.atribuicao.ttp) attr.ttp = ref.atribuicao.ttp;
      if (ref.atribuicao && ref.atribuicao.consentAds) attr.consentAds = ref.atribuicao.consentAds;
      return attr;
    }
  }
  if (db && uid) {
    const snap = await db.collection("users").doc(String(uid)).get();
    if (snap.exists && snap.data() && snap.data().atribuicao) {
      const remoto = snap.data().atribuicao;
      const attr = Object.assign({}, remoto);
      attr.uid = uid;
      return attr;
    }
  }
  return uid ? { uid: uid } : {};
}

function planoDoPagamento(pagamento) {
  const meta = (pagamento && pagamento.metadata) || {};
  if (meta.plano === "mensal" || meta.plano === "noventa") return meta.plano;
  const itens =
    (pagamento &&
      pagamento.additional_info &&
      pagamento.additional_info.items) ||
    [];
  const ids = itens.map((i) => i && i.id).filter(Boolean);
  if (ids.indexOf(PLANO_MENSAL.oferta) !== -1) return "mensal";
  if (ids.indexOf(PLANO_NOVENTA.oferta) !== -1) return "noventa";
  const valor = Number(pagamento && pagamento.transaction_amount);
  if (valor === PLANO_MENSAL.valor) return "mensal";
  if (valor === PLANO_NOVENTA.valor) return "noventa";
  return null;
}

function pagamentoDeAssinatura(pagamento) {
  if (!pagamento) return false;
  if (planoDoPagamento(pagamento) === "mensal") return true;
  const meta = pagamento.metadata || {};
  if (meta.preapproval_id || meta.plano === "mensal") return true;
  const poi = pagamento.point_of_interaction || {};
  if (poi.type === "SUBSCRIPTIONS") return true;
  return false;
}

// ---------- Valor pago ----------
//
// Liberar acesso sem conferir o valor deixava um pagamento adulterado de
// qualquer quantia abrir 90 dias. O preço de cada plano mora nas constantes
// acima; o checkout cobra exatamente isso.
//
// O que se confere é `transaction_amount`, o custo do produto. No cartão
// parcelado o comprador paga juros da plataforma, e esse extra aparece em
// `transaction_details.total_paid_amount` — não no custo do plano. Por isso
// a comparação é contra o preço anunciado, e um valor MAIOR passa: recusar
// quem pagou o plano e ainda os juros barraria compra legítima.
//
// Não há cupom neste produto. `coupon_amount` do Mercado Pago, se vier,
// entra na conta: o que importa é o que de fato cobriu o plano. Sem cupom
// no checkout, um desconto inesperado não pode abrir o acesso pelo preço
// cheio que ninguém pagou.
//
// A comparação é em centavos, com arredondamento, porque 49.99 em ponto
// flutuante não é exatamente 49.99.

function paraCentavos(valor) {
  const n = typeof valor === "number" ? valor : Number(valor);
  if (!isFinite(n)) return null;
  return Math.round(n * 100);
}

function valorCobertoPeloPagamento(pagamento) {
  if (!pagamento) return null;
  const bruto = paraCentavos(pagamento.transaction_amount);
  if (bruto == null) return null;
  const cupom = paraCentavos(pagamento.coupon_amount);
  if (cupom != null && cupom > 0) return bruto - cupom;
  return bruto;
}

function precoDoPlanoEmCentavos(plano) {
  if (plano === "mensal") return paraCentavos(PLANO_MENSAL.valor);
  if (plano === "noventa") return paraCentavos(PLANO_NOVENTA.valor);
  return null;
}

function conferirValorPago({ valorCentavos, moeda, plano, logger, contexto }) {
  const esperado = precoDoPlanoEmCentavos(plano);
  const ctx = contexto || {};
  if (moeda && String(moeda).toUpperCase() !== MOEDA_ESPERADA) {
    if (logger) {
      logger.warn("[mp] moeda diferente da esperada — acesso nao liberado", {
        plano: plano || null,
        moeda: moeda,
        esperada: MOEDA_ESPERADA,
        transacao: ctx.transacao || null,
      });
    }
    return false;
  }
  if (esperado == null || valorCentavos == null || valorCentavos < esperado) {
    if (logger) {
      logger.warn("[mp] valor pago insuficiente ou ausente — acesso nao liberado", {
        plano: plano || null,
        pagoCentavos: valorCentavos,
        esperadoCentavos: esperado,
        transacao: ctx.transacao || null,
      });
    }
    return false;
  }
  return true;
}

function planoParaLiberar(pagamento) {
  const plano = planoDoPagamento(pagamento);
  if (pagamentoDeAssinatura(pagamento) || plano === "mensal") return "mensal";
  if (plano === "noventa") return "noventa";
  return plano;
}

// ---------- Persistência (mesmo esquema da Cakto) ----------

async function gravarReferencia(db, id, dados) {
  if (!id) return;
  await db.collection("mpReferencias").doc(String(id)).set(dados, { merge: true });
}

function conversaoIdDaAcao({ acao, transacao, assinaturaId, email, primeira }) {
  if (acao === "liberar" && transacao) return "mp:pay:" + String(transacao);
  if (acao === "assinatura-cobranca" && primeira && assinaturaId) {
    return "mp:sub:" + String(assinaturaId) + ":primeira";
  }
  if (acao === "assinatura-cobranca" && transacao) {
    return "mp:sub:" + String(assinaturaId || transacao) + ":" + String(transacao);
  }
  if (email) return "email:" + tiktok.hashEmail(email);
  return transacao ? String(transacao) : null;
}

async function aplicarAcao({
  db,
  acao,
  email,
  evento,
  transacao,
  valor,
  oferta,
  plano,
  expiraEmAssinatura,
  assinaturaId,
  agora,
  atribuicao,
}) {
  const t = agora || Date.now();
  const chaveEvento = transacao ? "mp:" + String(transacao) + ":" + evento : null;
  const attr = atribuicao || {};

  return db.runTransaction(async (tx) => {
    const marcaRef = chaveEvento
      ? db.collection("webhooksProcessados").doc(chaveEvento)
      : null;
    const assinaturaRef = db.collection("assinaturas").doc(email);

    if (marcaRef) {
      const marca = await tx.get(marcaRef);
      if (marca.exists) return "repetido";
    }
    const atual = await tx.get(assinaturaRef);
    const dados = atual.exists ? atual.data() : {};

    const pagouAntes =
      Boolean(dados.primeiraCompraPagaEm) ||
      (Boolean(dados.liberadoEm) && /^webhook:/.test(String(dados.liberadoPor || "")));
    const ehPagamento = acao === "liberar" || acao === "assinatura-cobranca";
    let primeira = ehPagamento && !pagouAntes;
    let tipoConversao = null;
    if (ehPagamento) {
      if (primeira) tipoConversao = "primeira";
      else if (acao === "assinatura-cobranca") tipoConversao = "renovacao";
      else tipoConversao = "recompra";
    }

    const conversaoId = ehPagamento
      ? conversaoIdDaAcao({
          acao: acao,
          transacao: transacao,
          assinaturaId: assinaturaId,
          email: email,
          primeira: primeira,
        })
      : null;

    let convRef = null;
    if (primeira && conversaoId) {
      convRef = db.collection("tiktokConversoes").doc(conversaoId);
      const conv = await tx.get(convRef);
      if (conv.exists) {
        primeira = false;
        tipoConversao = acao === "assinatura-cobranca" ? "renovacao" : "recompra";
      }
    }

    const camposPagamento = {};
    if (ehPagamento && primeira) {
      camposPagamento.primeiraCompraPagaEm = t;
      camposPagamento.primeiraCompraPagaTransacao = transacao || null;
    }

    if (acao === "liberar") {
      const viva =
        dados.ativa === true && (!dados.expiraEm || dados.expiraEm > t);
      tx.set(
        assinaturaRef,
        Object.assign(
          {
            ativa: true,
            plano: PLANO_NOVENTA.dias + " dias",
            expiraEm: novaValidade(PLANO_NOVENTA.dias, viva ? dados.expiraEm : 0, t),
            liberadoEm: t,
            liberadoPor: "webhook:mercadopago",
            ultimaTransacao: transacao || null,
          },
          camposPagamento
        ),
        { merge: true }
      );
    } else if (acao === "assinatura-cobranca") {
      const expiraEm =
        (expiraEmAssinatura || t + DIAS_ASSINATURA_FALLBACK * 86400000) +
        GRACA_RENOVACAO_MS;
      tx.set(
        assinaturaRef,
        Object.assign(
          {
            ativa: true,
            plano: "mensal",
            expiraEm: expiraEm,
            renovacaoAtiva: true,
            assinaturaId: assinaturaId || null,
            liberadoEm: t,
            liberadoPor: "webhook:mercadopago:" + evento,
            ultimaTransacao: transacao || null,
          },
          camposPagamento
        ),
        { merge: true }
      );
    } else if (acao === "assinatura-cancelada") {
      tx.set(
        assinaturaRef,
        {
          renovacaoAtiva: false,
          canceladoEm: t,
          canceladoPor: "webhook:mercadopago:" + evento,
        },
        { merge: true }
      );
    } else if (acao === "revogar") {
      tx.set(
        assinaturaRef,
        {
          ativa: false,
          canceladoEm: t,
          canceladoPor: "webhook:mercadopago:" + evento,
        },
        { merge: true }
      );
    }

    if (primeira && convRef) {
      tx.set(convRef, {
        em: t,
        transacao: transacao || null,
        acao: acao,
      });
    }

    if (marcaRef) {
      const ultimo = attr.ultimoToque || attr.primeiroToque || {};
      const marca = {
        evento: evento,
        email: email,
        transacao: transacao,
        em: t,
        acao: acao,
        valor: typeof valor === "number" ? valor : null,
        moeda: "BRL",
        primeiraCompra: primeira,
        tipoConversao: tipoConversao,
        conversaoId: conversaoId,
        oferta: oferta || plano || null,
        assinaturaId: assinaturaId || null,
      };
      if (attr.uid) marca.uid = attr.uid;
      if (attr.consentAds) marca.consentAds = attr.consentAds;
      if (attr.ttp) marca.ttp = attr.ttp;
      if (attr.ip) marca.ip = attr.ip;
      if (attr.userAgent) marca.userAgent = attr.userAgent;
      if (ultimo.ttclid) marca.ttclid = ultimo.ttclid;
      const utm = utmDeToque(ultimo);
      if (utm) marca.utm = utm;
      tx.set(marcaRef, marca);
    }
    return "aplicado";
  });
}

function expiracaoDaAssinatura(preapproval, agora) {
  const proxima = paraMillisISO(preapproval && preapproval.next_payment_date);
  if (proxima) return proxima;
  return (agora || Date.now()) + DIAS_ASSINATURA_FALLBACK * 86400000;
}

// ---------- Checkout ----------

async function criarCheckoutNoventa({ email, uid, token, db, fetchImpl, atribuicao, ip, userAgent }) {
  const externalReference = referenciaDoCheckoutPro(email);
  const corpo = {
    items: [
      {
        id: PLANO_NOVENTA.oferta,
        title: PLANO_NOVENTA.titulo,
        quantity: 1,
        unit_price: PLANO_NOVENTA.valor,
        currency_id: "BRL",
      },
    ],
    payer: { email: email },
    external_reference: externalReference,
    metadata: { email: email, plano: "noventa", uid: uid || "" },
    notification_url: WEBHOOK_URL,
    back_urls: {
      success: APP_URL,
      pending: APP_URL,
      failure: APP_URL,
    },
    auto_return: "approved",
    statement_descriptor: "SAGAX",
  };

  const r = await mpFetch("/checkout/preferences", {
    method: "POST",
    token: token,
    body: corpo,
    fetchImpl: fetchImpl,
  });
  if (!r.ok || !r.json || !r.json.init_point) {
    const erro = new Error("preferencia recusada");
    erro.status = r.status;
    erro.detalhe = r.json;
    throw erro;
  }

  const registro = {
    email: email,
    plano: "noventa",
    uid: uid || null,
    preferenceId: r.json.id || null,
    criadoEm: Date.now(),
    checkoutEm: Date.now(),
  };
  if (atribuicao) registro.atribuicao = atribuicao;
  if (ip) registro.ip = ip;
  if (userAgent) registro.userAgent = userAgent;
  await gravarReferencia(db, externalReference, registro);
  if (r.json.id) {
    await gravarReferencia(db, r.json.id, registro);
  }

  return {
    init_point: r.json.init_point,
    plano: "noventa",
    preferenceId: r.json.id || null,
  };
}

async function criarCheckoutMensal({
  email,
  uid,
  token,
  db,
  fetchImpl,
  planId,
  atribuicao,
  ip,
  userAgent,
}) {
  const externalReference = novaReferenciaOpaca();
  const corpo = {
    reason: PLANO_MENSAL.titulo,
    external_reference: externalReference,
    payer_email: email,
    auto_recurring: {
      frequency: 1,
      frequency_type: "months",
      transaction_amount: PLANO_MENSAL.valor,
      currency_id: "BRL",
    },
    back_url: APP_URL,
    status: "pending",
  };
  // O plano criado pelo script existe para os webhooks da aplicação. A
  // assinatura pending com init_point NÃO leva preapproval_plan_id: com
  // plano a API exige card_token e status authorized, e o checkout
  // hospedado deixa de existir. O planId fica registrado na referência.
  const r = await mpFetch("/preapproval", {
    method: "POST",
    token: token,
    body: corpo,
    fetchImpl: fetchImpl,
  });
  if (!r.ok || !r.json || !r.json.init_point) {
    const erro = new Error("preapproval recusado");
    erro.status = r.status;
    erro.detalhe = r.json;
    throw erro;
  }

  const registro = {
    email: email,
    plano: "mensal",
    uid: uid || null,
    planId: planId || null,
    preapprovalId: r.json.id || null,
    criadoEm: Date.now(),
    checkoutEm: Date.now(),
  };
  if (atribuicao) registro.atribuicao = atribuicao;
  if (ip) registro.ip = ip;
  if (userAgent) registro.userAgent = userAgent;
  await gravarReferencia(db, externalReference, registro);
  if (r.json.id) await gravarReferencia(db, r.json.id, registro);

  return {
    init_point: r.json.init_point,
    plano: "mensal",
    preapprovalId: r.json.id || null,
  };
}

function lerBearer(req) {
  const h = (req.headers && (req.headers.authorization || req.headers.Authorization)) || "";
  if (typeof h !== "string" || h.indexOf("Bearer ") !== 0) return "";
  return h.slice(7).trim();
}

async function tratarCheckout(req, res, deps) {
  aplicarCors(req, res);
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ erro: "metodo nao permitido" });
    return;
  }

  const tokenJwt = lerBearer(req);
  if (!tokenJwt) {
    res.status(401).json({ erro: "nao autenticado" });
    return;
  }

  let usuario;
  try {
    usuario = await deps.verifyIdToken(tokenJwt);
  } catch (e) {
    res.status(401).json({ erro: "token invalido" });
    return;
  }

  if (!usuario || usuario.email_verified !== true) {
    res.status(401).json({ erro: "email nao verificado" });
    return;
  }

  const email = normalizarEmail(usuario.email);
  if (!email) {
    res.status(400).json({ erro: "email ausente" });
    return;
  }

  const plano = req.body && req.body.plano;
  if (plano !== "noventa" && plano !== "mensal") {
    res.status(400).json({ erro: "plano invalido" });
    return;
  }

  const accessToken = deps.getAccessToken();
  if (!accessToken) {
    res.status(500).json({ erro: "pagamento indisponivel" });
    return;
  }

  const atribuicao = sanitizarAtribuicao(req.body && req.body.atribuicao);
  const ip = ipDoPedido(req);
  const userAgent = userAgentDoPedido(req);

  try {
    const resultado =
      plano === "noventa"
        ? await criarCheckoutNoventa({
            email: email,
            uid: usuario.uid,
            token: accessToken,
            db: deps.db,
            fetchImpl: deps.fetchImpl,
            atribuicao: atribuicao,
            ip: ip,
            userAgent: userAgent,
          })
        : await criarCheckoutMensal({
            email: email,
            uid: usuario.uid,
            token: accessToken,
            db: deps.db,
            fetchImpl: deps.fetchImpl,
            planId: deps.getPlanId ? deps.getPlanId() : "",
            atribuicao: atribuicao,
            ip: ip,
            userAgent: userAgent,
          });
    res.status(200).json({
      init_point: resultado.init_point,
      plano: resultado.plano,
    });
  } catch (err) {
    if (deps.logger) {
      deps.logger.error("[mp] falha ao criar checkout", {
        plano: plano,
        status: err.status || null,
      });
    }
    res.status(502).json({ erro: "nao foi possivel abrir o checkout" });
  }
}

// ---------- Webhook ----------

async function processarPagamento({ pagamento, db, token, fetchImpl, agora, logger, atribuicao }) {
  const status = pagamento && pagamento.status;
  const email = await resolverEmail({
    db: db,
    metadata: pagamento.metadata,
    externalReference: pagamento.external_reference,
    payerEmail: pagamento.payer && pagamento.payer.email,
  });
  if (!email) return { resultado: "sem-email", acao: null };

  const plano = planoDoPagamento(pagamento);
  const assinatura = pagamentoDeAssinatura(pagamento);
  const valor =
    typeof pagamento.transaction_amount === "number"
      ? pagamento.transaction_amount
      : Number(pagamento.transaction_amount);
  const oferta = assinatura || plano === "mensal" ? PLANO_MENSAL.oferta : PLANO_NOVENTA.oferta;

  if (status === "approved") {
    const planoAlvo = planoParaLiberar(pagamento);
    if (planoAlvo !== "mensal" && planoAlvo !== "noventa") {
      if (logger) {
        logger.warn("[mp] pagamento aprovado de plano desconhecido — acesso nao liberado", {
          plano: planoAlvo,
          transacao: pagamento.id || null,
          valor: isNaN(valor) ? null : valor,
        });
      }
      return { resultado: "plano-desconhecido", acao: null, email: email };
    }
    if (
      !conferirValorPago({
        valorCentavos: valorCobertoPeloPagamento(pagamento),
        moeda: pagamento.currency_id,
        plano: planoAlvo,
        logger: logger,
        contexto: { transacao: pagamento.id },
      })
    ) {
      return { resultado: "valor-invalido", acao: null, email: email };
    }

    if (assinatura || plano === "mensal") {
      let expira = 0;
      let assinaturaId = null;
      const preapprovalId =
        (pagamento.metadata && pagamento.metadata.preapproval_id) ||
        pagamento.preapproval_id ||
        null;
      if (preapprovalId) {
        const pr = await buscarRecurso(
          "subscription_preapproval",
          preapprovalId,
          token,
          fetchImpl
        );
        if (pr.ok && pr.json) {
          expira = expiracaoDaAssinatura(pr.json, agora);
          assinaturaId = pr.json.id || preapprovalId;
        }
      }
      if (!expira && pagamento.external_reference) {
        const snap = await db
          .collection("mpReferencias")
          .doc(String(pagamento.external_reference))
          .get();
        if (snap.exists && snap.data().preapprovalId) {
          assinaturaId = snap.data().preapprovalId;
          const pr = await buscarRecurso(
            "subscription_preapproval",
            assinaturaId,
            token,
            fetchImpl
          );
          if (pr.ok && pr.json) expira = expiracaoDaAssinatura(pr.json, agora);
        }
      }
      const resultado = await aplicarAcao({
        db: db,
        acao: "assinatura-cobranca",
        email: email,
        evento: "payment.approved",
        transacao: String(pagamento.id),
        valor: isNaN(valor) ? null : valor,
        oferta: oferta,
        plano: "mensal",
        expiraEmAssinatura: expira,
        assinaturaId: assinaturaId,
        agora: agora,
        atribuicao: atribuicao,
      });
      return { resultado: resultado, acao: "assinatura-cobranca", email: email };
    }

    const resultado = await aplicarAcao({
      db: db,
      acao: "liberar",
      email: email,
      evento: "payment.approved",
      transacao: String(pagamento.id),
      valor: isNaN(valor) ? null : valor,
      oferta: PLANO_NOVENTA.oferta,
      plano: "noventa",
      agora: agora,
      atribuicao: atribuicao,
    });
    return { resultado: resultado, acao: "liberar", email: email };
  }

  if (status === "refunded" || status === "charged_back") {
    const resultado = await aplicarAcao({
      db: db,
      acao: "revogar",
      email: email,
      evento: "payment." + status,
      transacao: String(pagamento.id),
      valor: isNaN(valor) ? null : valor,
      oferta: oferta,
      agora: agora,
      atribuicao: atribuicao,
    });
    return { resultado: resultado, acao: "revogar", email: email };
  }

  return { resultado: "ignorado", acao: null, email: email };
}

async function processarPreapproval({ preapproval, db, agora, logger, atribuicao }) {
  const email = await resolverEmail({
    db: db,
    metadata: preapproval.metadata,
    externalReference: preapproval.external_reference || preapproval.id,
    payerEmail: preapproval.payer_email,
  });
  if (!email) return { resultado: "sem-email", acao: null };

  const status = preapproval.status;
  if (status === "authorized") {
    const recorrente = (preapproval && preapproval.auto_recurring) || {};
    const valorAssinatura =
      recorrente.transaction_amount != null
        ? recorrente.transaction_amount
        : preapproval.transaction_amount;
    // Sem valor no recurso, a assinatura foi criada por nós a R$ 19,99 e o
    // Mercado Pago autenticou o webhook. Com valor, ele tem que cobrir o plano.
    if (valorAssinatura != null || recorrente.currency_id) {
      if (
        !conferirValorPago({
          valorCentavos: paraCentavos(valorAssinatura),
          moeda: recorrente.currency_id,
          plano: "mensal",
          logger: logger,
          contexto: { transacao: preapproval.id },
        })
      ) {
        return { resultado: "valor-invalido", acao: null, email: email };
      }
    }
    const resultado = await aplicarAcao({
      db: db,
      acao: "assinatura-cobranca",
      email: email,
      evento: "subscription_preapproval.authorized",
      transacao: String(preapproval.id),
      valor: PLANO_MENSAL.valor,
      oferta: PLANO_MENSAL.oferta,
      plano: "mensal",
      expiraEmAssinatura: expiracaoDaAssinatura(preapproval, agora),
      assinaturaId: preapproval.id,
      agora: agora,
      atribuicao: atribuicao,
    });
    return { resultado: resultado, acao: "assinatura-cobranca", email: email };
  }

  if (status === "cancelled" || status === "paused") {
    const resultado = await aplicarAcao({
      db: db,
      acao: "assinatura-cancelada",
      email: email,
      evento: "subscription_preapproval." + status,
      transacao: String(preapproval.id),
      valor: null,
      oferta: PLANO_MENSAL.oferta,
      agora: agora,
      atribuicao: atribuicao,
    });
    return { resultado: resultado, acao: "assinatura-cancelada", email: email };
  }

  return { resultado: "ignorado", acao: null, email: email };
}

async function processarCobrancaAssinatura({
  cobranca,
  db,
  token,
  fetchImpl,
  agora,
  logger,
  atribuicao,
}) {
  let preapproval = null;
  if (cobranca.preapproval_id) {
    const pr = await buscarRecurso(
      "subscription_preapproval",
      cobranca.preapproval_id,
      token,
      fetchImpl
    );
    if (pr.ok) preapproval = pr.json;
  }

  const email = await resolverEmail({
    db: db,
    metadata: (preapproval && preapproval.metadata) || cobranca.metadata,
    externalReference:
      cobranca.external_reference ||
      (preapproval && preapproval.external_reference) ||
      cobranca.preapproval_id,
    payerEmail: preapproval && preapproval.payer_email,
  });
  if (!email) return { resultado: "sem-email", acao: null };

  const pagamentoStatus = cobranca.payment && cobranca.payment.status;
  const valor =
    typeof cobranca.transaction_amount === "number"
      ? cobranca.transaction_amount
      : Number(cobranca.transaction_amount);

  if (pagamentoStatus === "approved" || cobranca.status === "processed") {
    if (pagamentoStatus && pagamentoStatus !== "approved") {
      return { resultado: "ignorado", acao: null, email: email };
    }
    if (
      !conferirValorPago({
        valorCentavos: paraCentavos(valor),
        moeda: cobranca.currency_id,
        plano: "mensal",
        logger: logger,
        contexto: { transacao: cobranca.id },
      })
    ) {
      return { resultado: "valor-invalido", acao: null, email: email };
    }
    const resultado = await aplicarAcao({
      db: db,
      acao: "assinatura-cobranca",
      email: email,
      evento: "subscription_authorized_payment.processed",
      transacao: String(cobranca.id),
      valor: isNaN(valor) ? null : valor,
      oferta: PLANO_MENSAL.oferta,
      plano: "mensal",
      expiraEmAssinatura: expiracaoDaAssinatura(preapproval, agora),
      assinaturaId: cobranca.preapproval_id || (preapproval && preapproval.id),
      agora: agora,
      atribuicao: atribuicao,
    });
    return { resultado: resultado, acao: "assinatura-cobranca", email: email };
  }

  if (pagamentoStatus === "refunded" || pagamentoStatus === "charged_back") {
    const resultado = await aplicarAcao({
      db: db,
      acao: "revogar",
      email: email,
      evento: "subscription_authorized_payment." + pagamentoStatus,
      transacao: String(cobranca.id),
      valor: isNaN(valor) ? null : valor,
      oferta: PLANO_MENSAL.oferta,
      agora: agora,
      atribuicao: atribuicao,
    });
    return { resultado: resultado, acao: "revogar", email: email };
  }

  return { resultado: "ignorado", acao: null, email: email };
}

async function tratarWebhook(req, res, deps) {
  if (ehIpnLegado(req)) {
    if (deps.logger) {
      deps.logger.info("[mp] ipn legado ignorado", {
        topico: (req.query && req.query.topic) || null,
      });
    }
    res.status(200).json({ ok: true, ignorado: "ipn_legado" });
    return;
  }

  if (req.method !== "POST") {
    res.status(200).send("ok");
    return;
  }

  const secret = deps.getWebhookSecret();
  const dataId = idDaNotificacao(req);
  const ok = verificarAssinatura({
    xSignature: req.headers["x-signature"],
    xRequestId: req.headers["x-request-id"],
    dataId: dataId,
    secret: secret,
  });
  if (!ok) {
    if (deps.logger) {
      deps.logger.warn("[mp] assinatura invalida — pedido recusado", {
        topico: topicoDaNotificacao(req) || null,
      });
    }
    res.status(401).send("assinatura invalida");
    return;
  }

  const topico = topicoDaNotificacao(req);
  if (
    topico !== "payment" &&
    topico !== "subscription_preapproval" &&
    topico !== "subscription_authorized_payment"
  ) {
    res.status(200).send("ignorado");
    return;
  }

  if (!dataId) {
    if (deps.logger) deps.logger.error("[mp] notificacao sem data.id", { topico: topico });
    res.status(200).send("sem id");
    return;
  }

  const accessToken = deps.getAccessToken();
  const recurso = await buscarRecurso(topico, dataId, accessToken, deps.fetchImpl);
  if (!recurso.ok || !recurso.json) {
    if (deps.logger) {
      deps.logger.error("[mp] falha ao buscar recurso", {
        topico: topico,
        status: recurso.status,
      });
    }
    res.status(500).send("erro ao consultar");
    return;
  }

  try {
    const recursoJson = recurso.json || {};
    const atribuicao = await resolverAtribuicao({
      db: deps.db,
      externalReference: recursoJson.external_reference,
      preapprovalId: recursoJson.preapproval_id || recursoJson.id,
      preferenceId:
        (recursoJson.metadata && recursoJson.metadata.preference_id) ||
        recursoJson.preference_id,
      uid:
        (recursoJson.metadata && recursoJson.metadata.uid) ||
        null,
    });

    let saida;
    if (topico === "payment") {
      saida = await processarPagamento({
        pagamento: recurso.json,
        db: deps.db,
        token: accessToken,
        fetchImpl: deps.fetchImpl,
        agora: deps.agora,
        logger: deps.logger,
        atribuicao: atribuicao,
      });
    } else if (topico === "subscription_preapproval") {
      saida = await processarPreapproval({
        preapproval: recurso.json,
        db: deps.db,
        agora: deps.agora,
        logger: deps.logger,
        atribuicao: atribuicao,
      });
    } else {
      saida = await processarCobrancaAssinatura({
        cobranca: recurso.json,
        db: deps.db,
        token: accessToken,
        fetchImpl: deps.fetchImpl,
        agora: deps.agora,
        logger: deps.logger,
        atribuicao: atribuicao,
      });
    }

    if (deps.logger) {
      deps.logger.info("[mp] " + (saida.acao || "ignorado") + " " + saida.resultado, {
        topico: topico,
        transacao: dataId,
      });
    }
    res.status(200).send(saida.resultado || "ok");
  } catch (err) {
    if (deps.logger) {
      deps.logger.error("[mp] falha ao gravar", {
        topico: topico,
        erro: err.message,
      });
    }
    res.status(500).send("erro ao gravar");
  }
}

module.exports = {
  MP_API,
  APP_URL,
  WEBHOOK_URL,
  PLANO_NOVENTA,
  PLANO_MENSAL,
  MOEDA_ESPERADA,
  ORIGENS_PERMITIDAS,
  normalizarEmail,
  novaValidade,
  verificarAssinatura,
  montarManifesto,
  parseXSignature,
  dataIdParaManifesto,
  idDaNotificacao,
  topicoDaNotificacao,
  codificarEmailCheckoutPro,
  decodificarEmailCheckoutPro,
  referenciaDoCheckoutPro,
  resolverEmail,
  planoDoPagamento,
  paraCentavos,
  conferirValorPago,
  valorCobertoPeloPagamento,
  tratarCheckout,
  tratarWebhook,
  criarCheckoutNoventa,
  criarCheckoutMensal,
  aplicarAcao,
  buscarRecurso,
  sanitizarAtribuicao,
  ehIpnLegado,
  resolverAtribuicao,
  conversaoIdDaAcao,
};
