// Spellophone and eSpeak NG are distributed under GPL-3.0-or-later.
// Corresponding source: https://github.com/Spelling-Creator/spellophone/tree/v0.2.1
const SPELLOPHONE_URL = 'https://cdn.jsdelivr.net/npm/@spelling-creator/spellophone@0.2.1/dist/browser.js'

function parseLocale(languageTag) {
  try {
    return new Intl.Locale(String(languageTag).replaceAll('_', '-'))
  } catch {
    return null
  }
}

function localePreference(locale, requested) {
  if (!locale || locale.language !== requested.language) return 0

  if (locale.baseName === requested.baseName) return 5
  const preferred = requested.maximize()
  const available = locale.maximize()
  if (requested.script && preferred.script !== available.script) return 0
  if (requested.language === 'zh' && preferred.script !== available.script) return 0
  if (available.baseName === preferred.baseName) return 4
  if (available.script === preferred.script) return 3
  return 1
}

function speechSegments(text, languageTag) {
  const limit = 135
  if (text.length <= limit || !Intl.Segmenter) return [text]

  const sentences = new Intl.Segmenter(languageTag, { granularity: 'sentence' })
  const words = new Intl.Segmenter(languageTag, { granularity: 'word' })
  const segments = []
  let chunk = ''
  for (const { segment: sentence } of sentences.segment(text)) {
    const pieces = sentence.length <= limit ? [sentence] : Array.from(words.segment(sentence), word => word.segment)
    for (const piece of pieces) {
      if (chunk.trim() && chunk.length + piece.length > limit) {
        segments.push(chunk.trim())
        chunk = ''
      }
      chunk += piece
    }
  }
  if (chunk.trim()) segments.push(chunk.trim())
  return segments
}

function speechError(code, languageTag) {
  const locale = parseLocale(languageTag)
  const language = locale ? new Intl.DisplayNames(['en'], { type: 'language' }).of(locale.baseName) : 'matching'
  switch (code) {
    case 'language-unavailable':
    case 'voice-unavailable':
      return new Error(`No ${language} voice is available. Add a voice for this language in your device’s speech settings.`)
    case 'not-allowed':
      return new Error('The browser blocked playback. Tap Read aloud to try again.')
    case 'audio-busy':
    case 'audio-hardware':
      return new Error('The speaker is unavailable. Check your device’s audio output and try again.')
    default:
      return new Error('The device could not play this reply. Try playing it again.')
  }
}

export function createVoice() {
  const synthesis = globalThis.speechSynthesis
  let activePlayback
  let fallback
  let output

  function getVoice(languageTag) {
    const requested = parseLocale(languageTag)
    if (!requested) return null

    let best = null
    let bestScore = 0
    for (const voice of synthesis?.getVoices() ?? []) {
      if (!voice.localService) continue
      const preference = localePreference(parseLocale(voice.lang), requested)
      if (!preference) continue
      const score = preference * 2 + Number(Boolean(voice.default))
      if (score > bestScore) {
        best = voice
        bestScore = score
      }
    }
    return best
  }

  function stop() {
    activePlayback?.abort()
  }

  function unlock() {
    const AudioOutput = globalThis.AudioContext || globalThis.webkitAudioContext
    if (!AudioOutput) return
    try {
      output ??= new AudioOutput()
      if (output.state === 'suspended') output.resume().catch(() => {})
    } catch {
      // Installed voices can still work if Web Audio is unavailable.
    }
  }

  async function loadFallback(languageTag) {
    fallback ??= import(SPELLOPHONE_URL).then(async ({ createEspeak, toFloat32 }) => ({
      engine: await createEspeak({ cdn: 'jsdelivr' }),
      toFloat32,
    })).catch(error => {
      fallback = null
      throw error
    })

    const requested = parseLocale(languageTag)
    if (!requested) throw speechError('voice-unavailable', languageTag)

    let library
    try {
      library = await fallback
    } catch {
      throw new Error('The local voice could not be downloaded. Check your connection and try playing the reply again.')
    }

    let selected = null
    let bestScore = 0
    for (const voice of library.engine.listVoices()) {
      for (const language of voice.languages) {
        const score = localePreference(parseLocale(language.name), requested)
        if (score > bestScore) {
          selected = language.name
          bestScore = score
        }
      }
    }
    if (!selected) throw speechError('voice-unavailable', languageTag)

    try {
      await library.engine.loadVoice(selected)
    } catch {
      throw new Error('The local voice could not be downloaded. Check your connection and try playing the reply again.')
    }
    return { ...library, selected }
  }

  async function prepare(languageTag) {
    if (getVoice(languageTag) && globalThis.SpeechSynthesisUtterance) return
    await loadFallback(languageTag)
  }

  async function playFallback(message, languageTag, signal) {
    const { engine, toFloat32, selected } = await loadFallback(languageTag)
    signal.throwIfAborted()
    if (!output) throw new Error('This browser does not support spoken playback.')
    if (output.state !== 'running') throw speechError('not-allowed', languageTag)

    const { samples, sampleRate } = engine.synthesize(message, { voice: selected })
    if (!samples.length) throw speechError(undefined, languageTag)
    const buffer = output.createBuffer(1, samples.length, sampleRate)
    buffer.copyToChannel(toFloat32(samples), 0)

    await new Promise((resolve, reject) => {
      const source = output.createBufferSource()
      source.buffer = buffer
      source.connect(output.destination)

      function cleanup() {
        source.onended = null
        source.disconnect()
        signal.removeEventListener('abort', onAbort)
      }

      function onAbort() {
        cleanup()
        source.stop()
        reject(signal.reason)
      }

      source.onended = () => {
        cleanup()
        resolve()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        source.start()
      } catch (error) {
        cleanup()
        reject(error)
      }
    })
  }

  async function speak(text, languageTag) {
    const message = text.trim()
    if (!message) return

    const voice = getVoice(languageTag)
    stop()
    const playback = new AbortController()
    activePlayback = playback

    try {
      if (!voice || !globalThis.SpeechSynthesisUtterance) {
        unlock()
        await playFallback(message, languageTag, playback.signal)
        return
      }

      for (const segment of speechSegments(message, parseLocale(voice.lang).baseName)) {
        playback.signal.throwIfAborted()
        await new Promise((resolve, reject) => {
          const utterance = new SpeechSynthesisUtterance(segment)
          utterance.voice = voice
          utterance.lang = voice.lang

          function complete(error) {
            clearTimeout(timeout)
            playback.signal.removeEventListener('abort', onAbort)
            utterance.onend = null
            utterance.onerror = null
            if (error) reject(error)
            else resolve()
          }

          function onAbort() {
            complete(playback.signal.reason)
            synthesis.cancel()
          }

          const timeout = setTimeout(() => {
            complete(new Error('Spoken playback timed out. Check your audio output and try again.'))
            synthesis.cancel()
          }, Math.max(20000, segment.length * 300))

          utterance.onend = () => complete()
          utterance.onerror = event => complete(speechError(event.error, languageTag))
          playback.signal.addEventListener('abort', onAbort, { once: true })

          try {
            synthesis.speak(utterance)
          } catch {
            complete(speechError(undefined, languageTag))
          }
        })
      }
    } finally {
      if (activePlayback === playback) activePlayback = null
    }
  }

  function onChange(listener) {
    synthesis?.addEventListener('voiceschanged', listener)
    return () => synthesis?.removeEventListener('voiceschanged', listener)
  }

  return { getVoice, prepare, speak, stop, onChange, unlock }
}
