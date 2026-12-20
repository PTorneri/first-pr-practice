// Testes do checkout e do webhook do Mercado Pago.
//
// Rodar:  cd functions && node --test mercadopago.test.js
//
// Sem rede e sem emulador: fetch e Firestore entram falsos. Os e-mails daqui
// são fixtures de teste, não contas reais.

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const {
  verificarAssinatura,
  montarManifesto,
  tratarCheckout,
  tratarWebhook,
  codificarEmailCheckoutPro,
  decodificarEmailCheckoutPro,
  paraCentavos,
  conferirValorPago,
  valorCobertoPeloPagamento,
  PLANO_NOVENTA,
  PLANO_MENSAL,
} = require("./mercadopago");
const { criarDbMemoria } = require("./mp-memoria");

const SEGREDO = "webhook-secret-de-teste";
const TOKEN = "access-token-de-teste";
const EMAIL = "aluno.fixture@example.com";

function assinar({ dataId, requestId, ts, secret }) {
  const manifesto = montarManifesto({ dataId, requestId, ts });
  const v1 = crypto.createHmac("sha256", secret).update(manifesto).digest("hex");
  return "ts=" + ts + ",v1=" + v1;
}

function reqWebhook({ topico, dataId, bodyExtra }) {
  const ts = "1704908010";
  const requestId = "req-1";
  return {
    method: "POST",
    query: { "data.id": dataId, type: topico },
    headers: {
      "x-request-id": requestId,
      "x-signature": assinar({
        dataId: dataId,
        requestId: requestId,
        ts: ts,
        secret: SEGREDO,
      }),
    },
    body: Object.assign(
      { type: topico, data: { id: dataId } },
      bodyExtra || {}
    ),
  };
}

function resFake() {
  const out = { statusCode: 0, body: null, headers: {} };
  return {
    out: out,
    status(code) {
      out.statusCode = code;
      return this;
    },
    set(k, v) {
      out.headers[k] = v;
      return this;
    },
    send(body) {
      out.body = body;
      return this;
    },
    json(body) {
      out.body = body;
      return this;
    },
  };
}

function depsBase(db, fetchImpl) {
  return {
    db: db,
    fetchImpl: fetchImpl,
    getAccessToken: () => TOKEN,
    getWebhookSecret: () => SEGREDO,
    getPlanId: () => "",
    verifyIdToken: async () => ({
      email: EMAIL,
      email_verified: true,
      uid: "uid-fixture",
    }),
    agora: Date.parse("2026-12-20T12:00:00.000Z"),
    logger: { warn() {}, error() {}, info() {} },
  };
}

// ---------- x-signature ----------

test("assinatura válida confere com ts, v1, data.id e x-request-id", () => {
  const dataId = "999999999";
  const requestId = "bb56a2f1-6aae-46ac-982e-9dcd3581d08e";
  const ts = "1704908010";
  const xSignature = assinar({ dataId, requestId, ts, secret: SEGREDO });
  assert.equal(
    verificarAssinatura({
      xSignature,
      xRequestId: requestId,
      dataId,
      secret: SEGREDO,
    }),
    true
  );
});

test("assinatura recusa v1 adulterado", () => {
  const ok = verificarAssinatura({
    xSignature: "ts=1704908010,v1=00",
    xRequestId: "req",
    dataId: "1",
    secret: SEGREDO,
  });
  assert.equal(ok, false);
});

test("assinatura recusa segredo vazio", () => {
  const dataId = "abc123";
  const requestId = "r";
  const ts = "1";
  const xSignature = assinar({ dataId, requestId, ts, secret: SEGREDO });
  assert.equal(
    verificarAssinatura({
      xSignature,
      xRequestId: requestId,
      dataId,
      secret: "",
    }),
    false
  );
});

test("data.id alfanumérico entra em minúsculas no manifesto", () => {
  const manifesto = montarManifesto({
    dataId: "AbC123",
    requestId: "rid",
    ts: "9",
  });
  assert.equal(manifesto, "id:abc123;request-id:rid;ts:9;");
});

test("segmento ausente sai do manifesto", () => {
  assert.equal(
    montarManifesto({ dataId: "", requestId: "rid", ts: "9" }),
    "request-id:rid;ts:9;"
  );
});

test("e-mail do Checkout Pro cabe em hex e volta normalizado", () => {
  const hex = codificarEmailCheckoutPro(EMAIL);
  assert.match(hex, /^[0-9a-f]+$/);
  assert.equal(hex.length <= 64, true);
  assert.equal(decodificarEmailCheckoutPro(hex), EMAIL);
});

// ---------- checkout ----------

test("checkout 90 dias exige token e devolve init_point", async () => {
  const db = criarDbMemoria();
  let preferencia = null;
  const fetchImpl = async (url, opcoes) => {
    preferencia = { url, body: JSON.parse(opcoes.body), auth: opcoes.headers.Authorization };
    return {
      ok: true,
      status: 201,
      text: async () =>
        JSON.stringify({
          id: "pref-1",
          init_point: "https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=pref-1",
        }),
    };
  };

  const req = {
    method: "POST",
    headers: { authorization: "Bearer jwt-fixture", origin: "https://sagaxedu.com.br" },
    body: { plano: "noventa", email: "outro@example.com" },
  };
  const res = resFake();
  await tratarCheckout(req, res, depsBase(db, fetchImpl));

  assert.equal(res.out.statusCode, 200);
  assert.equal(
    res.out.body.init_point,
    "https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=pref-1"
  );
  assert.equal(preferencia.url, "https://api.mercadopago.com/checkout/preferences");
  assert.equal(preferencia.auth, "Bearer " + TOKEN);
  assert.equal(preferencia.body.metadata.email, EMAIL);
  assert.equal(preferencia.body.metadata.plano, "noventa");
  assert.equal(preferencia.body.payer.email, EMAIL);
  assert.equal(preferencia.body.items[0].unit_price, PLANO_NOVENTA.valor);
  assert.equal(preferencia.body.items[0].id, PLANO_NOVENTA.oferta);
  // O corpo do cliente não escolhe o e-mail: vale o do token.
  assert.notEqual(preferencia.body.metadata.email, "outro@example.com");
});

test("checkout mensal cria preapproval pending e devolve init_point", async () => {
  const db = criarDbMemoria();
  let enviado = null;
  const fetchImpl = async (url, opcoes) => {
    enviado = { url, body: JSON.parse(opcoes.body) };
    return {
      ok: true,
      status: 201,
      text: async () =>
        JSON.stringify({
          id: "pre-1",
          init_point: "https://www.mercadopago.com.br/subscriptions/checkout?preapproval_id=pre-1",
        }),
    };
  };

  const req = {
    method: "POST",
    headers: { authorization: "Bearer jwt-fixture" },
    body: { plano: "mensal" },
  };
  const res = resFake();
  await tratarCheckout(req, res, depsBase(db, fetchImpl));

  assert.equal(res.out.statusCode, 200);
  assert.match(res.out.body.init_point, /preapproval_id=pre-1/);
  assert.equal(enviado.url, "https://api.mercadopago.com/preapproval");
  assert.equal(enviado.body.status, "pending");
  assert.equal(enviado.body.payer_email, EMAIL);
  assert.equal(enviado.body.auto_recurring.transaction_amount, PLANO_MENSAL.valor);
  assert.equal(enviado.body.external_reference.indexOf("@"), -1);
  const gravado = db._docs["mpReferencias/" + enviado.body.external_reference];
  assert.equal(gravado.email, EMAIL);
  assert.equal(gravado.plano, "mensal");
});

test("checkout sem Authorization devolve 401", async () => {
  const res = resFake();
  await tratarCheckout(
    { method: "POST", headers: {}, body: { plano: "noventa" } },
    res,
    depsBase(criarDbMemoria(), async () => {
      throw new Error("nao deveria chamar");
    })
  );
  assert.equal(res.out.statusCode, 401);
});

test("checkout com plano inválido devolve 400", async () => {
  const res = resFake();
  await tratarCheckout(
    {
      method: "POST",
      headers: { authorization: "Bearer jwt-fixture" },
      body: { plano: "anual" },
    },
    res,
    depsBase(criarDbMemoria(), async () => {
      throw new Error("nao deveria chamar");
    })
  );
  assert.equal(res.out.statusCode, 400);
});

// ---------- webhook ----------

function fetchPorCaminho(mapa) {
  return async (url) => {
    const caminho = url.replace("https://api.mercadopago.com", "");
    const json = mapa[caminho];
    if (!json) {
      return { ok: false, status: 404, text: async () => "{}" };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(json) };
  };
}

test("webhook recusa x-signature inválida", async () => {
  const res = resFake();
  await tratarWebhook(
    {
      method: "POST",
      query: { "data.id": "1" },
      headers: { "x-signature": "ts=1,v1=abcd", "x-request-id": "r" },
      body: { type: "payment", data: { id: "1" } },
    },
    res,
    depsBase(criarDbMemoria(), async () => {
      throw new Error("nao deveria buscar");
    })
  );
  assert.equal(res.out.statusCode, 401);
});

test("pagamento aprovado de 90 dias libera 90 dias", async () => {
  const db = criarDbMemoria();
  const hex = codificarEmailCheckoutPro(EMAIL);
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-90": {
      id: "pay-90",
      status: "approved",
      transaction_amount: 49.99,
      external_reference: hex,
      metadata: { email: EMAIL, plano: "noventa" },
      payer: { email: "pagador.mp@example.com" },
      additional_info: { items: [{ id: "plano-90-dias" }] },
    },
  });

  const res = resFake();
  await tratarWebhook(reqWebhook({ topico: "payment", dataId: "pay-90" }), res, depsBase(db, fetchImpl));

  assert.equal(res.out.statusCode, 200);
  assert.equal(res.out.body, "aplicado");
  const ass = db._docs["assinaturas/" + EMAIL];
  assert.equal(ass.ativa, true);
  assert.equal(ass.plano, "90 dias");
  assert.equal(ass.liberadoPor, "webhook:mercadopago");
  const marca = db._docs["webhooksProcessados/mp:pay-90:payment.approved"];
  assert.equal(marca.acao, "liberar");
  assert.equal(marca.primeiraCompra, true);
  assert.equal(marca.oferta, "plano-90-dias");
});

test("assinatura autorizada libera o plano mensal", async () => {
  const db = criarDbMemoria();
  await db.collection("mpReferencias").doc("sgxabc").set({
    email: EMAIL,
    plano: "mensal",
  });
  const fetchImpl = fetchPorCaminho({
    "/preapproval/pre-ok": {
      id: "pre-ok",
      status: "authorized",
      external_reference: "sgxabc",
      payer_email: EMAIL,
      next_payment_date: "2027-01-20T12:00:00.000Z",
    },
  });

  const res = resFake();
  await tratarWebhook(
    reqWebhook({ topico: "subscription_preapproval", dataId: "pre-ok" }),
    res,
    depsBase(db, fetchImpl)
  );

  assert.equal(res.out.body, "aplicado");
  const ass = db._docs["assinaturas/" + EMAIL];
  assert.equal(ass.ativa, true);
  assert.equal(ass.plano, "mensal");
  assert.equal(ass.renovacaoAtiva, true);
  assert.equal(ass.assinaturaId, "pre-ok");
});

test("cobrança recorrente renovada atualiza expiraEm", async () => {
  const db = criarDbMemoria();
  await db.collection("assinaturas").doc(EMAIL).set({
    ativa: true,
    plano: "mensal",
    liberadoEm: 1,
    liberadoPor: "webhook:mercadopago:payment.approved",
    primeiraCompraPagaEm: 1,
    renovacaoAtiva: true,
    expiraEm: 1,
  });
  await db.collection("mpReferencias").doc("sgxabc").set({ email: EMAIL, plano: "mensal" });

  const fetchImpl = fetchPorCaminho({
    "/authorized_payments/inv-2": {
      id: "inv-2",
      preapproval_id: "pre-ok",
      status: "processed",
      transaction_amount: 19.99,
      external_reference: "sgxabc",
      payment: { id: 55, status: "approved" },
    },
    "/preapproval/pre-ok": {
      id: "pre-ok",
      status: "authorized",
      external_reference: "sgxabc",
      payer_email: EMAIL,
      next_payment_date: "2027-02-20T12:00:00.000Z",
    },
  });

  const res = resFake();
  await tratarWebhook(
    reqWebhook({ topico: "subscription_authorized_payment", dataId: "inv-2" }),
    res,
    depsBase(db, fetchImpl)
  );

  assert.equal(res.out.body, "aplicado");
  const ass = db._docs["assinaturas/" + EMAIL];
  assert.equal(ass.ativa, true);
  assert.equal(ass.plano, "mensal");
  const marca = db._docs["webhooksProcessados/mp:inv-2:subscription_authorized_payment.processed"];
  assert.equal(marca.primeiraCompra, false);
  assert.equal(marca.acao, "assinatura-cobranca");
});

test("cancelamento da assinatura não corta o acesso já pago", async () => {
  const db = criarDbMemoria();
  const expira = Date.parse("2027-01-20T12:00:00.000Z");
  await db.collection("assinaturas").doc(EMAIL).set({
    ativa: true,
    plano: "mensal",
    renovacaoAtiva: true,
    expiraEm: expira,
    liberadoEm: 1,
  });
  await db.collection("mpReferencias").doc("sgxabc").set({ email: EMAIL });

  const fetchImpl = fetchPorCaminho({
    "/preapproval/pre-ok": {
      id: "pre-ok",
      status: "cancelled",
      external_reference: "sgxabc",
      payer_email: EMAIL,
    },
  });

  const res = resFake();
  await tratarWebhook(
    reqWebhook({ topico: "subscription_preapproval", dataId: "pre-ok" }),
    res,
    depsBase(db, fetchImpl)
  );

  const ass = db._docs["assinaturas/" + EMAIL];
  assert.equal(ass.ativa, true);
  assert.equal(ass.expiraEm, expira);
  assert.equal(ass.renovacaoAtiva, false);
  assert.equal(ass.canceladoPor, "webhook:mercadopago:subscription_preapproval.cancelled");
});

test("reembolso revoga o acesso na hora", async () => {
  const db = criarDbMemoria();
  await db.collection("assinaturas").doc(EMAIL).set({
    ativa: true,
    plano: "90 dias",
    liberadoEm: 1,
    expiraEm: Date.now() + 86400000,
  });
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-90": {
      id: "pay-90",
      status: "refunded",
      transaction_amount: 49.99,
      metadata: { email: EMAIL, plano: "noventa" },
    },
  });

  const res = resFake();
  await tratarWebhook(reqWebhook({ topico: "payment", dataId: "pay-90" }), res, depsBase(db, fetchImpl));

  assert.equal(db._docs["assinaturas/" + EMAIL].ativa, false);
  assert.equal(
    db._docs["webhooksProcessados/mp:pay-90:payment.refunded"].acao,
    "revogar"
  );
});

test("chargeback revoga o acesso na hora", async () => {
  const db = criarDbMemoria();
  await db.collection("assinaturas").doc(EMAIL).set({
    ativa: true,
    plano: "mensal",
    liberadoEm: 1,
  });
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-cb": {
      id: "pay-cb",
      status: "charged_back",
      transaction_amount: 19.99,
      metadata: { email: EMAIL, plano: "mensal" },
    },
  });

  const res = resFake();
  await tratarWebhook(reqWebhook({ topico: "payment", dataId: "pay-cb" }), res, depsBase(db, fetchImpl));
  assert.equal(db._docs["assinaturas/" + EMAIL].ativa, false);
});

test("paraCentavos arredonda reais para centavos e recusa valor inválido", () => {
  assert.equal(paraCentavos(49.99), 4999);
  assert.equal(paraCentavos("19.99"), 1999);
  assert.equal(paraCentavos(undefined), null);
  assert.equal(paraCentavos("abc"), null);
});

test("conferirValorPago aceita o preço do plano e recusa valor menor", () => {
  const logger = { warn() {} };
  assert.equal(
    conferirValorPago({
      valorCentavos: 4999,
      moeda: "BRL",
      plano: "noventa",
      logger: logger,
    }),
    true
  );
  assert.equal(
    conferirValorPago({
      valorCentavos: 1999,
      moeda: "BRL",
      plano: "mensal",
      logger: logger,
    }),
    true
  );
  assert.equal(
    conferirValorPago({
      valorCentavos: 1999,
      moeda: "BRL",
      plano: "noventa",
      logger: logger,
    }),
    false
  );
  assert.equal(
    conferirValorPago({
      valorCentavos: 4999,
      moeda: "USD",
      plano: "noventa",
      logger: logger,
    }),
    false
  );
});

test("pagamento mensal aprovado de R$ 19,99 libera o plano mensal", async () => {
  const db = criarDbMemoria();
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-mes": {
      id: "pay-mes",
      status: "approved",
      transaction_amount: 19.99,
      currency_id: "BRL",
      metadata: { email: EMAIL, plano: "mensal" },
      additional_info: { items: [{ id: "plano-mensal" }] },
    },
  });

  const res = resFake();
  await tratarWebhook(reqWebhook({ topico: "payment", dataId: "pay-mes" }), res, depsBase(db, fetchImpl));

  assert.equal(res.out.statusCode, 200);
  assert.equal(res.out.body, "aplicado");
  const ass = db._docs["assinaturas/" + EMAIL];
  assert.equal(ass.ativa, true);
  assert.equal(ass.plano, "mensal");
  assert.equal(ass.liberadoPor, "webhook:mercadopago:payment.approved");
});

test("pagamento de 90 dias com juros de parcelamento ainda libera", async () => {
  const db = criarDbMemoria();
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-parcela": {
      id: "pay-parcela",
      status: "approved",
      transaction_amount: 49.99,
      currency_id: "BRL",
      installments: 3,
      metadata: { email: EMAIL, plano: "noventa" },
      additional_info: { items: [{ id: "plano-90-dias" }] },
      transaction_details: { total_paid_amount: 54.9 },
    },
  });

  const res = resFake();
  await tratarWebhook(
    reqWebhook({ topico: "payment", dataId: "pay-parcela" }),
    res,
    depsBase(db, fetchImpl)
  );

  assert.equal(res.out.body, "aplicado");
  assert.equal(db._docs["assinaturas/" + EMAIL].plano, "90 dias");
});

test("pagamento de 90 dias abaixo do preço não libera acesso", async () => {
  const db = criarDbMemoria();
  const avisos = [];
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-baixo": {
      id: "pay-baixo",
      status: "approved",
      transaction_amount: 1.0,
      currency_id: "BRL",
      metadata: { email: EMAIL, plano: "noventa" },
      additional_info: { items: [{ id: "plano-90-dias" }] },
    },
  });
  const deps = depsBase(db, fetchImpl);
  deps.logger = {
    warn(msg, extra) {
      avisos.push({ msg: msg, extra: extra });
    },
    error() {},
    info() {},
  };

  const res = resFake();
  await tratarWebhook(reqWebhook({ topico: "payment", dataId: "pay-baixo" }), res, deps);

  assert.equal(res.out.statusCode, 200);
  assert.equal(res.out.body, "valor-invalido");
  assert.equal(db._docs["assinaturas/" + EMAIL], undefined);
  assert.equal(db._docs["webhooksProcessados/mp:pay-baixo:payment.approved"], undefined);
  assert.equal(avisos.length > 0, true);
  assert.match(avisos[0].msg, /valor pago insuficiente/);
});

test("pagamento mensal abaixo de R$ 19,99 não libera acesso", async () => {
  const db = criarDbMemoria();
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-mes-baixo": {
      id: "pay-mes-baixo",
      status: "approved",
      transaction_amount: 9.99,
      currency_id: "BRL",
      metadata: { email: EMAIL, plano: "mensal" },
    },
  });

  const res = resFake();
  await tratarWebhook(
    reqWebhook({ topico: "payment", dataId: "pay-mes-baixo" }),
    res,
    depsBase(db, fetchImpl)
  );

  assert.equal(res.out.body, "valor-invalido");
  assert.equal(db._docs["assinaturas/" + EMAIL], undefined);
});

test("pagamento aprovado de valor estranho, sem plano reconhecido, não libera 90 dias", async () => {
  const db = criarDbMemoria();
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-estranho": {
      id: "pay-estranho",
      status: "approved",
      transaction_amount: 5,
      currency_id: "BRL",
      metadata: { email: EMAIL },
    },
  });

  const res = resFake();
  await tratarWebhook(
    reqWebhook({ topico: "payment", dataId: "pay-estranho" }),
    res,
    depsBase(db, fetchImpl)
  );

  assert.equal(res.out.body, "plano-desconhecido");
  assert.equal(db._docs["assinaturas/" + EMAIL], undefined);
});

test("pagamento aprovado sem valor utilizável não libera 90 dias", async () => {
  const db = criarDbMemoria();
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-sem-valor": {
      id: "pay-sem-valor",
      status: "approved",
      metadata: { email: EMAIL, plano: "noventa" },
    },
  });

  const res = resFake();
  await tratarWebhook(
    reqWebhook({ topico: "payment", dataId: "pay-sem-valor" }),
    res,
    depsBase(db, fetchImpl)
  );

  assert.equal(res.out.body, "valor-invalido");
  assert.equal(db._docs["assinaturas/" + EMAIL], undefined);
});

test("pagamento em moeda diferente de BRL não libera acesso", async () => {
  const db = criarDbMemoria();
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-usd": {
      id: "pay-usd",
      status: "approved",
      transaction_amount: 49.99,
      currency_id: "USD",
      metadata: { email: EMAIL, plano: "noventa" },
    },
  });

  const res = resFake();
  await tratarWebhook(reqWebhook({ topico: "payment", dataId: "pay-usd" }), res, depsBase(db, fetchImpl));

  assert.equal(res.out.body, "valor-invalido");
  assert.equal(db._docs["assinaturas/" + EMAIL], undefined);
});

test("cupom que reduz o valor abaixo do plano não libera acesso", async () => {
  const db = criarDbMemoria();
  const pagamento = {
    transaction_amount: 49.99,
    coupon_amount: 10,
  };
  assert.equal(valorCobertoPeloPagamento(pagamento), 3999);

  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-cupom": {
      id: "pay-cupom",
      status: "approved",
      transaction_amount: 49.99,
      coupon_amount: 10,
      currency_id: "BRL",
      metadata: { email: EMAIL, plano: "noventa" },
    },
  });

  const res = resFake();
  await tratarWebhook(
    reqWebhook({ topico: "payment", dataId: "pay-cupom" }),
    res,
    depsBase(db, fetchImpl)
  );

  assert.equal(res.out.body, "valor-invalido");
  assert.equal(db._docs["assinaturas/" + EMAIL], undefined);
});

test("valor em texto com o preço do plano ainda libera 90 dias", async () => {
  const db = criarDbMemoria();
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-texto": {
      id: "pay-texto",
      status: "approved",
      transaction_amount: "49.99",
      currency_id: "BRL",
      metadata: { email: EMAIL, plano: "noventa" },
    },
  });

  const res = resFake();
  await tratarWebhook(
    reqWebhook({ topico: "payment", dataId: "pay-texto" }),
    res,
    depsBase(db, fetchImpl)
  );

  assert.equal(res.out.body, "aplicado");
  assert.equal(db._docs["assinaturas/" + EMAIL].ativa, true);
});

test("cobrança recorrente abaixo do preço mensal não renova o acesso", async () => {
  const db = criarDbMemoria();
  await db.collection("assinaturas").doc(EMAIL).set({
    ativa: true,
    plano: "mensal",
    liberadoEm: 1,
    liberadoPor: "webhook:mercadopago:payment.approved",
    primeiraCompraPagaEm: 1,
    renovacaoAtiva: true,
    expiraEm: 1,
  });
  await db.collection("mpReferencias").doc("sgxabc").set({ email: EMAIL, plano: "mensal" });

  const fetchImpl = fetchPorCaminho({
    "/authorized_payments/inv-baixo": {
      id: "inv-baixo",
      preapproval_id: "pre-ok",
      status: "processed",
      transaction_amount: 1,
      currency_id: "BRL",
      external_reference: "sgxabc",
      payment: { id: 56, status: "approved" },
    },
    "/preapproval/pre-ok": {
      id: "pre-ok",
      status: "authorized",
      external_reference: "sgxabc",
      payer_email: EMAIL,
      next_payment_date: "2027-02-20T12:00:00.000Z",
    },
  });

  const res = resFake();
  await tratarWebhook(
    reqWebhook({ topico: "subscription_authorized_payment", dataId: "inv-baixo" }),
    res,
    depsBase(db, fetchImpl)
  );

  assert.equal(res.out.body, "valor-invalido");
  assert.equal(db._docs["assinaturas/" + EMAIL].expiraEm, 1);
});

test("reenvio do mesmo evento é idempotente e não soma prazo", async () => {
  const db = criarDbMemoria();
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-90": {
      id: "pay-90",
      status: "approved",
      transaction_amount: 49.99,
      metadata: { email: EMAIL, plano: "noventa" },
      additional_info: { items: [{ id: "plano-90-dias" }] },
    },
  });
  const deps = depsBase(db, fetchImpl);

  const res1 = resFake();
  await tratarWebhook(reqWebhook({ topico: "payment", dataId: "pay-90" }), res1, deps);
  const expira1 = db._docs["assinaturas/" + EMAIL].expiraEm;

  const res2 = resFake();
  await tratarWebhook(reqWebhook({ topico: "payment", dataId: "pay-90" }), res2, deps);

  assert.equal(res1.out.body, "aplicado");
  assert.equal(res2.out.body, "repetido");
  assert.equal(db._docs["assinaturas/" + EMAIL].expiraEm, expira1);
});

test("IPN legado sem assinatura v2 responde 200 e não processa", async () => {
  const res = resFake();
  await tratarWebhook(
    {
      method: "POST",
      query: { topic: "payment", id: "12345" },
      headers: {},
      body: {},
    },
    res,
    depsBase(criarDbMemoria(), async () => {
      throw new Error("nao deveria buscar");
    })
  );
  assert.equal(res.out.statusCode, 200);
  assert.deepEqual(res.out.body, { ok: true, ignorado: "ipn_legado" });
});

test("IPN legado merchant_order também responde 200", async () => {
  const res = resFake();
  await tratarWebhook(
    {
      method: "GET",
      query: { topic: "merchant_order", id: "999" },
      headers: {},
      body: {},
    },
    res,
    depsBase(criarDbMemoria(), async () => {
      throw new Error("nao deveria buscar");
    })
  );
  assert.equal(res.out.statusCode, 200);
  assert.equal(res.out.body.ignorado, "ipn_legado");
});

test("checkout grava atribuicao, ip e userAgent em mpReferencias, fora do metadata", async () => {
  const db = criarDbMemoria();
  let preferencia = null;
  const fetchImpl = async (url, opcoes) => {
    preferencia = JSON.parse(opcoes.body);
    return {
      ok: true,
      status: 201,
      text: async () =>
        JSON.stringify({
          id: "pref-attr",
          init_point: "https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=pref-attr",
        }),
    };
  };
  const req = {
    method: "POST",
    ip: "203.0.113.9",
    headers: {
      authorization: "Bearer jwt-fixture",
      origin: "https://sagaxedu.com.br",
      "x-forwarded-for": "198.51.100.7, 10.0.0.1",
      "user-agent": "FixtureAgent/1.0",
    },
    body: {
      plano: "noventa",
      atribuicao: {
        primeiroToque: { ttclid: "abc.DEF-1", utm_source: "tiktok", em: 1 },
        ttp: "ttp-cookie",
        consentAds: "sim",
        pagina: "/",
      },
    },
  };
  const res = resFake();
  await tratarCheckout(req, res, depsBase(db, fetchImpl));
  assert.equal(res.out.statusCode, 200);
  assert.equal(preferencia.metadata.ttclid, undefined);
  const hex = Object.keys(db._docs).find((k) => k.startsWith("mpReferencias/") && db._docs[k].preferenceId === "pref-attr");
  const ref = db._docs[hex];
  assert.equal(ref.ip, "198.51.100.7");
  assert.equal(ref.userAgent, "FixtureAgent/1.0");
  assert.equal(ref.atribuicao.ttp, "ttp-cookie");
  assert.equal(ref.atribuicao.consentAds, "sim");
  assert.ok(ref.checkoutEm);
});

test("primeira compra depois de liberação manual ainda conta como primeira", async () => {
  const db = criarDbMemoria();
  await db.collection("assinaturas").doc(EMAIL).set({
    ativa: true,
    plano: "90 dias",
    liberadoEm: 1,
    liberadoPor: "painel",
    expiraEm: Date.now() + 86400000,
  });
  const fetchImpl = fetchPorCaminho({
    "/v1/payments/pay-manual": {
      id: "pay-manual",
      status: "approved",
      transaction_amount: 49.99,
      currency_id: "BRL",
      metadata: { email: EMAIL, plano: "noventa" },
      additional_info: { items: [{ id: "plano-90-dias" }] },
    },
  });
  const res = resFake();
  await tratarWebhook(reqWebhook({ topico: "payment", dataId: "pay-manual" }), res, depsBase(db, fetchImpl));
  const marca = db._docs["webhooksProcessados/mp:pay-manual:payment.approved"];
  assert.equal(marca.primeiraCompra, true);
  assert.equal(marca.tipoConversao, "primeira");
  assert.equal(db._docs["assinaturas/" + EMAIL].primeiraCompraPagaEm > 1, true);
});

test("dois avisos da primeira mensalidade geram uma só primeiraCompra", async () => {
  const db = criarDbMemoria();
  await db.collection("mpReferencias").doc("sgxmensal").set({
    email: EMAIL,
    plano: "mensal",
    preapprovalId: "pre-dup",
  });
  const fetchImpl = fetchPorCaminho({
    "/preapproval/pre-dup": {
      id: "pre-dup",
      status: "authorized",
      external_reference: "sgxmensal",
      payer_email: EMAIL,
      next_payment_date: "2027-01-20T12:00:00.000Z",
    },
    "/v1/payments/pay-dup": {
      id: "pay-dup",
      status: "approved",
      transaction_amount: 19.99,
      currency_id: "BRL",
      metadata: { email: EMAIL, plano: "mensal", preapproval_id: "pre-dup" },
      preapproval_id: "pre-dup",
      additional_info: { items: [{ id: "plano-mensal" }] },
    },
  });
  const deps = depsBase(db, fetchImpl);
  const res1 = resFake();
  await tratarWebhook(reqWebhook({ topico: "subscription_preapproval", dataId: "pre-dup" }), res1, deps);
  const res2 = resFake();
  await tratarWebhook(reqWebhook({ topico: "payment", dataId: "pay-dup" }), res2, deps);

  const m1 = db._docs["webhooksProcessados/mp:pre-dup:subscription_preapproval.authorized"];
  const m2 = db._docs["webhooksProcessados/mp:pay-dup:payment.approved"];
  const primeiras = [m1, m2].filter((m) => m && m.primeiraCompra === true);
  assert.equal(primeiras.length, 1);
  assert.equal(db._docs["tiktokConversoes/mp:sub:pre-dup:primeira"] != null, true);
});
