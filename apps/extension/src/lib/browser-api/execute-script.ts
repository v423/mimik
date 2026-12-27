import type { PublicPath } from 'wxt/browser';
import { browser } from '#imports';

type ScriptPath = Extract<PublicPath, `${string}.js`>;

export function executeScript(
  tabId: number,
  files: ScriptPath[],
  allFrames = true,
  frameIds?: number[],
): Promise<unknown> {
  return browser.scripting.executeScript({
    target: frameIds ? { tabId, frameIds } : { tabId, allFrames },
    files,
  });
}
