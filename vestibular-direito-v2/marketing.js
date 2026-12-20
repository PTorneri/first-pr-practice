// Pixel do TikTok, GA4 e o consentimento que os precede.
//
// Carrega na landing E nas páginas de trilha, sempre depois do aceite.
// Nada de Google ou TikTok é buscado antes de v2_consent_ads === "sim".
// O Consent Mode v2 default denied já foi declarado no <head> pelo template
// e pelo gerador — este arquivo só atualiza o consentimento e dispara eventos.

(function () {
  "use strict";

  var PIXEL = "DA2VL8JC77U74CG8DEO0";
  var GA4 = "G-TND3FJDK2F";
  var LS = "v2_consent_ads";
  var CONTENT_ID = "sagax-assinatura";
  var CONTAS_TESTE_EMAILS = ["john.doe@example.com"];
  var CONTAS_TESTE_UIDS = [
    "23zmN1yaewVALBiokFwCaY11jYH3",
    "ccdas9leu4V8Nfpb3SfXRoBmjsG3",
  ];

  var jaDisparado = {};
  var carregado = false;

  function lido() {
    try { return localStorage.getItem(LS); } catch (e) { return null; }
  }

  function grava(valor) {
    try { localStorage.setItem(LS, valor); } catch (e) { /* bloqueado: segue sem pixel */ }
  }

  function consentiu() {
    return lido() === "sim";
  }

  function gtagSafe() {
    window.dataLayer = window.dataLayer || [];
    if (typeof window.gtag !== "function") {
      window.gtag = function () { window.dataLayer.push(arguments); };
    }
    return window.gtag;
  }

  function atualizarConsentimento(estado) {
    gtagSafe()("consent", "update", {
      ad_storage: estado,
      analytics_storage: estado,
      ad_user_data: estado,
      ad_personalization: estado,
    });
  }

  function carregarGa4() {
    if (document.getElementById("sagax-ga4")) return;
    var s = document.createElement("script");
    s.id = "sagax-ga4";
    s.async = true;
    s.src = "https://www.googletagmanager.com/gtag/js?id=" + GA4;
    document.head.appendChild(s);
    gtagSafe()("js", new Date());
    gtagSafe()("config", GA4, { send_page_view: true });
  }

  function carregarPixel() {
    (function (w, d, t) {
      w.TiktokAnalyticsObject = t;
      var ttq = w[t] = w[t] || [];
      ttq.methods = ["page", "track", "identify", "instances", "debug", "on", "off", "once",
        "ready", "alias", "group", "enableCookie", "disableCookie", "holdConsent",
        "revokeConsent", "grantConsent"];
      ttq.setAndDefer = function (t, e) {
        t[e] = function () { t.push([e].concat(Array.prototype.slice.call(arguments, 0))); };
      };
      for (var i = 0; i < ttq.methods.length; i++) ttq.setAndDefer(ttq, ttq.methods[i]);
      ttq.instance = function (t) {
        for (var e = ttq._i[t] || [], n = 0; n < ttq.methods.length; n++) {
          ttq.setAndDefer(e, ttq.methods[n]);
        }
        return e;
      };
      ttq.load = function (e, n) {
        var r = "https://analytics.tiktok.com/i18n/pixel/events.js";
        ttq._i = ttq._i || {}; ttq._i[e] = []; ttq._i[e]._u = r;
        ttq._t = ttq._t || {}; ttq._t[e] = +new Date();
        ttq._o = ttq._o || {}; ttq._o[e] = n || {};
        n = document.createElement("script");
        n.type = "text/javascript"; n.async = true; n.src = r + "?sdkid=" + e + "&lib=" + t;
        e = document.getElementsByTagName("script")[0];
        e.parentNode.insertBefore(n, e);
      };
      ttq.load(PIXEL);
    })(window, document, "ttq");

    if (window.ttq && window.ttq.page) window.ttq.page();
  }

  function carregarMedicao() {
    if (!consentiu() || carregado) return;
    carregado = true;
    atualizarConsentimento("granted");
    carregarGa4();
    carregarPixel();
    ligarFunil();
    aplicarUserProps();
  }

  function ga(nome, params) {
    if (!consentiu()) return;
    gtagSafe()("event", nome, params || {});
  }

  function tt(nome, params) {
    if (!consentiu()) return;
    if (!window.ttq || !window.ttq.track) return;
    window.ttq.track(nome, params || { content_type: "product", content_id: CONTENT_ID });
  }

  function umaVez(chave, fn) {
    if (jaDisparado[chave]) return;
    jaDisparado[chave] = true;
    fn();
  }

  function observarPlanos() {
    var alvo = document.getElementById("planos");
    if (!alvo || !window.IntersectionObserver) return;
    var obs = new IntersectionObserver(function (entradas) {
      for (var i = 0; i < entradas.length; i++) {
        if (entradas[i].isIntersecting) {
          umaVez("view_plans", function () {
            ga("view_plans");
            tt("ViewContent");
          });
          obs.disconnect();
          return;
        }
      }
    }, { threshold: 0.2 });
    obs.observe(alvo);
  }

  function observarCtas() {
    document.addEventListener("click", function (e) {
      var alvo = e.target && e.target.closest && e.target.closest("[data-cta-comecar]");
      if (!alvo) return;
      var texto = (alvo.textContent || "").trim();
      ga("cta_start_click", { cta_text: texto });
      tt("ClickButton", { content_type: "product", content_id: CONTENT_ID });
    }, true);
  }

  function ligarFunil() {
    observarPlanos();
    observarCtas();
  }

  function ehContaTeste(uid, email) {
    if (uid && CONTAS_TESTE_UIDS.indexOf(uid) !== -1) return true;
    var e = String(email || "").trim().toLowerCase();
    return !!(e && CONTAS_TESTE_EMAILS.indexOf(e) !== -1);
  }

  function aplicarUserProps(user) {
    if (!consentiu()) return;
    var trilha = window.VD_TRILHA_URL || "";
    try {
      if (!trilha) trilha = localStorage.getItem("v2_trilha") || "";
    } catch (e) {}
    var uid = user && user.uid;
    var email = user && user.email;
    gtagSafe()("set", "user_properties", {
      trilha: trilha || undefined,
      is_test: ehContaTeste(uid, email) ? "true" : "false",
    });
  }

  function evento(nomeGa, params, nomeTt, paramsTt) {
    if (!consentiu()) return;
    if (nomeGa) ga(nomeGa, params);
    if (nomeTt) tt(nomeTt, paramsTt);
  }

  function registrarCadastro(user) {
    if (!user || !user.uid || !consentiu()) return;
    var criado = user.metadata && user.metadata.creationTime
      ? Date.parse(user.metadata.creationTime)
      : NaN;
    if (isNaN(criado) || Date.now() - criado > 10 * 60 * 1000) return;
    var chave = "v2_evt_cadastro_" + user.uid;
    try {
      if (localStorage.getItem(chave)) return;
      localStorage.setItem(chave, "1");
    } catch (e) {}
    ga("sign_up", { method: "google" });
    tt("CompleteRegistration");
  }

  function registrarLogin(user) {
    if (!consentiu()) return;
    ga("login", { method: "google" });
    aplicarUserProps(user);
    registrarCadastro(user);
  }

  function fecharBanner() {
    var el = document.getElementById("consent-ads");
    if (el && el.parentNode) el.parentNode.removeChild(el);
    document.body.classList.remove("tem-consent-ads");
  }

  function aceitar() {
    grava("sim");
    fecharBanner();
    carregarMedicao();
  }

  function recusar() {
    grava("nao");
    fecharBanner();
  }

  function revogar() {
    try { localStorage.removeItem(LS); } catch (e) {}
    atualizarConsentimento("denied");
    if (window.ttq && window.ttq.revokeConsent) window.ttq.revokeConsent();
    carregado = false;
  }

  function mostrarBanner() {
    if (document.getElementById("consent-ads")) return;
    var caixa = document.createElement("div");
    caixa.id = "consent-ads";
    caixa.className = "consent-ads";
    caixa.setAttribute("role", "dialog");
    caixa.setAttribute("aria-live", "polite");
    caixa.setAttribute("aria-label", "Consentimento para medição de anúncios");

    var texto = document.createElement("p");
    texto.className = "consent-ads__texto";
    texto.textContent =
      "Podemos medir o uso com o TikTok e o Google Analytics? " +
      "Isso nos ajuda a saber quais anúncios trazem alunos até o sagax. " +
      "Nada carrega se você recusar.";

    var botoes = document.createElement("div");
    botoes.className = "consent-ads__botoes";

    var nao = document.createElement("button");
    nao.type = "button";
    nao.className = "consent-ads__btn consent-ads__btn--recusar";
    nao.textContent = "Não";
    nao.addEventListener("click", recusar);

    var sim = document.createElement("button");
    sim.type = "button";
    sim.className = "consent-ads__btn consent-ads__btn--aceitar";
    sim.textContent = "Pode medir";
    sim.addEventListener("click", aceitar);

    botoes.appendChild(nao);
    botoes.appendChild(sim);
    caixa.appendChild(texto);
    caixa.appendChild(botoes);
    document.body.appendChild(caixa);
    document.body.classList.add("tem-consent-ads");
  }

  function iniciar() {
    var decisao = lido();
    if (decisao === "sim") { carregarMedicao(); return; }
    if (decisao === "nao") return;
    mostrarBanner();
  }

  window.VD_MARKETING = {
    aceitar: aceitar,
    recusar: recusar,
    revogar: revogar,
    estado: lido,
    evento: evento,
    login: registrarLogin,
    userProps: aplicarUserProps,
    beginCheckout: function (plano, valor) {
      if (!consentiu()) return;
      ga("begin_checkout", {
        items: [{ item_id: plano }],
        value: valor,
        currency: "BRL",
      });
      tt("InitiateCheckout", {
        content_type: "product",
        content_id: plano || CONTENT_ID,
        value: valor,
        currency: "BRL",
      });
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", iniciar);
  } else {
    iniciar();
  }
})();
