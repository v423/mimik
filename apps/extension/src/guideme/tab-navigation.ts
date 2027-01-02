import { isRecordableUrl } from '@/capture/recordable-tabs';
import type { Step } from '@/core/guides/types';

function normalizePageUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return raw;
  }
}

function matchesSubframeUrl(step: Step): boolean {
  const frames = step.elementMeta?.framePath;
  if (!frames?.length || !step.url) return false;
  const stepPage = normalizePageUrl(step.url);
  return frames.some((frame) => Boolean(frame.src) && normalizePageUrl(frame.src!) === stepPage);
}

export function shouldNavigateGuideMeTab(step: Step, currentTabUrl?: string): boolean {
  if (!step.url || !isRecordableUrl(step.url)) return false;
  if (currentTabUrl && step.url === currentTabUrl) return false;
  if (matchesSubframeUrl(step)) return false;
  return true;
}
