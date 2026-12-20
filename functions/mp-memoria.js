// Firestore mínimo em memória para os testes do webhook e do checkout.
// Não substitui o emulador: só o bastante para transação, merge e leitura.

function criarDbMemoria() {
  const docs = {};

  function chave(col, id) {
    return col + "/" + id;
  }

  function docRef(col, id) {
    const k = chave(col, id);
    return {
      id: id,
      path: k,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(docs, k),
        data: () => (docs[k] ? Object.assign({}, docs[k]) : undefined),
      }),
    };
  }

  // Fila única: duas transações simultâneas no mesmo processo não podem
  // ler o mesmo saldo e as duas gravarem +1. O Firestore de verdade faz
  // isso com lock otimista; aqui a fila reproduz o efeito observável.
  let fila = Promise.resolve();

  return {
    _docs: docs,
    collection(col) {
      return {
        doc(id) {
          const ref = docRef(col, String(id));
          ref.set = async (data, opts) => {
            const k = chave(col, String(id));
            if (opts && opts.merge && docs[k]) {
              docs[k] = Object.assign({}, docs[k], data);
            } else {
              docs[k] = Object.assign({}, data);
            }
          };
          return ref;
        },
      };
    },
    runTransaction(fn) {
      const executar = fila.then(async () => {
        const escritas = [];
        const tx = {
          get: async (ref) => ref.get(),
          set: (ref, data, opts) => {
            escritas.push({ ref: ref, data: data, opts: opts });
          },
        };
        const resultado = await fn(tx);
        for (const e of escritas) {
          await e.ref.set(e.data, e.opts);
        }
        return resultado;
      });
      fila = executar.catch(() => {});
      return executar;
    },
  };
}

module.exports = { criarDbMemoria };
