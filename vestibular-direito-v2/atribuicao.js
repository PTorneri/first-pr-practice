// Captura de atribuição de anúncio — ttclid, UTMs e o cookie _ttp do TikTok.
//
// Script clássico, sem defer e sem type="module": precisa rodar ANTES do
// DESVIO_DA_RAIZ e do redirecionador, senão o replace() troca de página e o
// toque se perde. Quem injeta é o build-paginas.js, em todas as portas.
//
// A chave v2_atribuicao fica fora do namespace de trilha, ao lado de
// v2_trilha: o clique do anúncio acontece antes de existir curso escolhido.

(function () {
  "use strict";

  var LS = "v2_atribuicao";
  var NOVENTA_DIAS = 90 * 24 * 60 * 60 * 1000;
  var MAX = 512;
  var CAMPOS_UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];

  function sanitizarTexto(valor) {
    if (valor == null) return "";
    var s = String(valor).trim();
    if (!s) return "";
    return s.length > MAX ? s.slice(0, MAX) : s;
  }

  function sanitizarTtclid(valor) {
    var s = sanitizarTexto(valor);
    if (!s) return "";
    if (!/^[A-Za-z0-9._-]+$/.test(s)) return "";
    return s;
  }

  function lerCookie(nome) {
    try {
      var partes = String(document.cookie || "").split(";");
      for (var i = 0; i < partes.length; i++) {
        var p = partes[i].trim();
        if (p.indexOf(nome + "=") === 0) {
          return decodeURIComponent(p.slice(nome.length + 1));
        }
      }
    } catch (e) {}
    return "";
  }

  function ler() {
    try {
      var bruto = localStorage.getItem(LS);
      if (!bruto) return {};
      var obj = JSON.parse(bruto);
      return obj && typeof obj === "object" ? obj : {};
    } catch (e) {
      return {};
    }
  }

  function gravar(obj) {
    try {
      localStorage.setItem(LS, JSON.stringify(obj));
    } catch (e) { /* localStorage bloqueado: o toque desta visita se perde */ }
  }

  function toqueVivo(toque, agora) {
    if (!toque || typeof toque !== "object") return false;
    var em = Number(toque.em);
    if (!em || isNaN(em)) return false;
    return agora - em <= NOVENTA_DIAS;
  }

  function paramsDaUrl() {
    var out = {};
    try {
      var q = new URLSearchParams(location.search || "");
      var ttclid = sanitizarTtclid(q.get("ttclid"));
      if (ttclid) out.ttclid = ttclid;
      for (var i = 0; i < CAMPOS_UTM.length; i++) {
        var v = sanitizarTexto(q.get(CAMPOS_UTM[i]));
        if (v) out[CAMPOS_UTM[i]] = v;
      }
    } catch (e) {}
    return out;
  }

  function montarToque(params, agora) {
    var toque = {};
    Object.keys(params).forEach(function (k) {
      if (params[k]) toque[k] = params[k];
    });
    var landing = sanitizarTexto(location.pathname);
    if (landing) toque.landing = landing;
    var referrer = sanitizarTexto(document.referrer);
    if (referrer) toque.referrer = referrer;
    toque.em = agora;
    return toque;
  }

  function capturar() {
    var agora = Date.now();
    var estado = ler();
    var mudou = false;

    if (estado.primeiroToque && !toqueVivo(estado.primeiroToque, agora)) {
      delete estado.primeiroToque;
      mudou = true;
    }
    if (estado.ultimoToque && !toqueVivo(estado.ultimoToque, agora)) {
      delete estado.ultimoToque;
      mudou = true;
    }

    var params = paramsDaUrl();
    var temToque = !!(params.ttclid || params.utm_source || params.utm_medium ||
      params.utm_campaign || params.utm_content || params.utm_term);

    if (temToque) {
      var toque = montarToque(params, agora);
      if (!estado.primeiroToque) estado.primeiroToque = toque;
      estado.ultimoToque = toque;
      mudou = true;
    }

    var ttp = sanitizarTexto(lerCookie("_ttp"));
    if (ttp) {
      estado.ttp = ttp;
      mudou = true;
    }

    if (mudou) gravar(estado);
    return estado;
  }

  function consentAds() {
    try {
      return localStorage.getItem("v2_consent_ads") || "";
    } catch (e) {
      return "";
    }
  }

  function paraEnvio() {
    var estado = capturar();
    var out = {};
    if (estado.primeiroToque) out.primeiroToque = estado.primeiroToque;
    if (estado.ultimoToque) out.ultimoToque = estado.ultimoToque;
    if (estado.ttp) out.ttp = estado.ttp;
    var consent = consentAds();
    if (consent) out.consentAds = consent;
    return out;
  }

  window.VD_ATRIBUICAO = {
    ler: ler,
    capturar: capturar,
    paraEnvio: paraEnvio,
    consentAds: consentAds,
  };

  capturar();
})();
