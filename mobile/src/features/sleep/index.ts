import { requireOptionalNativeModule } from 'expo';
import { getRandomBytes } from 'expo-crypto';
import { toHex } from '../../../../shared/sign.js';

/**
 * The iPhone's sleep recorder (native code: modules/sleep-recorder). It records, classifies and saves the night
 * by itself; the app only starts it, stops it and reads what it wrote. Not available on Android.
 */
export interface RecorderStatus {
  recording: boolean;
  /** Recording, but interrupted (a call, for example). It tries to carry on by itself. */
  paused: boolean;
  id?: string;
  start?: number;
  room?: string;
  /** When sound last arrived from the microphone (epoch ms). */
  lastSound?: number;
  /** Loudness just now, in dBFS (0 is the loudest the phone can record). */
  level?: number;
}

interface NativeRecorder {
  status(): RecorderStatus;
  directory(): string;
  requestPermission(): Promise<boolean>;
  start(id: string, room: string): Promise<void>;
  stop(): Promise<void>;
  onWifi(): Promise<boolean>;
  play(url: string, from: number, to: number): Promise<void>;
  stopPlaying(): Promise<void>;
}

export const recorder = requireOptionalNativeModule<NativeRecorder>('SleepRecorder');

const IDLE: RecorderStatus = { recording: false, paused: false };

export function recorderStatus(): RecorderStatus {
  return recorder?.status() ?? IDLE;
}

/** Starts recording. Returns false if the microphone isn't allowed. */
export async function startNight(room: string): Promise<boolean> {
  if (!recorder) throw new Error('Sleep recording is only available on iPhone.');
  if (!(await recorder.requestPermission())) return false;
  await recorder.start(`${Date.now()}-${toHex(getRandomBytes(4))}`, room.trim());
  return true;
}

export async function stopNight() {
  await recorder?.stop();
}
