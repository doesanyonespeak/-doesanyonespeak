const languageCodes = `af am ar az ba be bg bn br bs ca cs cy da de el en es et fa fi fr gl gu ha he hi hr ht hu hy id is it ja jw ka kk km kn ko lb ln lo lt lv mg mk ml mn mr ms my ne nl no oc pa pl ps pt ro ru sd si sk sl so sq sr su sv sw ta th tl tr uk ur uz vi yi yo zh`.split(' ');

const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });
const bergamotWeights = 'https://huggingface.co/midudev/firefox-translations/resolve/6f6acd72c26975a06a8e61b72d1fbacbd184c23f/';
const translationCode = (code) => code === 'jw' ? 'jv' : code;

export const languages = Object.freeze(languageCodes.map((code) => Object.freeze({
  code,
  name: code === 'tl' ? 'Filipino (Tagalog)' : languageNames.of(code === 'jw' ? 'jv' : code),
})).sort((left, right) => left.name.localeCompare(right.name, 'en')));

export function createEngine({ onProgress = () => {} } = {}) {
  let worker;
  let nextId = 0;
  const pending = new Map();
  const browserTranslators = new Map();
  let translationSession = new AbortController();
  let bergamot;

  function close(error = new Error('The language engine was stopped.')) {
    worker?.terminate();
    worker = undefined;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
    translationSession.abort(error);
    translationSession = new AbortController();
    browserTranslators.clear();
    bergamot?.dispose();
    bergamot = undefined;
  }

  function send(operation, payload) {
    if (!worker) {
      const currentWorker = new Worker(new URL('./engine-worker.js', import.meta.url), { type: 'module' });
      worker = currentWorker;
      currentWorker.addEventListener('message', ({ data }) => {
        if (worker !== currentWorker) return;
        if (data.type === 'progress') {
          onProgress(data.progress);
          return;
        }

        const request = pending.get(data.id);
        if (!request) return;
        pending.delete(data.id);
        if (data.error) request.reject(new Error(data.error));
        else request.resolve(data.result);
      });
      currentWorker.addEventListener('error', () => {
        if (worker === currentWorker) close(new Error('The language engine could not start. Try again in an up-to-date browser.'));
      });
    }

    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, operation, payload });
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }

  async function browserTranslator(source, target) {
    const api = globalThis.Translator;
    if (!source || !target || source === target || !api?.create || !api?.availability) return null;

    const pair = `${source}:${target}`;
    if (browserTranslators.has(pair)) return browserTranslators.get(pair);

    const { signal } = translationSession;
    const options = {
      sourceLanguage: translationCode(source),
      targetLanguage: translationCode(target),
    };
    const request = (async () => {
      // Chrome consumes a click when it needs to install a language pack.
      if (!globalThis.navigator?.userActivation?.isActive
        && await api.availability(options) !== 'available') return null;
      if (signal.aborted) return null;
      return api.create({ ...options, signal });
    })().catch(() => null);
    browserTranslators.set(pair, request);
    const translator = await request;
    if (!translator && browserTranslators.get(pair) === request) browserTranslators.delete(pair);
    return translator;
  }

  async function smallTranslator(source, target, signal) {
    const { BergamotEngine, hasPair } = await import('./bergamot.js');
    signal.throwIfAborted();
    if (!hasPair(source, target)) return null;
    bergamot ??= new BergamotEngine({ modelPath: bergamotWeights });
    return bergamot;
  }

  async function warmTranslation(source, target) {
    if (!source || !target || source === target) return;
    const { signal } = translationSession;
    try {
      if (await browserTranslator(source, target)) return;
      const from = translationCode(source);
      const to = translationCode(target);
      const translator = await smallTranslator(from, to, signal);
      await translator?.load(from, to);
    } catch {
      // Preparing a pair is optional. A request can still use the full model.
    }
  }

  async function translate(text, { source, target } = {}) {
    const input = text.trim();
    if (!input || source === target) return input;
    if (!source || !target) throw new Error('Select the guest’s language to translate.');

    const { signal } = translationSession;
    const translator = await browserTranslator(source, target);
    if (translator) {
      try {
        const translated = (await translator.translate(input, { signal })).trim();
        if (translated) return translated;
      } catch {
        // Continue with the app's local model when the browser model fails.
      }
    }

    const from = translationCode(source);
    const to = translationCode(target);
    let local;
    try {
      local = await smallTranslator(from, to, signal);
      if (local) {
        onProgress({ phase: 'translation', status: 'loading', progress: null });
        const [translated] = await local.translate(from, to, [input]);
        signal.throwIfAborted();
        if (translated?.trim()) return translated.trim();
      }
    } catch {
      // Keep the multilingual worker available for unsupported pairs and runtime failures.
    } finally {
      if (local && !signal.aborted) onProgress({ phase: 'translation', status: 'ready', progress: 1 });
    }
    signal.throwIfAborted();
    return send('translate', { text: input, source, target });
  }

  return {
    prepare: (phase) => send('prepare', { phase }),
    transcribe: (audio, { language, languages } = {}) => send('transcribe', { audio, language, languages }),
    warmTranslation,
    translate,
    close,
  };
}
