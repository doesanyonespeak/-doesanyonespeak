import { createCapture } from './audio.js';
import { createEngine, languages } from './engine.js';
import { createVoice } from './voice.js';

const $ = (id) => document.getElementById(id);
const view = {
  source: $('source'), target: $('target'), swap: $('swap'),
  speak: $('speak'), speakLabel: $('speak-label'), status: $('status'),
  captureTitle: $('capture-title'), captureHint: $('capture-hint'),
  download: $('download'), downloadLabel: $('download-label'), progress: $('progress'), notice: $('notice'),
  speechOriginalLabel: $('speech-original-label'), speechOriginal: $('speech-original'),
  speechTranslationLabel: $('speech-translation-label'), speechTranslation: $('speech-translation'),
  speechAloud: $('speak-aloud'), speechAloudLabel: $('speech-aloud-label'),
  composer: $('composer'), typeLabel: $('type-label'), typedText: $('typed-text'), translate: $('translate'),
  typedTranslationLabel: $('typed-translation-label'), typedTranslation: $('typed-translation'),
  typedAloud: $('typed-aloud'), typedAloudLabel: $('typed-aloud-label'),
  typedStatus: $('typed-status'), typedNotice: $('typed-notice'),
};

const voiceLabels = {
  idle: ['Speak', 'Auto-detect on', 'Tap Speak, then pause when you’re done.'],
  opening: ['Cancel', 'Opening microphone', 'Allow microphone access if prompted.'],
  listening: ['Cancel', 'Listening', 'Speak in either selected language.'],
  recording: ['Finish', 'Listening', 'Pause or tap Finish to translate.'],
  transcribing: ['Speak', 'Transcribing…', 'Microphone off.'],
  translating: ['Speak', 'Translating…', 'Microphone off.'],
  playing: ['Speak', 'Reading aloud…', 'Microphone off.'],
};

const languageNames = new Map(languages.map(({ code, name }) => [code, name]));
const modelProgress = new Map();
let pair = { source: 'es', target: 'en' };
let mode = 'idle';
let operation = 0;
let listenTimer;
let speechResult;
let typedResult;
let playback;

const voice = createVoice();
const engine = createEngine({ onProgress: reportProgress });
const capture = createCapture({
  onClip: (wav, samples) => void transcribe(samples ?? wav),
  onError: (error) => endCapture(error),
  onSpeech: () => {
    if (mode !== 'listening') return;
    clearTimeout(listenTimer);
    setMode('recording');
  },
});

for (const selector of [view.source, view.target]) {
  const options = languages.map(({ code, name }) => new Option(code === 'ko' ? 'Korean · 한국어' : name, code));
  selector.replaceChildren(...options);
}

function nameOf(language) {
  return languageNames.get(language) ?? language;
}

function setMode(next) {
  mode = next;
  render();
}

function render() {
  const busy = mode !== 'idle';
  const listening = mode === 'listening' || mode === 'recording';
  const voiceMode = mode === 'typing' || (mode === 'playing' && playback === 'typed') ? 'idle' : mode;
  const [button, title, hint] = voiceLabels[voiceMode];

  view.speakLabel.textContent = button;
  view.speak.dataset.active = String(listening);
  view.speak.disabled = busy && !listening && mode !== 'opening';
  view.status.dataset.state = voiceMode;
  if (view.captureTitle.textContent !== title) view.captureTitle.textContent = title;
  if (view.captureHint.textContent !== hint) view.captureHint.textContent = hint;

  view.source.value = pair.source;
  view.target.value = pair.target;
  view.source.disabled = busy;
  view.target.disabled = busy;
  view.swap.disabled = busy;
  view.typedText.readOnly = busy;
  view.translate.disabled = busy || !view.typedText.value.trim();

  view.speechOriginalLabel.textContent = `Original · ${nameOf(speechResult?.source || pair.source)}`;
  view.speechOriginal.textContent = speechResult?.original ?? '';
  view.speechOriginal.lang = speechResult?.source || pair.source;
  view.speechTranslationLabel.textContent = `Translation · ${nameOf(speechResult?.target || pair.target)}`;
  view.speechTranslation.textContent = speechResult?.translated ?? '';
  view.speechTranslation.lang = speechResult?.target || pair.target;

  view.typeLabel.textContent = `Type in ${nameOf(pair.source)}`;
  view.typedText.lang = pair.source;
  view.typedTranslationLabel.textContent = `Translation · ${nameOf(pair.target)}`;
  view.typedTranslation.textContent = typedResult?.translated ?? '';
  view.typedTranslation.lang = pair.target;

  for (const result of [
    { kind: 'spoken', button: view.speechAloud, label: view.speechAloudLabel, text: speechResult?.translated },
    { kind: 'typed', button: view.typedAloud, label: view.typedAloudLabel, text: typedResult?.translated },
  ]) {
    const playing = mode === 'playing' && playback === result.kind;
    result.button.disabled = !playing && (busy || !result.text);
    result.label.textContent = playing ? 'Stop audio' : 'Read aloud';
    result.button.setAttribute('aria-label', playing ? 'Stop audio' : `Read aloud (${result.kind} translation)`);
  }
  renderProgress();
}

function reportProgress({ phase, status, progress }) {
  if (status === 'loading') modelProgress.set(phase, progress);
  else modelProgress.delete(phase);
  renderProgress();
}

function progressLabel(phase) {
  const progress = modelProgress.get(phase);
  const model = phase === 'speech' ? 'speech model' : 'translation model';
  if (!Number.isFinite(progress)) return `Preparing ${model}…`;
  return `Downloading ${model} · ${Math.round(progress * 100)}%`;
}

function renderProgress() {
  const phase = mode === 'translating' ? 'translation' : 'speech';
  const activeVoice = ['opening', 'listening', 'recording', 'transcribing', 'translating'].includes(mode);
  const visible = activeVoice && modelProgress.has(phase);
  view.download.hidden = !visible;
  if (visible) {
    const progress = modelProgress.get(phase);
    view.downloadLabel.textContent = progressLabel(phase);
    if (Number.isFinite(progress)) view.progress.value = progress * 100;
    else view.progress.removeAttribute('value');
  }

  let typedStatus = '';
  if (mode === 'typing') {
    typedStatus = modelProgress.has('translation') ? progressLabel('translation') : 'Translating…';
  } else if (mode === 'playing' && playback === 'typed') {
    typedStatus = 'Reading aloud…';
  }
  if (view.typedStatus.textContent !== typedStatus) view.typedStatus.textContent = typedStatus;
  view.typedStatus.hidden = !typedStatus;
}

function notice(element, message) {
  element.textContent = message instanceof Error ? message.message : message;
  element.hidden = !message;
}

function closeMicrophone() {
  clearTimeout(listenTimer);
  capture.close();
}

function endCapture(message = '') {
  ++operation;
  closeMicrophone();
  setMode('idle');
  notice(view.notice, message);
}

async function startSpeech() {
  const current = ++operation;
  speechResult = undefined;
  notice(view.notice, '');
  setMode('opening');
  try {
    const microphone = capture.start();
    void engine.warmTranslation(pair.source, pair.target);
    void engine.prepare('speech').catch(() => {
      reportProgress({ phase: 'speech', status: 'failed' });
    });
    const started = await microphone;
    if (current !== operation) return;
    if (!started) {
      endCapture('The microphone couldn’t start. Try Speak again.');
      return;
    }
    setMode('listening');
    listenTimer = setTimeout(() => {
      if (current === operation && mode === 'listening') {
        endCapture('No speech heard. Tap Speak to try again.');
      }
    }, 30_000);
  } catch (error) {
    if (current === operation) endCapture(error);
  }
}

async function transcribe(audio) {
  if (mode !== 'listening' && mode !== 'recording') return;
  const current = operation;
  const { source, target } = pair;
  closeMicrophone();
  setMode('transcribing');

  try {
    const result = await engine.transcribe(audio, { languages: [source, target] });
    if (current !== operation) return;

    if (result.languageStatus === 'mismatch') {
      const detected = result.detectedLanguageName;
      notice(view.notice, detected
        ? `Heard ${detected}. Choose that language or speak ${nameOf(source)} or ${nameOf(target)}.`
        : 'The speaker may be using a different language. Check the selected languages.');
      return;
    }
    if (result.languageStatus === 'uncertain' || ![source, target].includes(result.language)) {
      notice(view.notice, `Couldn’t identify the language. Try a full sentence in ${nameOf(source)} or ${nameOf(target)}.`);
      return;
    }
    const original = result.text.trim();
    if (!original) {
      notice(view.notice, 'No clear speech heard. Tap Speak and try again.');
      return;
    }

    const output = result.language === source ? target : source;
    speechResult = { source: result.language, target: output, original, translated: '' };
    setMode('translating');
    void voice.prepare(output).catch(() => {});
    const translated = await engine.translate(original, { source: result.language, target: output });
    if (current !== operation) return;
    if (!translated) throw new Error('No translation came back. Try a shorter sentence.');
    speechResult.translated = translated;
  } catch (error) {
    if (current === operation) notice(view.notice, error);
  } finally {
    if (current === operation) setMode('idle');
  }
}

function selectPair(source, target) {
  if (mode !== 'idle' || source === target || !languageNames.has(source) || !languageNames.has(target)) return;
  if (source === pair.source && target === pair.target) return;
  pair = { source, target };
  speechResult = undefined;
  typedResult = undefined;
  notice(view.notice, '');
  notice(view.typedNotice, '');
  render();
}

async function translateTyped(event) {
  event.preventDefault();
  const text = view.typedText.value.trim();
  if (!text || mode !== 'idle') return;

  const current = ++operation;
  const { source, target } = pair;
  typedResult = undefined;
  notice(view.typedNotice, '');
  setMode('typing');
  void engine.warmTranslation(source, target);
  void voice.prepare(target).catch(() => {});

  try {
    const translated = await engine.translate(text, { source, target });
    if (current !== operation) return;
    if (!translated) throw new Error('No translation came back. Try a shorter sentence.');
    typedResult = { translated, target };
  } catch (error) {
    if (current === operation) notice(view.typedNotice, error);
  } finally {
    if (current === operation) setMode('idle');
  }
}

async function readAloud(kind) {
  if (mode === 'playing' && playback === kind) {
    ++operation;
    playback = undefined;
    voice.stop();
    setMode('idle');
    return;
  }

  const result = kind === 'typed' ? typedResult : speechResult;
  if (mode !== 'idle' || !result?.translated) return;
  const message = kind === 'typed' ? view.typedNotice : view.notice;
  const current = ++operation;
  notice(message, '');
  voice.unlock();
  playback = kind;
  setMode('playing');
  try {
    await voice.speak(result.translated, result.target);
  } catch (error) {
    if (current === operation) notice(message, error);
  } finally {
    if (current === operation) {
      playback = undefined;
      setMode('idle');
    }
  }
}

view.source.addEventListener('change', () => {
  const source = view.source.value;
  selectPair(source, source === pair.target ? pair.source : pair.target);
});
view.target.addEventListener('change', () => {
  const target = view.target.value;
  selectPair(target === pair.source ? pair.target : pair.source, target);
});
view.swap.addEventListener('click', () => selectPair(pair.target, pair.source));
view.speak.addEventListener('click', () => {
  if (mode === 'idle') void startSpeech();
  else if (mode === 'opening' || mode === 'listening') endCapture();
  else if (mode === 'recording' && !capture.finish()) endCapture();
});
view.composer.addEventListener('submit', (event) => void translateTyped(event));
view.typedText.addEventListener('input', () => {
  typedResult = undefined;
  notice(view.typedNotice, '');
  render();
});
view.speechAloud.addEventListener('click', () => void readAloud('spoken'));
view.typedAloud.addEventListener('click', () => void readAloud('typed'));
window.addEventListener('pagehide', () => {
  ++operation;
  closeMicrophone();
  playback = undefined;
  voice.stop();
  engine.close();
  modelProgress.clear();
  setMode('idle');
});

render();
