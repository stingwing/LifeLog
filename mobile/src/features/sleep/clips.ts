import { File, Paths } from 'expo-file-system';
import { clipFor, type Night } from '../../../../shared/sleep.ts';
import { getSettings } from '../../lib/settings';
import { recorder } from './index';
import { audioFile } from './store';
import { sleepFetch } from './upload';

/** Plays the sound around a moment of a night: from this phone, or from the server once it's been uploaded. */
export async function playMoment(night: Night, from: number, to: number) {
  if (!recorder) return;
  const clip = clipFor(night.audio, from, to);
  if (!clip) throw new Error("There's no recording for that moment.");
  let file = audioFile(night.id, clip.n);
  if (!file.exists) {
    // Kept in the cache, so the next clip from the same 5 minutes plays straight away. iOS clears it as needed.
    file = new File(Paths.cache, `sleep-${night.id}-${clip.n}.m4a`);
    const size = night.audio.find((a) => a.n === clip.n)?.bytes;
    if (!file.exists || file.size !== size) {
      const res = await sleepFetch(await getSettings(), `/api/sleep/${night.id}/audio/${clip.n}`, {}, 60_000);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (file.exists) file.delete();
      file.create();
      await file.write(bytes);
    }
  }
  await recorder.play(file.uri, clip.from, clip.to);
}
