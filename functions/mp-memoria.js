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
    async runTransaction(fn) {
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
    },
  };
}

module.exports = { criarDbMemoria };
