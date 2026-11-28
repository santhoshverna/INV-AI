import Popover from "sap/m/Popover";
import Button from "sap/m/Button";
import Text from "sap/m/Text";
import Toolbar from "sap/m/Toolbar";
import ToolbarSpacer from "sap/m/ToolbarSpacer";
import VBox from "sap/m/VBox";
import { ButtonType, PlacementType } from "sap/m/library";

/**
 * Guided product tour built from plain UI5 controls (sap.m.Popover) - the
 * React-Joyride pattern without a third-party library, so it follows the
 * Horizon theme (dark/light), keyboard handling and screen-reader support of
 * the rest of the app.
 *
 * A step points at a CSS selector. Steps whose element isn't rendered (e.g.
 * a button the current role doesn't have) are skipped automatically. A
 * spotlight blurs and dims everything except the target.
 */

export interface TourStep {
  /** CSS selector of the element to highlight; the first visible match wins. */
  selector: string;
  title: string;
  text: string;
  placement?: PlacementType;
  /** Runs before the step is shown, e.g. to switch a tab so the target exists. */
  before?: () => void | Promise<void>;
}

export interface TourTexts {
  back: string;
  next: string;
  done: string;
  skip: string;
  /** "{0} of {1}" */
  counter: (current: number, total: number) => string;
}

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function visibleElement(selector: string): HTMLElement | null {
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden") return el;
  }
  return null;
}

export default class Tour {
  private readonly texts: TourTexts;
  private steps: TourStep[] = [];
  private index = -1;
  private target: HTMLElement | null = null;
  private popover: Popover | null = null;
  private body!: Text;
  private counter!: Text;
  private backBtn!: Button;
  private nextBtn!: Button;
  private spotlight: HTMLDivElement | null = null;
  /** Resolves the close we triggered ourselves (moving to another step), so it isn't taken as "skip". */
  private closing: (() => void) | null = null;
  /** True while a step change is in progress (scrolling, re-opening): further clicks are ignored. */
  private busy = false;
  private onEnd: (() => void) | null = null;
  private readonly reposition = () => requestAnimationFrame(() => this.placeSpotlight());

  constructor(texts: TourTexts) {
    this.texts = texts;
  }

  public isRunning(): boolean {
    return this.index >= 0;
  }

  public async start(steps: TourStep[], onEnd?: () => void): Promise<void> {
    if (this.isRunning()) this.end();
    // A previous tour's popover may still be animating closed.
    if (this.popover?.isOpen()) await this.closeForMove();
    this.steps = steps;
    this.onEnd = onEnd ?? null;
    this.ensurePopover();
    this.ensureSpotlight();
    window.addEventListener("resize", this.reposition);
    document.addEventListener("scroll", this.reposition, true);
    await this.go(0, 1);
  }

  public end(): void {
    if (this.index < 0) return;
    this.index = -1;
    this.target = null;
    window.removeEventListener("resize", this.reposition);
    document.removeEventListener("scroll", this.reposition, true);
    // index is already -1, so the popover's afterClose won't re-enter end().
    this.popover?.close();
    this.spotlight?.remove();
    this.spotlight = null;
    const cb = this.onEnd;
    this.onEnd = null;
    cb?.();
  }

  /** Shows step `i`, skipping (in `direction`) any step whose target isn't on screen. */
  private async go(i: number, direction: 1 | -1): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.goNow(i, direction);
    } finally {
      this.busy = false;
    }
  }

  private async goNow(i: number, direction: 1 | -1): Promise<void> {
    for (let k = i; k >= 0 && k < this.steps.length; k += direction) {
      const step = this.steps[k];
      await step.before?.();
      await nextFrame();
      let el = visibleElement(step.selector);
      if (!el) {
        // Content may render a moment after a `before` hook switched panes.
        await wait(250);
        el = visibleElement(step.selector);
      }
      if (!el) continue;
      this.index = k;
      await this.show(step, el);
      return;
    }
    // Ran off either end: nothing left to show.
    this.end();
  }

  private async show(step: TourStep, el: HTMLElement): Promise<void> {
    this.target = el;
    const rect = el.getBoundingClientRect();
    if (rect.top < 60 || rect.bottom > window.innerHeight - 40) {
      el.scrollIntoView({ block: rect.height > window.innerHeight * 0.6 ? "start" : "center", behavior: "smooth" });
      await wait(350);
    }
    this.placeSpotlight();

    const pos = this.visiblePosition();
    const popover = this.popover!;
    popover.setTitle(step.title);
    popover.setPlacement(step.placement ?? PlacementType.Auto);
    this.body.setText(step.text);
    this.counter.setText(this.texts.counter(pos.current, pos.total));
    this.backBtn.setEnabled(pos.current > 1);
    this.nextBtn.setText(pos.current === pos.total ? this.texts.done : this.texts.next);

    if (popover.isOpen()) await this.closeForMove();
    popover.openBy(el, false);
    await nextFrame();
    // Keep the spotlight just under the popover in UI5's popup z-order.
    const z = Number((popover.getDomRef() as HTMLElement | null)?.style.zIndex || 0);
    if (this.spotlight && z) this.spotlight.style.zIndex = String(z - 1);
  }

  /** Position among the steps that are actually showable right now (for "2 of 5"). */
  private visiblePosition(): { current: number; total: number } {
    let total = 0;
    let current = 0;
    this.steps.forEach((s, i) => {
      const showable = i === this.index || Boolean(document.querySelector(s.selector)) || Boolean(s.before);
      if (!showable) return;
      total++;
      if (i <= this.index) current = total;
    });
    return { current, total: Math.max(total, current) };
  }

  /**
   * The spotlight is four blurred, dimmed panels around the target plus a ring
   * on it: backdrop-filter can't cut a hole into a single overlay, so the
   * target stays sharp only if nothing is drawn over it.
   */
  private placeSpotlight(): void {
    if (!this.spotlight || !this.target) return;
    const r = this.target.getBoundingClientRect();
    const pad = 6;
    const top = Math.max(0, r.top - pad);
    const left = Math.max(0, r.left - pad);
    const right = Math.min(window.innerWidth, r.right + pad);
    const bottom = Math.min(window.innerHeight, r.bottom + pad);
    const [north, south, west, east, ring] = Array.from(this.spotlight.children) as HTMLElement[];
    const set = (el: HTMLElement, t: number, l: number, w: number, h: number) =>
      Object.assign(el.style, { top: `${t}px`, left: `${l}px`, width: `${Math.max(0, w)}px`, height: `${Math.max(0, h)}px` });
    set(north, 0, 0, window.innerWidth, top);
    set(south, bottom, 0, window.innerWidth, window.innerHeight - bottom);
    set(west, top, 0, left, bottom - top);
    set(east, top, right, window.innerWidth - right, bottom - top);
    set(ring, top, left, right - left, bottom - top);
  }

  private ensureSpotlight(): void {
    if (this.spotlight) return;
    const root = document.createElement("div");
    root.className = "aiTourSpotlight";
    for (let i = 0; i < 4; i++) {
      const pane = document.createElement("div");
      pane.className = "aiTourShade";
      root.appendChild(pane);
    }
    const ring = document.createElement("div");
    ring.className = "aiTourRing";
    root.appendChild(ring);
    document.body.appendChild(root);
    this.spotlight = root;
  }

  private ensurePopover(): void {
    if (this.popover) return;
    this.body = new Text({ text: "" }).addStyleClass("aiTourText");
    this.counter = new Text({ text: "" }).addStyleClass("aiTourCounter");
    this.backBtn = new Button({ text: this.texts.back, type: ButtonType.Transparent, press: () => void this.go(this.index - 1, -1) });
    this.nextBtn = new Button({
      text: this.texts.next,
      type: ButtonType.Emphasized,
      press: () => {
        if (this.busy) return;
        if (this.isLast()) this.end();
        else void this.go(this.index + 1, 1);
      },
    });
    this.popover = new Popover({
      title: "",
      contentWidth: "21rem",
      placement: PlacementType.Auto,
      modal: false,
      showArrow: true,
      content: [new VBox({ items: [this.body] }).addStyleClass("aiTourBody")],
      footer: new Toolbar({
        content: [
          this.counter,
          new ToolbarSpacer(),
          new Button({ text: this.texts.skip, type: ButtonType.Transparent, press: () => this.end() }),
          this.backBtn,
          this.nextBtn,
        ],
      }),
      // Clicking elsewhere / Escape closes the popover: treat that as "skip".
      afterClose: () => {
        if (this.closing) {
          const done = this.closing;
          this.closing = null;
          done();
          return;
        }
        this.end();
      },
    }).addStyleClass("aiTourPopover");
  }

  /** Popover.close() animates; wait for afterClose before reopening on the next target. */
  private closeForMove(): Promise<void> {
    return new Promise((resolve) => {
      this.closing = resolve;
      this.popover!.close();
    });
  }

  private isLast(): boolean {
    for (let k = this.index + 1; k < this.steps.length; k++) {
      if (this.steps[k].before || visibleElement(this.steps[k].selector)) return false;
    }
    return true;
  }
}
