import { logger } from '@mimik/core/logger';
import PQueue from 'p-queue';
import { browser } from '#imports';
import { extensionCaptureSink } from '@/capture/sink';
import { extractDOMContext } from '@/core/capture/dom/context';
import { extractElementMeta, freezeRect } from '@/core/capture/dom/element-meta';
import {
  eventTarget,
  findFocusableAncestor,
  isMimikElement,
  isNavigatingClick,
  isSensitiveField,
  isTextField,
  isTooLarge,
} from '@/core/capture/dom/element-utils';
import { placeInTab, resolveFrameTarget } from '@/core/capture/dom/frame-placement';
import { isReplayedClick, replayClick, replayInit, shouldInterceptClick } from '@/core/capture/events/click-intercept';
import { keyCombo } from '@/core/capture/key-combo';
import type { CaptureSink } from '@/core/capture/sink';
import type { StepAction } from '@/core/capture/step-action';
import { DEFAULT_TARGET_COLOR } from '@/core/screenshot/types';
import { localStorage } from '@/lib/browser-api/local-storage';
import { HoverRing } from '@/lib/hover-ring';
import { InputSession } from './input-session';
import { isRecordableKey } from './is-recordable-key';
import { watchPageReaction } from './page-reaction';
import { PressHold } from './press-hold';

const REPEAT_CLICK_MS = 300;
const MAC = /Mac/i.test(navigator.platform);
const DRAG_MIN_PX = 30;
const PAINT_FRAMES = 3;
const CAPTURE_BUDGET_MS = 2500;
const EMBED_TAGS = new Set(['IFRAME', 'FRAME', 'EMBED', 'OBJECT']);
const EMBED_SELECTOR = 'iframe, frame, embed, object';

function isEmbedElement(el: Element | null): boolean {
  return !!el && EMBED_TAGS.has(el.tagName.toUpperCase());
}

function deepActiveElement(doc: Document = document): Element | null {
  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function focusInEmbed(): boolean {
  return isEmbedElement(deepActiveElement());
}

function followAnchorDefault(target: HTMLElement, init: PointerEventInit): void {
  if (init.ctrlKey || init.metaKey || init.altKey || (init.button ?? 0) !== 0) return;
  const anchor = target.closest('a[href]') as HTMLAnchorElement | null;
  if (!anchor || anchor.hasAttribute('download')) return;
  const rawHref = anchor.getAttribute('href') ?? '';
  if (!rawHref || rawHref === '#' || rawHref.startsWith('javascript:')) return;
  if (rawHref.startsWith('#')) {
    window.location.hash = rawHref;
    return;
  }
  if (anchor.target === '_blank') {
    window.open(anchor.href, '_blank', 'noopener');
    return;
  }
  if (anchor.href) {
    window.location.href = anchor.href;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForPaint(): Promise<void> {
  return new Promise((resolve) => {
    let remaining = PAINT_FRAMES;
    const tick = () => {
      if (--remaining <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

let lastClickTarget: Element | null = null;
let lastClickTime = 0;

export interface CaptureHandle {
  stop: () => Promise<void>;
  captureNow: () => void;
  captureTargetPriority: () => number;
  flushImmediate: () => void;
}

const PASSIVE_CAPTURE = { capture: true, passive: true } as const;
const ACTIVE_CAPTURE = { capture: true } as const;

class CaptureController {
  private input: InputSession;
  private press = new PressHold();
  private queue = new PQueue({ concurrency: 1 });
  private listeners: [string, EventListener, AddEventListenerOptions][] = [];
  private dragStartX: number | null = null;
  private dragStartY: number | null = null;
  private dragStartElement: Element | null = null;
  private ring = new HoverRing(DEFAULT_TARGET_COLOR);
  private hovered: HTMLElement | null = null;
  private pointer: { x: number; y: number } | null = null;
  private busy = false;
  private recordKeys = false;
  private recordTyping = true;
  private readonly onSettingsChanged = (changes: Record<string, { newValue?: unknown }>) => {
    if (changes.recordKeys) this.recordKeys = changes.recordKeys.newValue === true;
    if (changes.recordTyping) this.recordTyping = changes.recordTyping.newValue !== false;
    const color = changes.targetColor?.newValue;
    if (typeof color === 'string' && color) this.ring.setColor(color);
  };

  constructor(
    private guideId: string,
    private isTopFrame: boolean,
    private sink: CaptureSink,
  ) {
    this.input = new InputSession(guideId, sink);
    this.listeners = [
      ...this.press.listeners,
      ['click', this.onClick.bind(this), ACTIVE_CAPTURE],
      ['auxclick', this.onAuxClick.bind(this), ACTIVE_CAPTURE],
      ['keydown', this.onKeydown.bind(this), ACTIVE_CAPTURE],
      ['input', this.onInput.bind(this), PASSIVE_CAPTURE],
      ['focusout', this.onFocusOut.bind(this), PASSIVE_CAPTURE],
      ['copy', this.onClipboard.bind(this), PASSIVE_CAPTURE],
      ['paste', this.onClipboard.bind(this), PASSIVE_CAPTURE],
      ['cut', this.onClipboard.bind(this), PASSIVE_CAPTURE],
      ['pointerdown', this.onPointerDown.bind(this), PASSIVE_CAPTURE],
      ['pointerup', this.onPointerUp.bind(this), PASSIVE_CAPTURE],
      ['pointermove', this.onPointerMove.bind(this), PASSIVE_CAPTURE],
      ['dragend', this.onDragEnd.bind(this), PASSIVE_CAPTURE],
      ['mouseover', this.onMouseOver.bind(this), PASSIVE_CAPTURE],
      ['mouseout', this.onMouseOut.bind(this), PASSIVE_CAPTURE],
      ['blur', this.onWindowBlur.bind(this), PASSIVE_CAPTURE],
    ];
    localStorage
      .get(['recordKeys', 'recordTyping', 'targetColor'])
      .then(({ recordKeys, recordTyping, targetColor }) => {
        this.recordKeys = recordKeys === true;
        this.recordTyping = recordTyping !== false;
        if (typeof targetColor === 'string' && targetColor) this.ring.setColor(targetColor);
      })
      .catch(() => {});
    browser.storage.local.onChanged.addListener(this.onSettingsChanged);
    for (const [event, handler, opts] of this.listeners) {
      window.addEventListener(event, handler, opts);
    }
  }

  private capture(action: StepAction, target: HTMLElement, point?: { x: number; y: number }) {
    const atEvent = freezeRect(target);
    return async () => {
      const frameTarget = resolveFrameTarget();
      const elementMeta = extractElementMeta(target, atEvent);
      const resolved = await frameTarget;
      return this.sink.captureStep({
        guideId: this.guideId,
        action,
        elementMeta: placeInTab(
          point ? { ...elementMeta, clickPoint: point } : elementMeta,
          resolved.placement,
          resolved.framePath,
        ),
        domContext: extractDOMContext(target, action),
      });
    };
  }

  private enqueue(task: () => Promise<unknown>, after?: (result: unknown) => void) {
    this.ring.hide();
    const wasIdle = !this.busy;
    this.busy = true;
    this.queue.add(async () => {
      await waitForPaint();
      let result: unknown;
      try {
        result = await Promise.race([task(), sleep(CAPTURE_BUDGET_MS)]);
      } catch (err) {
        logger.error('Capture failed', err);
      } finally {
        after?.(result);
      }
    });
    if (wasIdle) {
      this.queue.onIdle().then(() => {
        this.busy = false;
        if (this.hovered?.isConnected && !focusInEmbed()) this.ring.show(this.hovered);
      });
    }
  }

  private hoverTarget(raw: EventTarget | null): HTMLElement | null {
    if (!(raw instanceof Element) || isMimikElement(raw)) return null;
    const target = findFocusableAncestor(raw);
    if (target === document.body || target === document.documentElement) return null;
    if (isEmbedElement(target) || isTooLarge(target)) return null;
    if (target.querySelector(EMBED_SELECTOR)) return null;
    return target;
  }

  private onMouseOver(e: Event) {
    const raw = eventTarget(e);
    if (isEmbedElement(raw)) this.pointer = null;
    const target = this.hoverTarget(raw);
    if (target === this.hovered) return;
    this.hovered = target;
    if (this.busy) return;
    if (target) this.ring.show(target);
    else this.ring.hide();
  }

  private onMouseOut(e: Event) {
    const related = (e as MouseEvent).relatedTarget;
    if (!related) this.pointer = null;
    if (related instanceof Element && this.hovered?.contains(related)) return;
    this.hovered = null;
    this.ring.hide();
  }

  private onWindowBlur(e: Event) {
    if (e.target !== window) return;
    this.hovered = null;
    this.ring.hide();
  }

  private onClick(e: Event) {
    const me = e as MouseEvent;
    if (isReplayedClick(me)) return;
    const press = this.press.take();
    if (!this.interceptClick(me, press)) this.press.replay(press);
  }

  private interceptClick(me: MouseEvent, press: ReturnType<PressHold['take']>): boolean {
    const raw = eventTarget(me);
    if (!raw || !(raw instanceof Element) || me.shiftKey) return false;
    const target = findFocusableAncestor(raw);
    if (isMimikElement(target)) return false;

    const now = Date.now();
    if (target === lastClickTarget && now - lastClickTime < REPEAT_CLICK_MS) return false;
    lastClickTarget = target;
    lastClickTime = now;

    if (isTextField(target)) {
      const atEvent = freezeRect(target);
      const switching = this.input.hasPendingOrActive && !this.input.isTracking(target);
      if (!this.input.isTracking(target)) {
        if (!switching) this.input.begin(target, atEvent);
        this.enqueue(async () => {
          if (switching) await this.input.finalize();
          if (!this.input.active) await this.input.start(target, atEvent);
        });
      }
      return false;
    }

    const navigating = isNavigatingClick(target);
    const task = this.capture('click', target, { x: me.clientX, y: me.clientY });

    if (!navigating && !shouldInterceptClick(target, me)) {
      this.enqueue(task);
      return false;
    }

    me.preventDefault();
    me.stopImmediatePropagation();
    const init = replayInit(me);
    this.enqueue(task, (result) => {
      const reaction = navigating ? null : watchPageReaction();
      this.press.replay(press);
      const allowDefault = replayClick(target, init);
      if (navigating && allowDefault) {
        followAnchorDefault(target, init);
        return;
      }
      if (!reaction) return;
      const stepId = result && typeof result === 'object' && 'stepId' in result ? String(result.stepId) : null;
      if (!stepId) return;
      reaction
        .then((reacted) => (reacted ? undefined : this.sink.markReplayUnconfirmed?.(stepId)))
        .catch((err) => logger.error('Could not flag an unconfirmed replay', err));
    });
    return true;
  }

  private onAuxClick(e: Event) {
    const raw = eventTarget(e);
    if (!raw || !(raw instanceof Element)) return;
    const target = findFocusableAncestor(raw);
    if (isMimikElement(target)) return;
    this.enqueue(this.capture('auxclick', target, { x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY }));
  }

  private onKeydown(e: Event) {
    const ke = e as KeyboardEvent;
    const resolved = eventTarget(ke);
    const target = resolved instanceof HTMLElement ? resolved : document.activeElement;
    if (!target || !(target instanceof HTMLElement) || isMimikElement(target)) return;

    if (this.input.hasPendingOrActive && (ke.key === 'Enter' || ke.key === 'Escape')) {
      void this.input.finalize(true);
      return;
    }

    if (isSensitiveField(target) || isTextField(target)) return;
    if (!this.recordKeys || !isRecordableKey(ke)) return;
    const held = { ctrl: ke.ctrlKey, alt: ke.altKey, shift: ke.shiftKey, meta: ke.metaKey };
    this.enqueue(this.capture(`keydown:${keyCombo(held, ke.key, MAC)}`, target));
  }

  private onInput(e: Event) {
    const target = eventTarget(e);
    if (!target || !(target instanceof HTMLElement)) return;
    if (
      !(
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target.isContentEditable
      )
    )
      return;

    if (target instanceof HTMLSelectElement) {
      this.enqueue(this.capture('input', target));
      return;
    }

    if (target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio')) return;
    if (!this.recordTyping) return;

    if (this.input.isTracking(target)) {
      this.input.update(target);
      return;
    }

    if (this.input.hasPendingOrActive) {
      this.enqueue(async () => {
        await this.input.finalize();
        await this.input.start(target);
        this.input.update(target);
      });
      return;
    }

    this.input.begin(target);
    this.input.update(target);
    this.enqueue(() => this.input.start(target));
  }

  private onFocusOut(e: Event) {
    if (!this.input.hasPendingOrActive) return;
    const related = (e as FocusEvent).relatedTarget;
    if (related instanceof HTMLElement && this.input.isTracking(related)) return;
    if (!document.hasFocus() || !this.input.target?.isConnected) {
      void this.input.finalize(true);
      return;
    }
    this.enqueue(() => this.input.finalize());
  }

  private onClipboard(e: Event) {
    const resolved = eventTarget(e);
    const target = resolved instanceof HTMLElement ? resolved : deepActiveElement();
    if (!target || !(target instanceof HTMLElement) || isEmbedElement(target) || isMimikElement(target)) return;
    this.enqueue(this.capture(e.type as 'copy' | 'paste' | 'cut', target));
  }

  private onPointerMove(e: Event) {
    const pe = e as PointerEvent;
    const raw = eventTarget(pe);
    if (isEmbedElement(raw)) {
      this.pointer = null;
      return;
    }
    this.pointer = { x: pe.clientX, y: pe.clientY };
  }

  captureTargetPriority(): number {
    const point = this.pointer;
    const atPoint = point ? document.elementFromPoint(point.x, point.y) : null;
    if (atPoint && !isEmbedElement(atPoint) && !isMimikElement(atPoint)) return 3;

    const active = deepActiveElement();
    if (isEmbedElement(active)) return 0;

    const hasSpecificActive = !!active && active !== document.body && active !== document.documentElement;
    if ((document.hasFocus() || hasSpecificActive) && active && !isMimikElement(active)) return 2;

    return this.isTopFrame ? 1 : 0;
  }

  captureNow() {
    const point = this.pointer ?? undefined;
    const atPoint = point ? document.elementFromPoint(point.x, point.y) : null;
    const usePoint = !!atPoint && !isEmbedElement(atPoint) && !isMimikElement(atPoint);
    const raw = usePoint ? atPoint : deepActiveElement();
    const target = raw && !isEmbedElement(raw) && !isMimikElement(raw) ? findFocusableAncestor(raw) : document.body;
    this.enqueue(this.capture('click', target, usePoint ? point : undefined));
  }

  flushImmediate(): void {
    void this.input.finalize(true);
  }

  private onPointerDown(e: Event) {
    this.ring.hide();
    const pe = e as PointerEvent;
    this.dragStartX = pe.pageX;
    this.dragStartY = pe.pageY;
    this.dragStartElement = eventTarget(pe);
  }

  private onPointerUp(e: Event) {
    const pe = e as PointerEvent;
    if (this.dragStartX == null || this.dragStartY == null || !this.dragStartElement) {
      this.dragStartX = this.dragStartY = null;
      this.dragStartElement = null;
      return;
    }

    const dx = Math.abs(pe.pageX - this.dragStartX);
    const dy = Math.abs(pe.pageY - this.dragStartY);

    if (dx >= DRAG_MIN_PX || dy >= DRAG_MIN_PX) {
      const target = findFocusableAncestor(this.dragStartElement);
      if (!isMimikElement(target) && !isEmbedElement(target)) this.enqueue(this.capture('drag', target));
    }

    this.dragStartX = this.dragStartY = null;
    this.dragStartElement = null;
  }

  private onDragEnd(e: Event) {
    const target = eventTarget(e);
    if (!target || isMimikElement(target) || isEmbedElement(target)) return;
    this.enqueue(this.capture('drag', findFocusableAncestor(target)));
  }

  stop(): Promise<void> {
    this.press.flush();
    browser.storage.local.onChanged.removeListener(this.onSettingsChanged);
    for (const [event, handler, opts] of this.listeners) {
      window.removeEventListener(event, handler, opts);
    }
    this.hovered = null;
    this.pointer = null;
    this.ring.dispose();
    this.queue.add(() => this.input.finalize());
    return this.queue.onIdle();
  }
}

export function startCapture(
  guideId: string,
  isTopFrame = true,
  sink: CaptureSink = extensionCaptureSink,
): CaptureHandle {
  const controller = new CaptureController(guideId, isTopFrame, sink);
  return {
    stop: () => controller.stop(),
    captureNow: () => controller.captureNow(),
    captureTargetPriority: () => controller.captureTargetPriority(),
    flushImmediate: () => controller.flushImmediate(),
  };
}
