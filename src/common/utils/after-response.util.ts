import { Response } from 'express';

/**
 * Run `fn` once the response is over: on 'finish' (the last byte was handed
 * to the OS) or 'close' (the connection went away), whichever comes first.
 * If that already happened, `fn` runs on the next turn of the event loop.
 * Never synchronously, so it can never delay the response it follows.
 */
export function runAfterResponse(res: Response, fn: () => void): void {
  if (res.writableFinished || res.destroyed) {
    setImmediate(fn);
    return;
  }
  let ran = false;
  const run = (): void => {
    if (ran) return;
    ran = true;
    res.off('finish', run);
    res.off('close', run);
    fn();
  };
  res.once('finish', run);
  res.once('close', run);
}
