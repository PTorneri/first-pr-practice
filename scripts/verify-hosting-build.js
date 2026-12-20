// Confere o recorte público em hosting-site/. Roda depois de
// `node scripts/build-hosting.js`. Reprova se faltar rota do app ou se
// vazar arquivo interno.
//
// Uso:
//   node --test scripts/verify-hosting-build.js

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const RAIZ = path.join(__dirname, "..");
const SAIDA = path.join(RAIZ, "hosting-site");

const OBRIGATORIOS = [
  "index.html",
  "robots.txt",
  "sitemap.xml",
  "direito/index.html",
  "medicina/index.html",
  "economia/index.html",
  "engenharia/index.html",
  "vestibular-direito-v2/index.html",
  "vestibular-direito-v2/app.js",
  "vestibular-direito-v2/styles.css",
  "vestibular-direito-v2/tokens.css",
  "vestibular-direito-v2/trilhas.js",
  "vestibular-direito-v2/auth.js",
  "vestibular-direito-v2/firebase-init.js",
  "vestibular-direito-v2/ia.js",
  "vestibular-direito-v2/assinatura.js",
  "vestibular-direito-v2/sync.js",
  "vestibular-direito-v2/marketing.js",
  "vestibular-direito-v2/atribuicao.js",
  "vestibular-direito-v2/assets/og-sagax.png",
  "vestibular-direito-v2/schedule.js",
  "vestibular-direito-v2/assuntos.js",
  "vestibular-direito-v2/rubrica.js",
  "vestibular-direito-v2/admin.html",
  "vestibular-direito-v2/admin.js",
  "vestibular-direito-v2/termos.html",
  "vestibular-direito-v2/privacidade.html",
  "vestibular-direito-v2/assets/favicon.png",
  "vestibular-direito-v2/assets/logo.png",
  "vestibular-direito-v2/assets/fonts/manrope-var.woff2",
  "vestibular-direito-v2/assets/obras/PROCEDENCIA.json",
  "vestibular-economia/dissertativa-exatas.css",
  "vestibular-economia/dissertativa-exatas.js",
  "vestibular-direito/data/bundle.js",
  "vestibular-direito/data/subtopics.js",
  "vestibular-direito/data/banco-extra.js",
  "vestibular-direito/data/obras.js",
  "vestibular-medicina/data/bundle.js",
  "vestibular-medicina/data/subtopics.js",
  "vestibular-economia/data/bundle.js",
  "vestibular-economia/data/dissertativas-matematica.js",
  "vestibular-engenharia/data/bundle.js",
  "vestibular-direito/index.html",
  "vestibular-direito/app.js",
];

const PROIBIDOS = [
  "firebase.json",
  ".firebaserc",
  "firestore.rules",
  "CLAUDE.md",
  "README.md",
  "CNAME",
  "functions",
  ".github",
  ".git",
  "scripts",
  "banco-central",
  "node_modules",
  "public",
  "vestibular-direito-v2/firestore.rules",
  "vestibular-direito-v2/firestore.rules.local",
  "vestibular-direito-v2/template.html",
  "vestibular-direito-v2/build-paginas.js",
  "vestibular-direito/CONTEUDO_01_2027.pdf",
  "vestibular-direito/README.md",
];

function existe(rel) {
  return fs.existsSync(path.join(SAIDA, rel));
}

function listar(dir, acc) {
  acc = acc || [];
  if (!fs.existsSync(dir)) return acc;
  for (const entrada of fs.readdirSync(dir, { withFileTypes: true })) {
    const filho = path.join(dir, entrada.name);
    if (entrada.isDirectory()) listar(filho, acc);
    else acc.push(filho);
  }
  return acc;
}

function refsLocais(html) {
  const refs = [];
  const re = /\b(?:src|href)="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const alvo = m[1];
    if (/^(#|[a-z][a-z0-9+.-]*:|\/\/)/i.test(alvo)) continue;
    refs.push(alvo.split("?")[0].split("#")[0]);
  }
  return refs;
}

function resolver(paginaRel, ref) {
  if (!ref) return null;
  if (ref.startsWith("/")) return ref.slice(1);
  return path.posix.normalize(path.posix.join(path.posix.dirname(paginaRel), ref));
}

describe("hosting-site", () => {
  it("foi gerado por scripts/build-hosting.js", () => {
    assert.equal(fs.existsSync(SAIDA), true, "rode node scripts/build-hosting.js antes");
  });

  it("traz as rotas e os arquivos que o app pede", () => {
    const faltando = OBRIGATORIOS.filter((rel) => !existe(rel));
    assert.deepEqual(faltando, []);
  });

  it("não publica arquivos internos", () => {
    const vazados = PROIBIDOS.filter((rel) => existe(rel));
    assert.deepEqual(vazados, []);
  });

  it("não publica PDF em vestibular-direito/", () => {
    const pdfs = listar(path.join(SAIDA, "vestibular-direito")).filter((p) =>
      p.toLowerCase().endsWith(".pdf")
    );
    assert.deepEqual(pdfs, []);
  });

  it("não publica markdown, regras nem scripts de build", () => {
    const arquivos = listar(SAIDA).map((p) => path.relative(SAIDA, p).replace(/\\/g, "/"));
    const ruins = arquivos.filter((rel) => {
      const base = path.posix.basename(rel);
      if (rel.endsWith(".md")) return true;
      if (rel.endsWith(".rules") || rel.endsWith(".rules.local")) return true;
      if (base === "firebase.json" || base === ".firebaserc") return true;
      if (base.startsWith("build-") || base.startsWith("verify-")) return true;
      if (rel.includes("node_modules/")) return true;
      return false;
    });
    assert.deepEqual(ruins, []);
  });

  it("resolve os src/href relativos das páginas públicas", () => {
    const paginas = [
      "index.html",
      "direito/index.html",
      "medicina/index.html",
      "economia/index.html",
      "engenharia/index.html",
      "vestibular-direito-v2/index.html",
      "vestibular-direito-v2/admin.html",
      "vestibular-direito-v2/termos.html",
      "vestibular-direito-v2/privacidade.html",
      "vestibular-direito/index.html",
    ];
    const quebrados = [];
    paginas.forEach((pagina) => {
      const html = fs.readFileSync(path.join(SAIDA, pagina), "utf8");
      refsLocais(html).forEach((ref) => {
        const destino = resolver(pagina, ref);
        if (!destino || destino.endsWith("/")) return;
        if (!existe(destino)) quebrados.push(pagina + " → " + ref);
      });
    });
    assert.deepEqual(quebrados, []);
  });
});

describe("firebase.json multisite", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(RAIZ, "firebase.json"), "utf8"));
  const rc = JSON.parse(fs.readFileSync(path.join(RAIZ, ".firebaserc"), "utf8"));

  it("mantém o site conta em public/ com o redirect 302", () => {
    assert.equal(Array.isArray(cfg.hosting), true);
    const conta = cfg.hosting.find((h) => h.target === "conta");
    assert.ok(conta, "target conta ausente");
    assert.equal(conta.public, "public");
    assert.deepEqual(conta.redirects, [
      {
        source: "/",
        destination: "https://sagaxedu.com.br/",
        type: 302,
      },
    ]);
  });

  it("aponta o target site para hosting-site/", () => {
    const site = cfg.hosting.find((h) => h.target === "site");
    assert.ok(site, "target site ausente");
    assert.equal(site.public, "hosting-site");
    assert.equal(site.cleanUrls, false);
    assert.equal(site.trailingSlash, true);
  });

  it("mapeia os targets no .firebaserc", () => {
    const hosting = rc.targets["app-fgv-insper"].hosting;
    assert.deepEqual(hosting.conta, ["app-fgv-insper"]);
    assert.deepEqual(hosting.site, ["sagaxedu-site"]);
  });
});
