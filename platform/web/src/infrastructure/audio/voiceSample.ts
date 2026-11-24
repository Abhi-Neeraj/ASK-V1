// Voice samples for the People screen: record from the microphone, or take an audio file, and hand the server what
// it wants: a 16-bit mono WAV at 16 kHz, 3 to 30 seconds long. Browser only: the browser decodes the recording or
// file (whatever format it is) and resamples it. The phone build has no microphone code here.

import { int16ToWav } from "@/domain/audio/wav";

export const MIN_SECONDS = 3;
export const MAX_SECONDS = 30;
const RATE = 16_000;

export type Sample = { wav: Uint8Array; seconds: number; trimmed: boolean };

export const canRecord = () =>
  typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
export const canPickFile = () => typeof document !== "undefined";

type AudioContextConstructor = typeof AudioContext;

/** Any audio the browser can play, as a 16 kHz mono WAV of at most 30 seconds (longer audio is cut). */
export async function toSample(data: ArrayBuffer): Promise<Sample> {
  const Context: AudioContextConstructor | undefined =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioContextConstructor }).webkitAudioContext;
  if (!Context) throw new Error("This browser cannot read audio.");
  const decoder = new Context();
  try {
    const decoded = await decoder.decodeAudioData(data.slice(0));
    const seconds = Math.min(decoded.duration, MAX_SECONDS);
    const offline = new OfflineAudioContext(1, Math.max(1, Math.floor(seconds * RATE)), RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const floats = (await offline.startRendering()).getChannelData(0);
    const ints = new Int16Array(floats.length);
    for (let i = 0; i < floats.length; i += 1) {
      ints[i] = Math.max(-32768, Math.min(32767, Math.round(floats[i] * 32767)));
    }
    return { wav: int16ToWav(ints, RATE), seconds: floats.length / RATE, trimmed: decoded.duration > MAX_SECONDS };
  } catch (error) {
    if (error instanceof DOMException && error.name === "EncodingError") {
      throw new Error("This browser could not read that audio. Try a WAV, MP3 or M4A file.");
    }
    throw error;
  } finally {
    void decoder.close();
  }
}

export type MicRecording = { stop(): Promise<Sample>; cancel(): void };

/** Starts the microphone (the browser asks the person first). Processing that changes how a voice sounds is off. */
export async function startRecording(): Promise<MicRecording> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true },
  });
  const recorder = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  };
  const release = () => stream.getTracks().forEach((track) => track.stop());
  recorder.start();
  return {
    stop: () =>
      new Promise<Sample>((resolve, reject) => {
        recorder.onstop = () => {
          release();
          new Blob(chunks, { type: recorder.mimeType })
            .arrayBuffer()
            .then(toSample)
            .then(resolve, reject);
        };
        recorder.stop();
      }),
    cancel: () => {
      recorder.onstop = null;
      try {
        recorder.stop();
      } catch {
        // already stopped
      }
      release();
    },
  };
}

/** Opens the browser's file chooser for one audio file. null when nothing was chosen. */
export function pickAudioFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "audio/*";
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
}
