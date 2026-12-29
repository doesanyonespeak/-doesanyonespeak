const PROCESSOR_NAME = "desk-interpreter-capture";
const TRANSCRIPTION_RATE = 16_000;

// The audio worklet loads this module in the browser's audio-processing thread.
if (typeof AudioWorkletProcessor !== "undefined") {
  class MicrophoneCaptureProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.turn = null;
      this.frameSize = Math.round(sampleRate * 0.025);
      this.frame = new Float32Array(this.frameSize);
      this.written = 0;
      this.port.onmessage = ({ data }) => {
        this.turn = data.turn;
        this.written = 0;
      };
    }

    process(inputs) {
      const input = inputs[0]?.[0];
      if (this.turn === null || !input) return true;

      for (let offset = 0; offset < input.length;) {
        const count = Math.min(input.length - offset, this.frameSize - this.written);
        this.frame.set(input.subarray(offset, offset + count), this.written);
        offset += count;
        this.written += count;

        if (this.written === this.frameSize) {
          this.port.postMessage({ turn: this.turn, frame: this.frame }, [this.frame.buffer]);
          this.frame = new Float32Array(this.frameSize);
          this.written = 0;
        }
      }
      return true;
    }
  }

  registerProcessor(PROCESSOR_NAME, MicrophoneCaptureProcessor);
}

export function createCapture({ onClip, onLevel, onError, onSpeech }) {
  let microphone = null;
  let detector = null;
  let turn = 0;

  function disarm() {
    const wasListening = Boolean(detector);
    detector = null;
    if (microphone?.node) {
      microphone.node.port.postMessage({ turn: null });
      for (const track of microphone.stream.getAudioTracks()) track.enabled = false;
    }
    if (wasListening) onLevel?.(0);
  }

  function stop() {
    turn += 1;
    disarm();
  }

  function close() {
    stop();
    const session = microphone;
    microphone = null;
    if (!session) return;

    if (session.node) {
      session.node.port.onmessage = null;
      session.node.port.close();
      session.node.disconnect();
    }
    session.filter?.disconnect();
    session.source?.disconnect();
    for (const track of session.stream?.getTracks() ?? []) track.stop();
    session.context.close().catch(() => {});
  }

  async function connect(session) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    if (microphone !== session) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    session.stream = stream;
    for (const track of stream.getAudioTracks()) {
      track.enabled = false;
      track.addEventListener("ended", () => {
        if (microphone !== session) return;
        close();
        onError?.(new Error("The microphone disconnected. Check the connection and start listening again."));
      });
    }

    const { context } = session;
    await context.audioWorklet.addModule(import.meta.url);
    if (microphone !== session) return;

    session.source = context.createMediaStreamSource(stream);
    session.filter = context.createBiquadFilter();
    session.filter.type = "highpass";
    session.filter.frequency.value = 85;
    session.node = new AudioWorkletNode(context, PROCESSOR_NAME, { outputChannelCount: [1] });
    session.node.port.onmessage = ({ data }) => {
      if (detector && data.turn === turn) detector.push(data.frame);
    };
    session.node.addEventListener("processorerror", () => {
      if (microphone !== session) return;
      close();
      onError?.(new Error("The microphone stopped processing audio. Start listening again."));
    });
    session.source.connect(session.filter).connect(session.node).connect(context.destination);
  }

  async function prepare() {
    let session = microphone;
    try {
      if (!session) {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Microphone access requires a secure page and a browser with microphone support.");
        }
        const AudioContextClass = globalThis.AudioContext ?? globalThis.webkitAudioContext;
        if (!AudioContextClass || typeof AudioWorkletNode === "undefined") {
          throw new Error("This browser can’t process live microphone audio. Try a current version of Chrome, Edge, Firefox or Safari.");
        }
        session = { context: new AudioContextClass() };
        microphone = session;
        if (!session.context.audioWorklet) throw new Error("Live microphone processing is unavailable on this page.");
        session.ready = connect(session);
      }
      const { context } = session;
      await Promise.all([session.ready, context.state === "running" ? undefined : context.resume()]);
      return microphone === session && Boolean(session.node);
    } catch (error) {
      if (session !== microphone) return false;
      close();
      onError?.(microphoneError(error));
      return false;
    }
  }

  async function start() {
    stop();
    const requestedTurn = turn;
    if (!await prepare() || requestedTurn !== turn) return false;

    const { context, node, stream } = microphone;
    detector = createVoiceDetector(context.sampleRate, {
      onSpeech,
      onLevel,
      onClip(frames, sampleCount) {
        disarm();
        const pcm = resample(frames, sampleCount, context.sampleRate);
        onClip(encodeWave(pcm), pcm);
      },
    });
    node.port.postMessage({ turn });
    for (const track of stream.getAudioTracks()) track.enabled = true;
    return true;
  }

  function finish() {
    return detector?.finish() ?? false;
  }

  return { prepare, start, stop, close, finish };
}

function microphoneError(error) {
  switch (error.name) {
    case "NotAllowedError":
    case "SecurityError":
      return new Error("Microphone access was blocked. Allow microphone access in your browser and try again.");
    case "NotFoundError":
      return new Error("No microphone was found. Connect a microphone and try again.");
    case "NotReadableError":
    case "AbortError":
      return new Error("The browser couldn’t open the microphone. Check that it’s connected and available.");
    default:
      return error;
  }
}

function createVoiceDetector(rate, { onSpeech, onLevel, onClip }) {
  const onset = Math.round(rate * 0.10);
  const preRollLimit = Math.round(rate * 0.30);
  const pauseLimit = Math.round(rate * 0.95);
  const trailingSamples = Math.round(rate * 0.20);
  const maxSamples = rate * 25;
  const preRoll = [];
  let preRollSamples = 0;
  let aboveThreshold = 0;
  let noiseRms = 0.002;
  let silenceSamples = 0;
  let sampleCount = 0;
  let level = 0;
  let levelSamples = 0;
  let recorded = null;

  function finish() {
    if (!recorded) return false;
    const frames = recorded;
    recorded = null;
    const trim = Math.max(0, silenceSamples - trailingSamples);
    onClip(frames, sampleCount - trim);
    return true;
  }

  function push(frame) {
    let sum = 0;
    let squared = 0;
    for (const value of frame) {
      sum += value;
      squared += value * value;
    }
    const rms = Math.sqrt(Math.max(0, squared / frame.length - (sum / frame.length) ** 2));
    level = Math.min(1, Math.max(rms * 5, level * 0.65));
    levelSamples += frame.length;
    if (levelSamples >= rate / 20) {
      onLevel?.(level);
      levelSamples = 0;
    }

    if (recorded) {
      recorded.push(frame);
      sampleCount += frame.length;
      const speaking = rms >= Math.max(0.004, noiseRms * 1.9);
      silenceSamples = speaking ? 0 : silenceSamples + frame.length;
      if (silenceSamples >= pauseLimit || sampleCount >= maxSamples) finish();
      return;
    }

    preRoll.push(frame);
    preRollSamples += frame.length;
    while (preRollSamples > preRollLimit && preRoll.length > 1) {
      preRollSamples -= preRoll.shift().length;
    }

    if (rms >= Math.max(0.006, noiseRms * 2.7)) {
      aboveThreshold += frame.length;
    } else {
      noiseRms += (rms - noiseRms) * (rms < noiseRms ? 0.025 : 0.06);
      aboveThreshold = Math.max(0, aboveThreshold - frame.length);
    }

    if (aboveThreshold >= onset) {
      recorded = preRoll.slice();
      sampleCount = preRollSamples;
      onSpeech?.();
    }
  }

  return { push, finish };
}

function resample(frames, sampleCount, sourceRate) {
  const source = new Float32Array(sampleCount);
  let offset = 0;
  for (const frame of frames) {
    const count = Math.min(frame.length, sampleCount - offset);
    if (count <= 0) break;
    source.set(frame.subarray(0, count), offset);
    offset += count;
  }
  if (sourceRate === TRANSCRIPTION_RATE) return source;

  const ratio = sourceRate / TRANSCRIPTION_RATE;
  const output = new Float32Array(Math.floor(source.length / ratio));
  for (let i = 0; i < output.length; i += 1) {
    const start = i * ratio;
    const end = Math.min((i + 1) * ratio, source.length);
    let total = 0;
    for (let j = Math.floor(start); j < end; j += 1) {
      const weight = Math.min(j + 1, end) - Math.max(j, start);
      total += source[j] * weight;
    }
    output[i] = total / ratio;
  }
  return output;
}

function encodeWave(samples) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  view.setUint32(0, 0x52494646);
  view.setUint32(4, buffer.byteLength - 8, true);
  view.setUint32(8, 0x57415645);
  view.setUint32(12, 0x666d7420);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, TRANSCRIPTION_RATE, true);
  view.setUint32(28, TRANSCRIPTION_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461);
  view.setUint32(40, samples.length * 2, true);

  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, sample < 0 ? sample * 32768 : sample * 32767, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}
