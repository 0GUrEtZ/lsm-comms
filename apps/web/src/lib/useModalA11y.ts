import { useEffect, useId, useRef, type RefObject } from "react";

const modalStack: string[] = [];

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(",");

function isElementVisible(el: HTMLElement): boolean {
  if (el.closest('[aria-hidden="true"], [inert]')) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") {
    return false;
  }
  return el.getClientRects().length > 0;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => !el.hasAttribute("disabled") && isElementVisible(el));
}

function pushModalToStack(id: string): void {
  const existingIndex = modalStack.indexOf(id);
  if (existingIndex !== -1) {
    modalStack.splice(existingIndex, 1);
  }
  modalStack.push(id);
}

function removeModalFromStack(id: string): void {
  const index = modalStack.indexOf(id);
  if (index !== -1) {
    modalStack.splice(index, 1);
  }
}

export function isTopmostModal(id: string): boolean {
  return modalStack.length > 0 && modalStack[modalStack.length - 1] === id;
}

export function getOpenModalCount(): number {
  return modalStack.length;
}

export interface UseModalA11yOptions {
  open: boolean;
  onClose: () => void;
  containerRef?: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  disabled?: boolean;
  trapFocus?: boolean;
  restoreFocus?: boolean;
  id?: string;
}

/**
 * Accessibility hook for modals/dialogs:
 * - Tracks open modals in a LIFO stack so Escape closes only the topmost modal.
 * - Traps Tab / Shift+Tab focus within `containerRef` while topmost.
 * - Restores focus to the previously focused element on close.
 */
export function useModalA11y({
  open,
  onClose,
  containerRef,
  initialFocusRef,
  disabled = false,
  trapFocus = true,
  restoreFocus = true,
  id,
}: UseModalA11yOptions): { modalId: string } {
  const generatedId = useId();
  const modalId = id ?? generatedId;

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const trapFocusRef = useRef(trapFocus);
  trapFocusRef.current = trapFocus;

  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;

  const containerRefLatest = useRef(containerRef);
  containerRefLatest.current = containerRef;

  const initialFocusRefLatest = useRef(initialFocusRef);
  initialFocusRefLatest.current = initialFocusRef;

  useEffect(() => {
    if (!open || typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const previousActiveElement =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    pushModalToStack(modalId);

    const rafId = window.requestAnimationFrame(() => {
      if (!isTopmostModal(modalId)) return;

      const preferred = initialFocusRefLatest.current?.current;
      if (preferred && isElementVisible(preferred)) {
        if (document.activeElement !== preferred) {
          preferred.focus({ preventScroll: true });
        }
        return;
      }

      const container = containerRefLatest.current?.current;
      if (!container) return;

      if (document.activeElement && container.contains(document.activeElement)) {
        return;
      }

      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0]!.focus({ preventScroll: true });
      } else {
        if (!container.hasAttribute("tabindex")) {
          container.setAttribute("tabindex", "-1");
        }
        container.focus({ preventScroll: true });
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal(modalId)) {
        return;
      }

      if (event.key === "Escape") {
        if (disabledRef.current || event.defaultPrevented) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === "Tab" && trapFocusRef.current && !event.defaultPrevented) {
        const container = containerRefLatest.current?.current;
        if (!container) return;

        const focusables = getFocusableElements(container);
        if (focusables.length === 0) {
          event.preventDefault();
          if (!container.hasAttribute("tabindex")) {
            container.setAttribute("tabindex", "-1");
          }
          container.focus({ preventScroll: true });
          return;
        }

        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

        if (!active || !container.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus({ preventScroll: true });
          return;
        }

        if (event.shiftKey) {
          if (active === first || active === container) {
            event.preventDefault();
            last.focus({ preventScroll: true });
          }
        } else if (active === last) {
          event.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", handleKeyDown);
      removeModalFromStack(modalId);

      if (
        restoreFocusRef.current &&
        previousActiveElement &&
        previousActiveElement.isConnected
      ) {
        const container = containerRefLatest.current?.current;
        const active = document.activeElement;
        const shouldRestore =
          !active ||
          active === document.body ||
          (container ? container.contains(active) : true);
        if (shouldRestore) {
          try {
            previousActiveElement.focus({ preventScroll: true });
          } catch {
            // Ignore focus restoration errors on detached/unfocusable nodes
          }
        }
      }
    };
  }, [open, modalId]);

  return { modalId };
}
