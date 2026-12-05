/// <reference lib="webworker" />
import { Work, type WorkIn } from './track-work';

// The track's worker: everything heavy about the track, off the main thread (see track-work.ts).
const work = new Work();
self.onmessage = (e: MessageEvent<WorkIn>) => {
  const reply = work.handle(e.data);
  if (reply) (self as unknown as DedicatedWorkerGlobalScope).postMessage(reply[0], reply[1]);
};
