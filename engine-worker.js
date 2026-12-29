const runtimeUrl = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js';
const speechModel = 'onnx-community/whisper-base';
const speechRevision = '27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c';
const translationModel = 'Xenova/m2m100_418M';
const translationRevision = '9c374f0b7aca709787cea97b047bfbbd1559d177';
const modelSizes = { speech: 76_894_629, translation: 631_984_548 };
const sampleRate = 16_000;
const maximumClipSamples = 30 * sampleRate;
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });
let runtime;
const models = {};

function report(phase, status, progress) {
  self.postMessage({ type: 'progress', progress: { phase, status, progress } });
}

async function loadModel(phase) {
  if (models[phase]) return models[phase];

  report(phase, 'loading', null);
  const received = new Map();
  function progress(event) {
    if (!event.file?.endsWith('.onnx') || !Number.isFinite(event.loaded)) return;
    received.set(event.file, event.loaded);
    const bytes = [...received.values()].reduce((sum, loaded) => sum + loaded, 0);
    report(phase, 'loading', Math.min(0.99, bytes / modelSizes[phase]));
  }

  const speech = phase === 'speech';
  const task = speech ? 'automatic-speech-recognition' : 'translation';
  try {
    runtime ??= await import(runtimeUrl);
    const { env, pipeline } = runtime;
    env.allowLocalModels = false;
    env.useBrowserCache = typeof caches !== 'undefined';
    env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, self.navigator.hardwareConcurrency || 1) : 1;
    models[phase] = await pipeline(task, speech ? speechModel : translationModel, {
      revision: speech ? speechRevision : translationRevision,
      device: 'wasm',
      dtype: 'q8',
      progress_callback: progress,
    });
  } catch (error) {
    console.error(`Failed to load the ${phase} model`, error);
    report(phase, 'failed', null);
    throw new Error(`The ${phase} model could not load. Check your internet connection and try again.`);
  }
  report(phase, 'ready', 1);
  return models[phase];
}

async function prepare({ phase }) {
  if (!phase || phase === 'speech') await loadModel('speech');
  if (!phase || phase === 'translation') await loadModel('translation');
}

async function readSamples(audio) {
  if (audio instanceof Float32Array) return audio;
  if (!(audio instanceof Blob)) throw new Error('No microphone audio was received.');

  const wav = new DataView(await audio.arrayBuffer());
  const pcm = 1;
  if (wav.byteLength < 44 || wav.getUint32(0) !== 0x52494646 || wav.getUint32(8) !== 0x57415645) {
    throw new Error('The microphone recording could not be opened.');
  }

  let formatOK = false;
  for (let offset = 12; offset + 8 <= wav.byteLength;) {
    const tag = wav.getUint32(offset);
    const byteLength = wav.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + byteLength > wav.byteLength) break;
    if (tag === 0x666d7420 && byteLength >= 16) {
      formatOK = wav.getUint16(start, true) === pcm
        && wav.getUint16(start + 2, true) === 1
        && wav.getUint32(start + 4, true) === sampleRate
        && wav.getUint16(start + 14, true) === 16;
    }
    if (tag === 0x64617461 && formatOK) {
      const samples = new Float32Array(Math.floor(byteLength / 2));
      for (let i = 0; i < samples.length; i++) samples[i] = wav.getInt16(start + 2 * i, true) / 32_768;
      return samples;
    }
    offset = start + byteLength + byteLength % 2;
  }
  throw new Error('The microphone recording must be 16 kHz mono audio.');
}

function identifyLanguage(scores, languageTokens, pair) {
  let best = null;
  for (const candidate of languageTokens.values()) {
    if (Number.isFinite(scores[candidate.id]) && (!best || scores[candidate.id] > scores[best.id])) best = candidate;
  }
  if (!best) return { selected: null, status: 'uncertain', confidence: 0, evidence: null };

  let total = 0;
  for (const { id } of languageTokens.values()) total += Math.exp(scores[id] - scores[best.id]);
  const globalConfidence = 1 / total;
  if (!pair) return { selected: best, status: 'detected', confidence: globalConfidence, evidence: best };

  const [first, second] = pair.map((code) => languageTokens.get(code));
  const [winner, alternate] = scores[first.id] >= scores[second.id] ? [first, second] : [second, first];
  const confidence = Math.exp(scores[winner.id] - scores[best.id]) / total;
  const pairConfidence = 1 / (1 + Math.exp(scores[alternate.id] - scores[winner.id]));
  const outsidePair = !pair.includes(best.code);
  // A pair can resolve weak competition from other languages. A clear outside
  // prediction should prompt a retry instead of yielding a forced transcript.
  if (outsidePair && (globalConfidence >= 0.65 || (globalConfidence >= 0.40 && globalConfidence >= 4 * confidence))) {
    return { selected: null, status: 'mismatch', confidence: globalConfidence, evidence: best, pairConfidence };
  }
  if (!Number.isFinite(pairConfidence) || confidence < 0.13 || pairConfidence < 0.64) {
    return { selected: null, status: 'uncertain', confidence, evidence: winner, pairConfidence };
  }
  return { selected: winner, status: 'detected', confidence, evidence: winner, pairConfidence };
}

function displayLanguage(candidate) {
  if (!candidate) return null;
  return languageNames.of(candidate.code === 'jw' ? 'jv' : candidate.code);
}

async function transcribe({ audio, language, languages: pair }) {
  const samples = await readSamples(audio);
  if (!samples.length || (pair && !samples.some((sample) => Math.abs(sample) >= 1 / 32_768))) {
    return { text: '', language: language || null, languageStatus: language ? 'detected' : 'uncertain' };
  }
  if (samples.length > maximumClipSamples) throw new Error('The recording exceeded 30 seconds. Try a shorter turn.');

  const speech = await loadModel('speech');
  if (language) {
    const result = await speech(samples, { language, task: 'transcribe', max_new_tokens: 224 });
    return { text: result.text.trim(), language };
  }

  // Whisper v3.8.1 requires a language by default. Start with only its start token
  // and choose a language from the first decoder prediction.
  // Force the next two prompt tokens so the same generation transcribes the audio.
  const config = speech.model.generation_config;
  const languageTokens = new Map(Object.entries(config.lang_to_id).map(([token, id]) => {
    const code = token.slice(2, -2);
    return [code, { code, id }];
  }));
  if (pair !== undefined && (!Array.isArray(pair) || pair.length !== 2 || pair[0] === pair[1]
    || !languageTokens.has(pair[0]) || !languageTokens.has(pair[1]))) {
    throw new Error('Choose two different languages to listen for.');
  }
  const { input_features } = await speech.processor(samples);
  let detection;
  function completePrompt([tokens], logits) {
    const scores = logits.data;
    let forcedToken;
    if (tokens.length === 1) {
      detection = identifyLanguage(scores, languageTokens, pair);
      forcedToken = detection.selected?.id ?? config.eos_token_id;
    } else if (tokens.length === 2) {
      forcedToken = config.task_to_id.transcribe;
    } else if (tokens.length === 3) {
      forcedToken = config.no_timestamps_token_id;
    }

    if (forcedToken !== undefined) {
      scores.fill(-Infinity);
      scores[forcedToken] = 0;
    }
    return logits;
  }

  const [sequence] = (await speech.model.generate({
    inputs: input_features,
    decoder_input_ids: [config.decoder_start_token_id],
    logits_processor: [completePrompt],
    // The first token is chosen above. Allow it to end a rejected recording.
    begin_suppress_tokens: null,
    max_new_tokens: 227,
  })).tolist();

  const { selected, status, confidence, evidence, pairConfidence } = detection;
  return {
    text: selected ? speech.tokenizer.decode(sequence, { skip_special_tokens: true }).trim() : '',
    language: selected?.code ?? null,
    languageName: displayLanguage(selected),
    languageStatus: status,
    languageConfidence: confidence,
    ...(pair && { detectedLanguage: evidence?.code ?? null, detectedLanguageName: displayLanguage(evidence), pairConfidence }),
  };
}

async function translate({ text, source, target }) {
  const input = text.trim();
  if (!input || source === target) return input;
  if (!source || !target) throw new Error('Select the guest’s language to translate.');

  const translator = await loadModel('translation');
  const translationCode = (language) => language === 'jw' ? 'jv' : language;
  const sourceCode = translationCode(source);
  const targetCode = translationCode(target);
  if (!translator.tokenizer.language_codes.includes(sourceCode)
    || !translator.tokenizer.language_codes.includes(targetCode)) {
    throw new Error('Translation is unavailable for the detected language.');
  }

  const [output] = await translator(input, {
    src_lang: sourceCode,
    tgt_lang: targetCode,
    max_new_tokens: 256,
    num_beams: 1,
  });
  const translated = output.translation_text.trim();
  if (!translated) throw new Error('No translation was returned. Try rephrasing the message.');
  return translated;
}

const operations = { prepare, transcribe, translate };
let queue = Promise.resolve();
self.addEventListener('message', ({ data: { id, operation, payload } }) => {
  queue = queue.then(async () => {
    try {
      const result = await operations[operation](payload);
      self.postMessage({ id, result });
    } catch (error) {
      self.postMessage({ id, error: error.message || 'The language engine could not process this turn.' });
    }
  });
});
