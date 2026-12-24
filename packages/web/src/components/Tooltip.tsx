import {
  cloneElement,
  useEffect,
  useRef,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
} from "react";

let tooltipEl: HTMLDivElement | null = null;
let activeAnchor: HTMLElement | null = null;
let globalListenersAttached = false;

function ensureTooltipEl(): HTMLDivElement | null {
  if (typeof document === "undefined") return null;
  if (!tooltipEl) {
    const el = document.createElement("div");
    el.className = "popover-tooltip";
    el.setAttribute("popover", "manual");
    el.setAttribute("role", "tooltip");
    document.body.appendChild(el);
    tooltipEl = el;
  }
  if (!globalListenersAttached && typeof window !== "undefined") {
    globalListenersAttached = true;
    window.addEventListener(
      "keydown",
      (event: KeyboardEvent) => {
        if (
          !activeAnchor ||
          event.key !== "Escape" ||
          event.isComposing ||
          event.keyCode === 229
        ) {
          return;
        }
        hidePopoverTooltip();
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );
    window.addEventListener("scroll", hidePopoverTooltip, true);
    window.addEventListener("resize", hidePopoverTooltip);
  }
  return tooltipEl;
}

function positionTooltip(anchor: HTMLElement, tip: HTMLDivElement): void {
  const anchorRect = anchor.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  const margin = 8;

  let top = anchorRect.top - tipRect.height - margin;
  if (top < margin) {
    top = anchorRect.bottom + margin;
  }
  if (top + tipRect.height > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - tipRect.height - margin);
  }

  let left = anchorRect.left + (anchorRect.width - tipRect.width) / 2;
  left = Math.max(margin, Math.min(left, window.innerWidth - tipRect.width - margin));

  tip.style.top = `${Math.round(top)}px`;
  tip.style.left = `${Math.round(left)}px`;
}

export function showPopoverTooltip(anchor: HTMLElement, text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  const tip = ensureTooltipEl();
  if (!tip) return;

  tip.textContent = trimmed;
  activeAnchor = anchor;

  try {
    if (typeof tip.showPopover === "function") {
      if (!tip.matches(":popover-open")) {
        tip.showPopover();
      }
    } else {
      tip.dataset.open = "true";
    }
  } catch {
    tip.dataset.open = "true";
  }

  positionTooltip(anchor, tip);
}

export function hidePopoverTooltip(): void {
  if (!tooltipEl || !activeAnchor) return;
  activeAnchor = null;
  try {
    if (typeof tooltipEl.hidePopover === "function") {
      if (tooltipEl.matches(":popover-open")) {
        tooltipEl.hidePopover();
      }
    }
  } catch {
    // Ignore environments without Popover API
  }
  delete tooltipEl.dataset.open;
}

interface TooltipChildProps {
  onMouseEnter?: (event: MouseEvent<HTMLElement>) => void;
  onMouseLeave?: (event: MouseEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
  onBlur?: (event: FocusEvent<HTMLElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
}

export interface TooltipProps {
  label: string;
  children: ReactElement<TooltipChildProps>;
}

export function Tooltip({ label, children }: TooltipProps) {
  const anchorRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const anchor = anchorRef.current;
    if (anchor && activeAnchor === anchor && tooltipEl) {
      const trimmed = label.trim();
      if (!trimmed) {
        hidePopoverTooltip();
      } else {
        tooltipEl.textContent = trimmed;
        positionTooltip(anchor, tooltipEl);
      }
    }
  }, [label]);

  useEffect(() => {
    return () => {
      if (anchorRef.current && activeAnchor === anchorRef.current) {
        hidePopoverTooltip();
      }
    };
  }, []);

  const childProps = children.props;

  return cloneElement(children, {
    onMouseEnter: (event: MouseEvent<HTMLElement>) => {
      anchorRef.current = event.currentTarget;
      showPopoverTooltip(event.currentTarget, label);
      childProps.onMouseEnter?.(event);
    },
    onMouseLeave: (event: MouseEvent<HTMLElement>) => {
      if (activeAnchor === event.currentTarget) {
        hidePopoverTooltip();
      }
      childProps.onMouseLeave?.(event);
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      anchorRef.current = event.currentTarget;
      showPopoverTooltip(event.currentTarget, label);
      childProps.onFocus?.(event);
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (activeAnchor === event.currentTarget) {
        hidePopoverTooltip();
      }
      childProps.onBlur?.(event);
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (activeAnchor === event.currentTarget) {
        hidePopoverTooltip();
      }
      childProps.onPointerDown?.(event);
    },
  });
}
