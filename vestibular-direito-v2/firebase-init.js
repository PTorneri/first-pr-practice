// Inicialização do Firebase, num lugar só.
//
// auth.js (login) e sync.js (progresso na nuvem) precisam do MESMO app
// Firebase — inicializar duas vezes daria erro. Os dois importam daqui.
//
// Estas chaves são públicas por design do Firebase: elas apenas identificam
// o projeto. Quem protege os dados são as regras do Firestore (cada usuário
// só enxerga o próprio documento) e o Auth — não o segredo da chave.

import { initializeApp } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js";
import {
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
  getToken,
} from "https://www.gstatic.com/firebasejs/12.17.1/firebase-app-check.js";

export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyDR63dF7wg4GuLzdy8CGSrsQ4iqP746sWU",

  // Domínio próprio, e NÃO o app-fgv-insper.firebaseapp.com que o console
  // entrega. É este valor que o popup do Google mostra para quem entra ("para
  // continuar em ..."), e ele era o último lugar onde as bancas apareciam com
  // nome, depois de a marca virar sagax.
  //
  // O ID de projeto do Firebase é imutável, então renomear o projeto não era
  // opção; um projeto novo exigiria exportar e importar os usuários para
  // preservar UID (UID é por projeto) e deixaria todo users/{uid} órfão se
  // falhasse. Trocar o authDomain não migra dado nenhum.
  //
  // conta.sagaxedu.com.br é um site do Firebase Hosting que existe só para
  // servir /__/auth/handler — o app mora no GitHub Pages, em sagaxedu.com.br
  // (ver o firebase.json na raiz do repo).
  //
  // Efeito colateral bom: navegador particiona armazenamento de terceiros por
  // SITE (eTLD+1), não por origem. Como o app e o handler são subdomínios do
  // mesmo sagaxedu.com.br, o signInWithRedirect — o fallback de auth.js para
  // popup bloqueado, comum no celular — deixa de ser caso de terceiros.
  //
  // Ao mexer aqui: o subdomínio precisa estar nos Authorized domains do Auth e
  // o /__/auth/handler dele precisa estar nos redirect URIs do cliente OAuth,
  // no Google Cloud. Sem o segundo, o Google recusa com redirect_uri_mismatch.
  authDomain: "conta.sagaxedu.com.br",

  projectId: "app-fgv-insper",
  storageBucket: "app-fgv-insper.firebasestorage.app",
  messagingSenderId: "839136778312",
  appId: "1:839136778312:web:51410c2af78abefa7de07d",
  measurementId: "G-TND3FJDK2F",
};

export const app = initializeApp(FIREBASE_CONFIG);
export const auth = getAuth(app);
export const db = getFirestore(app);

// ---------- App Check ----------
//
// O App Check prova que quem está chamando é o NOSSO app, e não um script
// qualquer com a config copiada da página. Isso não importava enquanto o
// Firebase só guardava progresso (as regras do Firestore já barram quem tenta
// ler o documento alheio), mas a correção por IA é diferente: ela gasta cota
// de um recurso pago-por-uso, e cota é do projeto inteiro — quem abusar tira
// de todo mundo ao mesmo tempo. Por isso o Google torna o App Check
// OBRIGATÓRIO para o AI Logic a partir de 02/11/2026.
//
// A chave abaixo é do reCAPTCHA ENTERPRISE, e o provedor tem que combinar com
// ela. Isto já custou um 403 em produção: o código pedia ReCaptchaV3Provider
// (o clássico) e a chave era Enterprise, o que dá "Invalid site key or not
// loaded in api.js" — as duas famílias carregam scripts diferentes,
// api.js e enterprise.js, e uma não valida chave da outra.
//
// Sobre faturamento: este comentário dizia que o Enterprise não exigia conta
// de cobrança, e que sem ela o projeto ficava com 4 níveis de limiar de risco
// em vez de 11. As duas coisas continuam verdadeiras, mas a conclusão que
// vinha depois — "continua valendo a decisão de não depender do Blaze" — não:
// desde 09/08/2026 o projeto ESTÁ no Blaze, por causa da correção por IA (ver
// o cabeçalho do ia.js). Então os 11 níveis estão disponíveis.
//
// Efeito colateral a não esquecer: o Blaze mede TODOS os serviços do projeto,
// e o reCAPTCHA Enterprise é um deles — passa a ser tarifado depois da
// franquia mensal. No volume atual isso é ruído, mas é a razão de existir um
// alerta de orçamento configurado no Cloud Billing.
//
// Chave Enterprise NÃO tem segredo — só a site key, que é pública por design,
// como a apiKey acima. É ela também que se cola no registro do App Check; se o
// console estiver pedindo uma "chave secreta", o provedor selecionado ali é o
// v3 clássico e não este.
//
// COMO TROCAR:
//   1. Google Cloud Console > Segurança > reCAPTCHA: chave do tipo Website,
//      sem o desafio de caixa de seleção, com os domínios sagaxedu.com.br,
//      www.sagaxedu.com.br, ptorneri.github.io e localhost.
//   2. Firebase Console > App Check > registrar o app web escolhendo o provedor
//      reCAPTCHA ENTERPRISE, colando a mesma site key.
//   3. Colar a site key aqui embaixo.
//
// IMPOSIÇÃO: ligue apenas no AI Logic. Impor no Firestore derrubaria o sync de
// quem ainda estiver com a versão antiga do app em cache — o navegador guarda
// os arquivos por até 10 minutos, e nesse intervalo as duas versões convivem.
const RECAPTCHA_SITE_KEY = "6Lcws30tAAAAAGuZtuBYNT4NCuhNEVQeYqcJ5muM";

// Enquanto a chave não existe, o app inteiro continua funcionando: login, sync
// e relato de questão nunca dependeram do App Check. Só a correção por IA fica
// de fora, e ia.js sabe dizer isso em português em vez de deixar o Google
// responder com um 403 cru.
export const appCheckPronto = Boolean(RECAPTCHA_SITE_KEY);

let appCheckInstancia = null;

if (appCheckPronto) {
  // Em localhost não há como o reCAPTCHA atestar nada, então o SDK imprime um
  // token de depuração no console; registre-o em App Check > Gerenciar tokens
  // de depuração e a máquina passa a ser aceita. O token vale só para este
  // navegador — não é segredo compartilhado, e não vai para produção porque
  // esta linha só roda em localhost.
  if (location.hostname === "localhost" || location.hostname === "127.0.0.1") {
    self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
  }
  appCheckInstancia = initializeAppCheck(app, {
    provider: new ReCaptchaEnterpriseProvider(RECAPTCHA_SITE_KEY),
    isTokenAutoRefreshEnabled: true,
  });
}

// Token para a Cloud Function corrigirIA. Sem App Check o login e o sync
// seguem; a correção é que gasta dinheiro, e é ela que manda o cabeçalho.
export async function tokenAppCheck() {
  if (!appCheckInstancia) return "";
  try {
    const r = await getToken(appCheckInstancia, false);
    return (r && r.token) || "";
  } catch (e) {
    console.warn("[app-check] não consegui emitir o token:", e);
    return "";
  }
}
