// Testes da correção por IA no servidor.
//
// Rodar:  cd functions && node --test ia.test.js
//
// Sem rede: Auth, Firestore, App Check e Gemini entram falsos.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  tratarCorrigirIA,
  reservarCota,
  partesBRT,
  MSG_LIMITE_TRIAL,
  MSG_LIMITE_PAGO,
  MSG_LIMITE_TRIAL_DIA,
} = require("./ia");
const {
  maxOutputTokens,
  MAX_OUTPUT_DISSERTATIVA,
  MAX_OUTPUT_REDACAO,
  montarPedido,
  EIXOS,
} = require("./ia-prompt");
const { criarDbMemoria } = require("./mp-memoria");

const EMAIL = "aluno.fixture@example.com";
const UID = "uid-fixture";
const API_KEY = "gemini-key-de-teste";

// 20/12/2026 15:00 UTC = 12:00 em São Paulo, ainda dia 20.
const AGORA = Date.parse("2026-12-20T15:00:00.000Z");
const CRIADO_NO_TESTE = "2026-12-18T12:00:00.000Z";
const CRIADO_FORA_DO_TESTE = "2026-12-01T12:00:00.000Z";

function palavras(n) {
  return Array.from({ length: n }, (_, i) => "palavra" + i).join(" ");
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

function geminiOk(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
    }),
  };
}

function corpoDissertativa(nPalavras) {
  return {
    tipo: "dissertativa",
    texto: palavras(nPalavras || 20),
    area: "Direito",
    textoApoio: "Texto de apoio.",
    comando: "Explique o instituto.",
    pontosEsperados: ["Define o instituto", "Aplica ao caso"],
  };
}

function corpoRedacao(nPalavras) {
  return {
    tipo: "redacao",
    texto: palavras(nPalavras || 80),
    tema: "Tema de teste",
    titulo: "Um título",
    formato: "fgv",
    modelo: "tema abstrato",
    textoApoio: "Coletânea.",
    comando: "Disserte.",
    pontosEsperados: ["Tese clara", "Usa a coletânea"],
  };
}

function depsBase(db, extras) {
  const fetchCalls = [];
  const deps = Object.assign(
    {
      db: db,
      agora: AGORA,
      getApiKey: () => API_KEY,
      verifyIdToken: async () => ({
        uid: UID,
        email: EMAIL,
        email_verified: true,
      }),
      getUser: async () => ({
        uid: UID,
        email: EMAIL,
        metadata: { creationTime: CRIADO_NO_TESTE },
      }),
      verifyAppCheck: async () => ({ appId: "app-de-teste" }),
      fetchImpl: async (url, opts) => {
        fetchCalls.push({ url: url, opts: opts, body: JSON.parse(opts.body) });
        return geminiOk({
          criterios: [],
          faixa: "precisa_ajuste",
          erroMaisCaro: "x",
          oQueFazer: "y",
        });
      },
      logger: { warn() {}, error() {}, info() {} },
    },
    extras || {}
  );
  deps._fetchCalls = fetchCalls;
  return deps;
}

function reqAuth(body, headersExtra) {
  return {
    method: "POST",
    headers: Object.assign(
      {
        origin: "https://sagaxedu.com.br",
        authorization: "Bearer token-de-teste",
        "x-firebase-appcheck": "appcheck-de-teste",
      },
      headersExtra || {}
    ),
    body: body,
  };
}

async function chamar(deps, body, headersExtra) {
  const res = resFake();
  await tratarCorrigirIA(reqAuth(body, headersExtra), res, deps);
  return res.out;
}

async function pagar(db) {
  await db.collection("assinaturas").doc(EMAIL).set({
    ativa: true,
    plano: "mensal",
    expiraEm: AGORA + 10 * 86400000,
  });
}

// ---------- data BRT ----------

test("data e mês da cota saem no fuso de São Paulo", () => {
  // 21/12/2026 02:30 UTC ainda é 20/12 em São Paulo (UTC-3).
  const p = partesBRT(Date.parse("2026-12-21T02:30:00.000Z"));
  assert.equal(p.dia, "2026-12-20");
  assert.equal(p.mes, "2026-12");
});

// ---------- maxOutputTokens ----------

test("maxOutputTokens é 2560 na dissertativa e 4096 na redação", () => {
  assert.equal(MAX_OUTPUT_DISSERTATIVA, 2560);
  assert.equal(MAX_OUTPUT_REDACAO, 4096);
  assert.equal(maxOutputTokens("dissertativa"), 2560);
  assert.equal(maxOutputTokens("redacao"), 4096);
  assert.equal(montarPedido("dissertativa", corpoDissertativa()).maxOutputTokens, 2560);
  assert.equal(montarPedido("redacao", corpoRedacao()).maxOutputTokens, 4096);
});

test("a chamada ao Gemini leva o maxOutputTokens do tipo", async () => {
  const db = criarDbMemoria();
  const deps = depsBase(db);
  const out = await chamar(deps, corpoDissertativa());
  assert.equal(out.statusCode, 200);
  assert.equal(deps._fetchCalls[0].body.generationConfig.maxOutputTokens, 2560);

  const deps2 = depsBase(db);
  const out2 = await chamar(deps2, corpoRedacao());
  assert.equal(out2.statusCode, 200);
  assert.equal(deps2._fetchCalls[0].body.generationConfig.maxOutputTokens, 4096);
});

// ---------- autenticação ----------

test("pedido sem Bearer é recusado", async () => {
  const db = criarDbMemoria();
  const res = resFake();
  await tratarCorrigirIA(
    { method: "POST", headers: { origin: "https://sagaxedu.com.br" }, body: corpoDissertativa() },
    res,
    depsBase(db)
  );
  assert.equal(res.out.statusCode, 401);
  assert.equal(res.out.body.codigo, "unauthenticated");
});

test("e-mail não verificado é recusado", async () => {
  const db = criarDbMemoria();
  const deps = depsBase(db, {
    verifyIdToken: async () => ({ uid: UID, email: EMAIL, email_verified: false }),
  });
  const out = await chamar(deps, corpoDissertativa());
  assert.equal(out.statusCode, 401);
});

test("App Check inválido é recusado", async () => {
  const db = criarDbMemoria();
  const deps = depsBase(db, {
    verifyAppCheck: async () => {
      throw new Error("token ruim");
    },
  });
  const out = await chamar(deps, corpoDissertativa());
  assert.equal(out.statusCode, 401);
  assert.equal(out.body.codigo, "app-check");
});

// ---------- palavras ----------

test("dissertativa com mais de 500 palavras é 400", async () => {
  const db = criarDbMemoria();
  const deps = depsBase(db);
  const out = await chamar(deps, corpoDissertativa(501));
  assert.equal(out.statusCode, 400);
  assert.equal(out.body.codigo, "invalid-argument");
  assert.equal(deps._fetchCalls.length, 0);
  assert.equal(db._docs["uso_ia/" + UID], undefined);
});

test("redação com mais de 1200 palavras é 400", async () => {
  const db = criarDbMemoria();
  await pagar(db);
  const deps = depsBase(db);
  const out = await chamar(deps, corpoRedacao(1201));
  assert.equal(out.statusCode, 400);
  assert.equal(out.body.codigo, "invalid-argument");
  assert.equal(deps._fetchCalls.length, 0);
});

test("dissertativa com 500 palavras passa da barreira de tamanho", async () => {
  const db = criarDbMemoria();
  const out = await chamar(depsBase(db), corpoDissertativa(500));
  assert.equal(out.statusCode, 200);
});

// ---------- trial ----------

test("trial barra a terceira correção do dia", async () => {
  const db = criarDbMemoria();
  const deps = depsBase(db);
  assert.equal((await chamar(deps, corpoDissertativa())).statusCode, 200);
  assert.equal((await chamar(depsBase(db), corpoDissertativa())).statusCode, 200);
  const terceira = await chamar(depsBase(db), corpoDissertativa());
  assert.equal(terceira.statusCode, 429);
  assert.equal(terceira.body.erro, MSG_LIMITE_TRIAL_DIA);
  const uso = db._docs["uso_ia/" + UID];
  assert.equal(uso.diario["2026-12-20"], 2);
  assert.equal(uso.trial_total, 2);
});

test("trial barra a sexta correção no total, mesmo em outro dia", async () => {
  const db = criarDbMemoria();
  await db.collection("uso_ia").doc(UID).set({
    diario: { "2026-12-19": 2, "2026-12-18": 2 },
    mensal: { "2026-12": 4 },
    trial_total: 5,
  });
  const out = await chamar(depsBase(db), corpoDissertativa());
  assert.equal(out.statusCode, 429);
  assert.equal(out.body.erro, MSG_LIMITE_TRIAL);
  assert.equal(db._docs["uso_ia/" + UID].trial_total, 5);
});

test("trial consome trial_total e o teto de 5 vale", async () => {
  const db = criarDbMemoria();
  await db.collection("uso_ia").doc(UID).set({
    diario: { "2026-12-19": 2, "2026-12-18": 2 },
    mensal: { "2026-12": 4 },
    trial_total: 4,
  });
  const quinta = await chamar(depsBase(db), corpoDissertativa());
  assert.equal(quinta.statusCode, 200);
  assert.equal(db._docs["uso_ia/" + UID].trial_total, 5);
  const sexta = await chamar(depsBase(db), corpoDissertativa());
  assert.equal(sexta.statusCode, 429);
  assert.equal(sexta.body.erro, MSG_LIMITE_TRIAL);
});

// ---------- pago ----------

test("assinante barra a sexta correção do dia", async () => {
  const db = criarDbMemoria();
  await pagar(db);
  await db.collection("uso_ia").doc(UID).set({
    diario: { "2026-12-20": 5 },
    mensal: { "2026-12": 5 },
    trial_total: 0,
  });
  const out = await chamar(depsBase(db), corpoDissertativa());
  assert.equal(out.statusCode, 429);
  assert.equal(out.body.erro, MSG_LIMITE_PAGO);
});

test("assinante barra a 31ª correção do mês", async () => {
  const db = criarDbMemoria();
  await pagar(db);
  await db.collection("uso_ia").doc(UID).set({
    diario: { "2026-12-20": 1 },
    mensal: { "2026-12": 30 },
    trial_total: 0,
  });
  const out = await chamar(depsBase(db), corpoDissertativa());
  assert.equal(out.statusCode, 429);
  assert.equal(out.body.erro, MSG_LIMITE_PAGO);
  assert.equal(db._docs["uso_ia/" + UID].mensal["2026-12"], 30);
});

test("assinatura vencida e teste acabado não corrige", async () => {
  const db = criarDbMemoria();
  await db.collection("assinaturas").doc(EMAIL).set({
    ativa: true,
    expiraEm: AGORA - 1000,
  });
  const deps = depsBase(db, {
    getUser: async () => ({
      uid: UID,
      metadata: { creationTime: CRIADO_FORA_DO_TESTE },
    }),
  });
  const out = await chamar(deps, corpoDissertativa());
  assert.equal(out.statusCode, 403);
});

test("assinatura ativa ganha do teste: teto pago, não o do trial", async () => {
  const db = criarDbMemoria();
  await pagar(db);
  await db.collection("uso_ia").doc(UID).set({
    diario: { "2026-12-20": 2 },
    mensal: { "2026-12": 2 },
    trial_total: 2,
  });
  const out = await chamar(depsBase(db), corpoDissertativa());
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.cota.plano, "pago");
  assert.equal(db._docs["uso_ia/" + UID].diario["2026-12-20"], 3);
});

// ---------- atomicidade e falha da API ----------

test("duas reservas simultâneas com uma vaga só deixam passar uma", async () => {
  const db = criarDbMemoria();
  await db.collection("uso_ia").doc(UID).set({
    diario: { "2026-12-20": 1 },
    mensal: { "2026-12": 1 },
    trial_total: 1,
  });

  const resultados = await Promise.allSettled([
    reservarCota(db, UID, "trial", AGORA),
    reservarCota(db, UID, "trial", AGORA),
  ]);
  const ok = resultados.filter((r) => r.status === "fulfilled");
  const falha = resultados.filter((r) => r.status === "rejected");
  assert.equal(ok.length, 1);
  assert.equal(falha.length, 1);
  assert.equal(falha[0].reason.status, 429);
  assert.equal(db._docs["uso_ia/" + UID].diario["2026-12-20"], 2);
  assert.equal(db._docs["uso_ia/" + UID].trial_total, 2);
});

test("falha do Gemini não devolve a cota reservada", async () => {
  const db = criarDbMemoria();
  const deps = depsBase(db, {
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: { message: "boom" } }),
    }),
  });
  const out = await chamar(deps, corpoDissertativa());
  assert.equal(out.statusCode, 502);
  assert.equal(db._docs["uso_ia/" + UID].diario["2026-12-20"], 1);
  assert.equal(db._docs["uso_ia/" + UID].trial_total, 1);
});

test("consulta de cota não gasta correção", async () => {
  const db = criarDbMemoria();
  const out = await chamar(depsBase(db), { acao: "cota" });
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.cota.plano, "trial");
  assert.equal(out.body.cota.restantesHoje, 2);
  assert.equal(db._docs["uso_ia/" + UID], undefined);
});

test("schema da redação no servidor cobre os mesmos eixos da rubrica do app", () => {
  const fonte = fs.readFileSync(
    path.join(__dirname, "..", "vestibular-direito-v2", "rubrica.js"),
    "utf8"
  );
  EIXOS.forEach((eixo) => {
    assert.match(fonte, new RegExp('chave: "' + eixo.chave + '"'));
    eixo.bandas.forEach((banda) => {
      assert.match(fonte, new RegExp('chave: "' + banda.chave + '"'));
    });
  });
});
