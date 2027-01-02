import { logger } from '@mimik/core/logger';
import { i18n } from '#imports';
import { type DOMContext, extractDOMContext } from '@/core/capture/dom/context';
import { extractElementMeta, type FrozenRect, freezeRect } from '@/core/capture/dom/element-meta';
import { getFieldLabel, getFieldValue, isRedactedField, isSensitiveField } from '@/core/capture/dom/element-utils';
import {
  type FramePlacement,
  IDENTITY,
  measureSameOriginTarget,
  placeInTab,
  resolveFrameTarget,
} from '@/core/capture/dom/frame-placement';
import type { CaptureSink } from '@/core/capture/sink';
import { buildFallbackDescription } from '@/core/capture/step-description';
import { typedTitle } from '@/core/capture/typed-title';
import type { ElementMeta, FrameHint } from '@/core/guides/types';

interface PendingUpdate {
  description: string;
  inputValue?: string;
}

function describeInputUpdate(target: HTMLElement): PendingUpdate {
  const field = getFieldLabel(target);
  const label = field ?? i18n.t('steps.textField');
  if (isSensitiveField(target) || isRedactedField(target)) {
    const description = isSensitiveField(target) ? i18n.t('steps.typeSecret') : i18n.t('steps.typeInto', [label]);
    return { description };
  }
  const val = getFieldValue(target);
  const description = val ? typedTitle(val, field) : i18n.t('steps.clearField', [label]);
  return { description, inputValue: val || undefined };
}

export class InputSession {
  stepId: string | null = null;
  target: HTMLElement | null = null;

  private guideId: string;
  private atEvent: FrozenRect | undefined;
  private typed = false;
  private startingTarget: HTMLElement | null = null;
  private pendingUpdate: PendingUpdate | null = null;
  private finalizeWhenStarted = false;
  private lastPlacement: FramePlacement = IDENTITY;
  private lastFramePath: FrameHint[] | undefined;
  private lastMeta: ElementMeta | null = null;
  private lastContext: DOMContext | undefined;

  constructor(
    guideId: string,
    private sink: CaptureSink,
  ) {
    this.guideId = guideId;
  }

  get active(): boolean {
    return this.stepId !== null;
  }

  get hasPendingOrActive(): boolean {
    return this.stepId !== null || this.startingTarget !== null;
  }

  isTracking(target: HTMLElement): boolean {
    return this.target === target || this.startingTarget === target;
  }

  begin(target: HTMLElement, atEvent?: FrozenRect): void {
    this.startingTarget = target;
    this.atEvent = atEvent ?? freezeRect(target);
    this.typed = false;
    this.pendingUpdate = null;
    this.finalizeWhenStarted = false;
    this.snapshotTarget(target);
    const syncFrame = measureSameOriginTarget();
    if (syncFrame?.resolved) {
      this.lastPlacement = syncFrame.placement;
      this.lastFramePath = syncFrame.framePath;
    }
  }

  private snapshotTarget(target: HTMLElement): void {
    const rect = freezeRect(target);
    if (rect.width > 0 || rect.height > 0) this.atEvent = rect;
    this.lastMeta = extractElementMeta(target, this.atEvent);
    this.lastContext = extractDOMContext(target, this.typed ? 'input' : 'click');
  }

  async start(target: HTMLElement, atEvent?: FrozenRect) {
    if (this.startingTarget !== target) {
      this.begin(target, atEvent);
    } else if (atEvent && (!this.atEvent || (this.atEvent.width === 0 && this.atEvent.height === 0))) {
      this.atEvent = atEvent;
    }

    const frameTarget = resolveFrameTarget();
    const elementMeta = extractElementMeta(target, this.atEvent);
    const resolved = await frameTarget;
    if (resolved.resolved) {
      this.lastPlacement = resolved.placement;
      this.lastFramePath = resolved.framePath;
    }
    const placement = resolved.resolved ? resolved.placement : this.lastPlacement;
    const framePath = resolved.resolved ? resolved.framePath : this.lastFramePath;

    const res = await this.sink.captureStep({
      guideId: this.guideId,
      action: 'input',
      elementMeta: placeInTab(elementMeta, placement, framePath),
      domContext: extractDOMContext(target, 'input'),
    });

    if (this.startingTarget === target) this.startingTarget = null;

    if ('stepId' in res) {
      this.stepId = res.stepId;
      this.target = target;
      const queued = this.pendingUpdate;
      this.pendingUpdate = null;
      const initialUpdate = queued ?? { description: buildFallbackDescription('click', elementMeta) };
      this.sink
        .updateInputStep({ stepId: res.stepId, ...initialUpdate })
        .catch((err) => logger.warn('Failed to title input step', err));

      if (this.finalizeWhenStarted) {
        this.finalizeWhenStarted = false;
        await this.finalize(true);
      }
    }
  }

  update(target: HTMLElement) {
    if (!this.stepId && this.startingTarget !== target) return;
    this.typed = true;
    this.snapshotTarget(target);
    const payload = describeInputUpdate(target);
    if (!this.stepId) {
      this.pendingUpdate = payload;
      return;
    }
    this.sink
      .updateInputStep({ stepId: this.stepId, ...payload })
      .catch((err) => logger.warn('Failed to update input step', err));
  }

  async finalize(immediate = false) {
    if (!this.stepId) {
      if (this.startingTarget) this.finalizeWhenStarted = true;
      return;
    }
    if (!this.target) return;

    const target = this.target;
    const stepId = this.stepId;
    const atEvent = this.atEvent;
    const typed = this.typed;
    const cachedPlacement = this.lastPlacement;
    const cachedFramePath = this.lastFramePath;
    const cachedMeta = this.lastMeta;
    const cachedContext = this.lastContext;

    this.stepId = null;
    this.target = null;
    this.startingTarget = null;
    this.atEvent = undefined;
    this.pendingUpdate = null;
    this.finalizeWhenStarted = false;

    const elementMeta = target.isConnected || !cachedMeta ? extractElementMeta(target, atEvent) : cachedMeta;
    const domContext =
      target.isConnected || !cachedContext ? extractDOMContext(target, typed ? 'input' : 'click') : cachedContext;

    if (immediate) {
      const syncFrame = measureSameOriginTarget();
      const placement = syncFrame?.resolved ? syncFrame.placement : cachedPlacement;
      const framePath = syncFrame?.resolved ? syncFrame.framePath : cachedFramePath;
      await this.sink.finalizeInputStep({
        stepId,
        elementMeta: placeInTab(elementMeta, placement, framePath),
        domContext,
        typed,
      });
      return;
    }

    const resolved = await resolveFrameTarget();
    const placement = resolved.resolved ? resolved.placement : cachedPlacement;
    const framePath = resolved.resolved ? resolved.framePath : cachedFramePath;
    await this.sink.finalizeInputStep({
      stepId,
      elementMeta: placeInTab(elementMeta, placement, framePath),
      domContext,
      typed,
    });
  }
}
