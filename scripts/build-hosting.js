// Monta hosting-site/ — o diretório público do Firebase Hosting de
// sagaxedu.com.br. A pasta é gitignorada: o artefato sai daqui, ninguém o
// edita à mão.
//
// Por que não publicar a raiz do repositório, como o GitHub Pages faz hoje:
// o Pages empacota "." e, com isso, functions/, firebase.json, firestore.rules,
// CLAUDE.md, os PDFs de vestibular-direito/ e o restante do material interno
// ficam no mesmo sítio que o aluno abre. No Hosting o public precisa ser um
// recorte — só o que o navegador pede.
//
// A lista abaixo saiu de inspecionar fetch(), <script>, <link> e href no app
// v2, no v1 de referência e nas páginas geradas. banco-central/ NÃO entra:
// o app lê os bundles em vestibular-*/data/, não a fonte.
//
// Uso:
//   node scripts/build-hosting.js

const fs = require("fs");
const path = require("path");

const RAIZ = path.join(__dirname, "..");
const SAIDA = path.join(RAIZ, "hosting-site");

// Arquivos soltos na raiz e nas portas de cada trilha.
const ARQUIVOS = [
  "index.html",
  "robots.txt",
  "sitemap.xml",
  "direito/index.html",
  "medicina/index.html",
  "economia/index.html",
  "engenharia/index.html",
  // CSS/JS da dissertativa de exatas: o template aponta para a pasta vizinha.
  "vestibular-economia/dissertativa-exatas.css",
  "vestibular-economia/dissertativa-exatas.js",
  // v1, mantido no ar de propósito como versão de referência.
  "vestibular-direito/index.html",
  "vestibular-direito/app.js",
  "vestibular-direito/schedule.js",
  "vestibular-direito/styles.css",
];

// Runtime do v2. Fora daqui: template.html, build-paginas.js, firestore.rules,
// scripts de auditoria, fixtures e skills-lock.json.
const V2_ARQUIVOS = [
  "index.html",
  "admin.html",
  "admin.css",
  "admin.js",
  "app.js",
  "assinatura.js",
  "atribuicao.js",
  "assuntos.js",
  "auth.js",
  "feedback.js",
  "firebase-init.js",
  "ia.js",
  "marketing.js",
  "privacidade.html",
  "rubrica.js",
  "schedule.js",
  "styles.css",
  "sync.js",
  "termos.html",
  "tokens.css",
  "trilhas.js",
];

const PASTAS = [
  "vestibular-direito-v2/assets",
  "vestibular-direito/assets",
];

// Só os .js que trilhas.js, o admin e o v1 realmente carregam. questions/,
// reescritas/ e os STAGING.md são fonte e rascunho, não o que o navegador pede.
const DADOS_JS = [
  "vestibular-direito/data",
  "vestibular-medicina/data",
  "vestibular-economia/data",
  "vestibular-engenharia/data",
];

function copiarArquivo(rel) {
  const origem = path.join(RAIZ, rel);
  if (!fs.existsSync(origem) || !fs.statSync(origem).isFile()) {
    throw new Error("arquivo público ausente na fonte: " + rel);
  }
  const destino = path.join(SAIDA, rel);
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  fs.copyFileSync(origem, destino);
}

function copiarPasta(rel) {
  const origem = path.join(RAIZ, rel);
  if (!fs.existsSync(origem) || !fs.statSync(origem).isDirectory()) {
    throw new Error("pasta pública ausente na fonte: " + rel);
  }
  const destino = path.join(SAIDA, rel);
  fs.mkdirSync(destino, { recursive: true });
  for (const entrada of fs.readdirSync(origem, { withFileTypes: true })) {
    const filho = path.join(rel, entrada.name);
    if (entrada.isDirectory()) copiarPasta(filho);
    else if (entrada.isFile()) copiarArquivo(filho);
  }
}

function copiarJsDaPasta(rel) {
  const origem = path.join(RAIZ, rel);
  if (!fs.existsSync(origem) || !fs.statSync(origem).isDirectory()) {
    throw new Error("pasta de dados ausente na fonte: " + rel);
  }
  const nomes = fs.readdirSync(origem).filter((n) => n.endsWith(".js"));
  if (!nomes.length) {
    throw new Error("nenhum .js em " + rel);
  }
  nomes.forEach((n) => copiarArquivo(path.join(rel, n)));
}

function limparSaida() {
  fs.rmSync(SAIDA, { recursive: true, force: true });
  fs.mkdirSync(SAIDA, { recursive: true });
}

function main() {
  limparSaida();

  ARQUIVOS.forEach(copiarArquivo);
  V2_ARQUIVOS.forEach((nome) => copiarArquivo(path.join("vestibular-direito-v2", nome)));
  PASTAS.forEach(copiarPasta);
  DADOS_JS.forEach(copiarJsDaPasta);

  const conta = contarArquivos(SAIDA);
  console.log("hosting-site/ pronto: " + conta + " arquivos.");
}

function contarArquivos(dir) {
  let n = 0;
  for (const entrada of fs.readdirSync(dir, { withFileTypes: true })) {
    const filho = path.join(dir, entrada.name);
    if (entrada.isDirectory()) n += contarArquivos(filho);
    else n += 1;
  }
  return n;
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(err.message || err);
    process.exit(1);
  }
}

module.exports = { SAIDA, ARQUIVOS, V2_ARQUIVOS, PASTAS, DADOS_JS };
