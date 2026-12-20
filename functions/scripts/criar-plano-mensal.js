#!/usr/bin/env node
// Cria o plano mensal do sagax no Mercado Pago via API.
//
// Planos criados no painel web NÃO disparam webhook para esta aplicação.
// Por isso o plano precisa nascer daqui, com o mesmo access token que as
// Cloud Functions usam.
//
// Uso, depois de provisionar o token:
//
//   MP_ACCESS_TOKEN=... node functions/scripts/criar-plano-mensal.js
//
// O script imprime o `id` do plano. Grave-o como parâmetro da função:
//
//   firebase functions:params:set MP_MONTHLY_PLAN_ID=...
//
// ou, no deploy:
//
//   MP_MONTHLY_PLAN_ID=... firebase deploy --only functions
//
// Não cole o token no repositório. Não use credencial de teste em produção.

const PLANO = {
  reason: "sagax — mensal",
  auto_recurring: {
    frequency: 1,
    frequency_type: "months",
    transaction_amount: 19.99,
    currency_id: "BRL",
  },
  back_url: "https://sagaxedu.com.br/",
};

async function main() {
  const token = process.env.MP_ACCESS_TOKEN;
  if (!token) {
    console.error("Defina MP_ACCESS_TOKEN no ambiente. Não passe o token como argumento.");
    process.exit(1);
  }

  const resposta = await fetch("https://api.mercadopago.com/preapproval_plan", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(PLANO),
  });

  const texto = await resposta.text();
  let json = null;
  try {
    json = texto ? JSON.parse(texto) : null;
  } catch (e) {
    json = { raw: texto };
  }

  if (!resposta.ok) {
    console.error("O Mercado Pago recusou a criação do plano:", resposta.status);
    console.error(JSON.stringify(json, null, 2));
    process.exit(1);
  }

  console.log("Plano mensal criado.");
  console.log("id:", json.id);
  console.log("init_point:", json.init_point || "(não veio)");
  console.log("");
  console.log("Próximo passo: grave o id em MP_MONTHLY_PLAN_ID e publique as funções.");
  console.log("Cadastre o webhook em:");
  console.log("  https://southamerica-east1-app-fgv-insper.cloudfunctions.net/mercadopagoWebhook");
}

main().catch((err) => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
