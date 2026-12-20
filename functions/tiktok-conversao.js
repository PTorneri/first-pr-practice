// Manda a compra para o TikTok, para que a campanha otimize por venda e não
// por clique.
//
// O checkout é do Mercado Pago (e, na transição, ainda da Cakto), num domínio
// que não é nosso, então um pixel no navegador nunca veria esta conversão — o
// servidor é a única fonte possível.
//
// A idempotência de PAGAMENTO continua em webhooksProcessados. A de ANÚNCIO
// mora em tiktokEnvios/{chave} e tiktokConversoes/{conversaoId}: dois avisos
// da primeira mensalidade não podem virar duas vendas no relatório.

const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const { getFirestore } = require("firebase-admin/firestore");
const { deveEnviar, montarCorpo, enviar, conversaoIdDe, hashEmail } = require("./tiktok");

const TIKTOK_TOKEN = defineSecret("TIKTOK_TOKEN");

const REGIAO = "southamerica-east1";
const LOCK_MS = 2 * 60 * 1000;

function motivoIgnorado(marca) {
  if (!marca) return "marca-ausente";
  if (!deveEnviar(marca)) {
    if (marca.tipoConversao === "renovacao") return "renovacao";
    if (marca.tipoConversao === "recompra") return "recompra";
    if (marca.primeiraCompra !== true) return "nao-e-primeira-compra";
    return "acao-nao-converte";
  }
  if (!marca.email) return "sem-email";
  return null;
}

async function registrarIgnorado(db, chave, marca, motivo, agora) {
  await db.collection("tiktokEnvios").doc(String(chave)).set({
    status: "ignorado",
    motivo: motivo,
    conversaoId: marca ? conversaoIdDe(marca) : null,
    transacao: marca && marca.transacao ? marca.transacao : null,
    em: agora,
  }, { merge: true });
}

async function adquirirLock(db, chave, agora) {
  const ref = db.collection("tiktokEnvios").doc(String(chave));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const dados = snap.exists ? snap.data() : null;
    if (dados && dados.status === "enviado") {
      return { ok: false, motivo: "duplicado" };
    }
    if (dados && dados.status === "enviando" && dados.lockEm && agora - dados.lockEm < LOCK_MS) {
      return { ok: false, motivo: "lock" };
    }
    tx.set(ref, {
      status: "enviando",
      lockEm: agora,
      em: agora,
    }, { merge: true });
    return { ok: true };
  });
}

async function processarConversao({ db, marca, chave, token, fetchImpl, agora, log }) {
  const t = agora || Date.now();
  const logger_ = log || logger;
  const motivo = motivoIgnorado(marca);
  if (motivo) {
    logger_.info("[tiktok] evento nao e conversao, ignorado", {
      evento: marca && marca.evento, acao: marca && marca.acao, motivo: motivo,
    });
    if (db) await registrarIgnorado(db, chave, marca, motivo, t);
    return { status: "ignorado", motivo: motivo };
  }

  const conversaoId = conversaoIdDe(marca);

  if (db) {
    const lock = await adquirirLock(db, chave, t);
    if (!lock.ok) {
      if (lock.motivo === "duplicado") {
        await db.collection("tiktokEnvios").doc(String(chave)).set({
          status: "duplicado",
          conversaoId: conversaoId,
          em: t,
        }, { merge: true });
      }
      return { status: lock.motivo === "duplicado" ? "duplicado" : "lock" };
    }
  }

  const corpo = montarCorpo({
    email: marca.email,
    uid: marca.uid,
    transacao: marca.transacao || chave,
    conversaoId: conversaoId,
    valor: marca.valor,
    moeda: marca.moeda,
    em: marca.em || t,
    oferta: marca.oferta,
    codigoDeTeste: marca.codigoDeTeste,
    ttclid: marca.ttclid,
    ttp: marca.ttp,
    ip: marca.ip,
    userAgent: marca.userAgent,
    consentAds: marca.consentAds,
  });

  if (marca.codigoDeTeste) {
    logger_.warn("[tiktok] MARCA DE TESTE: o evento vai para a caixa de testes", {
      transacao: marca.transacao,
    });
  }

  const r = await enviar(corpo, token, fetchImpl);

  const registro = {
    status: r.ok ? "enviado" : "erro",
    conversaoId: conversaoId,
    eventId: conversaoId,
    transacao: marca.transacao || null,
    http: r.http,
    code: r.code,
    requestId: r.requestId,
    emailHash: hashEmail(marca.email),
    em: t,
  };

  if (db) {
    await db.collection("tiktokEnvios").doc(String(chave)).set(registro, { merge: true });
  }

  if (r.ok) {
    logger_.info("[tiktok] conversao enviada", {
      transacao: marca.transacao, valor: marca.valor, conversaoId: conversaoId,
    });
  } else {
    logger_.error("[tiktok] conversao recusada", {
      transacao: marca.transacao, http: r.http, code: r.code,
    });
  }

  return { status: registro.status, resposta: r, corpo: corpo };
}

exports.tiktokConversao = onDocumentCreated(
  {
    document: "webhooksProcessados/{chave}",
    region: REGIAO,
    secrets: [TIKTOK_TOKEN],
    retry: false,
  },
  async (evento) => {
    const marca = evento.data && evento.data.data();
    const db = getFirestore();
    await processarConversao({
      db: db,
      marca: marca,
      chave: evento.params.chave,
      token: TIKTOK_TOKEN.value(),
    });
  }
);

exports.processarConversao = processarConversao;
exports.motivoIgnorado = motivoIgnorado;
exports.LOCK_MS = LOCK_MS;
