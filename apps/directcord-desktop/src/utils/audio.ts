import type { UserSettings } from "../types";

export function playNotificationChime() {
  try {
    const ctx = new AudioContext();
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
    gain.connect(ctx.destination);

    const osc1 = ctx.createOscillator();
    osc1.type = "sine";
    osc1.frequency.setValueAtTime(660, now);
    osc1.frequency.setValueAtTime(880, now + 0.09);
    osc1.connect(gain);
    osc1.start(now);
    osc1.stop(now + 0.3);

    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 400);
  } catch {
    // Ignore autoplay restrictions
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Low-latency Web Audio API voice engine:
 * Captures 16kHz mono Int16LE PCM frames (~32ms) and plays incoming peer frames with jitter scheduling.
 */
export class VoiceEngine {
  private captureCtx: AudioContext | null = null;
  private playbackCtx: AudioContext | null = null;
  private outputGain: GainNode | null = null;
  private stream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private nextPlayTime: Map<string, number> = new Map();

  public muted = false;
  public deafened = false;
  public volume = 1.0;

  async start(
    settings: UserSettings,
    onFrame: (sampleRate: number, pcmBase64: string) => void,
    onLevel?: (level0to100: number) => void
  ): Promise<void> {
    this.stop();

    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: settings.echoCancellation,
      noiseSuppression: settings.noiseSuppression,
      autoGainControl: true,
      channelCount: 1,
    };
    if (settings.micDeviceId) {
      audioConstraints.deviceId = { exact: settings.micDeviceId };
    }

    this.stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    this.captureCtx = new AudioContext({ sampleRate: 16000 });
    const source = this.captureCtx.createMediaStreamSource(this.stream);

    // 512 samples @ 16kHz = 32ms = 1024 bytes (fits cleanly inside a single QUIC datagram!)
    this.processor = this.captureCtx.createScriptProcessor(512, 1, 1);
    const silentGain = this.captureCtx.createGain();
    silentGain.gain.value = 0;

    this.processor.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      let sumSq = 0;
      const pcm = new Int16Array(input.length);
      for (let i = 0; i < input.length; i++) {
        const s = Math.max(-1, Math.min(1, input[i]));
        sumSq += s * s;
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      const rms = Math.sqrt(sumSq / input.length);
      const level = Math.min(100, Math.round(rms * 350));
      if (onLevel) onLevel(this.muted ? 0 : level);

      if (!this.muted && level > 1) {
        const bytes = new Uint8Array(pcm.buffer);
        onFrame(this.captureCtx?.sampleRate ?? 16000, uint8ToBase64(bytes));
      }
    };

    source.connect(this.processor);
    this.processor.connect(silentGain);
    silentGain.connect(this.captureCtx.destination);

    this.playbackCtx = new AudioContext({ sampleRate: 16000 });
    this.outputGain = this.playbackCtx.createGain();
    this.outputGain.gain.value = this.deafened ? 0 : this.volume;
    this.outputGain.connect(this.playbackCtx.destination);
  }

  setVolume(percent: number) {
    this.volume = Math.max(0, Math.min(2, percent / 100));
    if (this.outputGain) {
      this.outputGain.gain.value = this.deafened ? 0 : this.volume;
    }
  }

  setDeafened(deafened: boolean) {
    this.deafened = deafened;
    if (this.outputGain) {
      this.outputGain.gain.value = this.deafened ? 0 : this.volume;
    }
  }

  playIncoming(peerId: string, sampleRate: number, pcmBase64: string) {
    if (this.deafened || !this.playbackCtx || !this.outputGain) return;
    if (this.playbackCtx.state === "suspended") {
      this.playbackCtx.resume().catch(() => {});
    }

    try {
      const bytes = base64ToUint8(pcmBase64);
      const samples = Math.floor(bytes.byteLength / 2);
      if (samples === 0) return;

      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const floatBuf = new Float32Array(samples);
      for (let i = 0; i < samples; i++) {
        floatBuf[i] = view.getInt16(i * 2, true) / 0x8000;
      }

      const audioBuf = this.playbackCtx.createBuffer(1, samples, sampleRate || 16000);
      audioBuf.copyToChannel(floatBuf, 0);

      const src = this.playbackCtx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(this.outputGain);

      const now = this.playbackCtx.currentTime;
      let startAt = this.nextPlayTime.get(peerId) ?? now + 0.04;
      if (startAt < now || startAt > now + 0.35) {
        startAt = now + 0.04;
      }
      src.start(startAt);
      this.nextPlayTime.set(peerId, startAt + audioBuf.duration);
    } catch {
      // Ignore malformed frame
    }
  }

  stop() {
    if (this.processor) {
      this.processor.disconnect();
      this.processor = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.captureCtx) {
      this.captureCtx.close().catch(() => {});
      this.captureCtx = null;
    }
    if (this.playbackCtx) {
      this.playbackCtx.close().catch(() => {});
      this.playbackCtx = null;
    }
    this.outputGain = null;
    this.nextPlayTime.clear();
  }
}
