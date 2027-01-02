import { type Browser, browser } from '#imports';

export function getAllFrames(tabId: number): Promise<Browser.webNavigation.GetAllFrameResultDetails[] | null> {
  return browser.webNavigation.getAllFrames({ tabId });
}
