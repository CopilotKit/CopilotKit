import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface PopupOffset {
  x: number;
  y: number;
}

export interface PopupRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

const MOBILE_MEDIA_QUERY = "(max-width: 767px)";

const INTERACTIVE_TARGET_SELECTOR =
  'button, a, input, textarea, select, [role="button"], [contenteditable="true"], [data-no-drag]';

/**
 * Clamps a drag offset so the popup remains reachable inside the viewport.
 * When the popup fits inside the viewport, all four edges stay within bounds.
 * When taller than the viewport, the top edge stays pinned at `0` so the header
 * drag handle and close button remain accessible.
 */
export function clampPopupOffset(
  offset: PopupOffset,
  baseRect: PopupRect,
  viewport: ViewportSize,
): PopupOffset {
  if (viewport.width <= 0 || viewport.height <= 0) {
    return offset;
  }

  const minLeft = Math.min(0, viewport.width - baseRect.width);
  const maxLeft = Math.max(0, viewport.width - baseRect.width);
  const clampedLeft = Math.min(
    Math.max(baseRect.left + offset.x, minLeft),
    maxLeft,
  );

  const maxTop = Math.max(0, viewport.height - baseRect.height);
  const clampedTop = Math.min(Math.max(baseRect.top + offset.y, 0), maxTop);

  return {
    x: clampedLeft - baseRect.left,
    y: clampedTop - baseRect.top,
  };
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  const element =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  if (!element) {
    return false;
  }
  return element.closest(INTERACTIVE_TARGET_SELECTOR) !== null;
}

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }

    const mql = window.matchMedia(MOBILE_MEDIA_QUERY);
    const update = () => setIsMobile(mql.matches);
    update();
    mql.addEventListener?.("change", update);
    return () => mql.removeEventListener?.("change", update);
  }, []);

  return isMobile;
}

interface ActiveDragSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startOffset: PopupOffset;
  baseRect: PopupRect;
  handleElement: HTMLElement;
  cleanup: () => void;
}

export interface UsePopupDragOptions {
  enabled: boolean;
  isOpen: boolean;
  wrapperRef: React.RefObject<HTMLDivElement | null>;
}

export interface UsePopupDragResult {
  isDraggable: boolean;
  isDragging: boolean;
  offset: PopupOffset;
  wrapperStyle: React.CSSProperties | undefined;
  handlePointerDown: React.PointerEventHandler<HTMLElement>;
}

const ZERO_OFFSET: PopupOffset = { x: 0, y: 0 };

/**
 * Manages pointer-driven dragging for the desktop popup shell, keeping the
 * popup clamped within the viewport on drag and on window resize.
 */
export function usePopupDrag({
  enabled,
  isOpen,
  wrapperRef,
}: UsePopupDragOptions): UsePopupDragResult {
  const isMobile = useIsMobileViewport();
  const isDraggable = enabled && !isMobile;

  const [offset, setOffset] = useState<PopupOffset>(ZERO_OFFSET);
  const [isDragging, setIsDragging] = useState(false);

  const offsetRef = useRef<PopupOffset>(ZERO_OFFSET);
  offsetRef.current = offset;

  const activeSessionRef = useRef<ActiveDragSession | null>(null);

  const stopActiveDrag = useCallback(() => {
    const session = activeSessionRef.current;
    if (!session) {
      return;
    }
    activeSessionRef.current = null;
    session.cleanup();
    try {
      if (session.handleElement.hasPointerCapture?.(session.pointerId)) {
        session.handleElement.releasePointerCapture(session.pointerId);
      }
    } catch {
      // Pointer capture may not be supported or may already be released.
    }
    setIsDragging(false);
  }, []);

  // Reset position when dragging is turned off.
  useEffect(() => {
    if (!enabled) {
      stopActiveDrag();
      setOffset((prev) => (prev.x === 0 && prev.y === 0 ? prev : ZERO_OFFSET));
    }
  }, [enabled, stopActiveDrag]);

  // Cancel any in-flight drag if the popup closes or enters mobile layout.
  useEffect(() => {
    if (!isOpen || isMobile) {
      stopActiveDrag();
    }
  }, [isOpen, isMobile, stopActiveDrag]);

  // Ensure window listeners are always torn down on unmount.
  useEffect(() => stopActiveDrag, [stopActiveDrag]);

  const clampToViewport = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const wrapper = wrapperRef.current;
    if (!wrapper) {
      return;
    }

    const rect = wrapper.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }

    const current = offsetRef.current;
    const baseRect: PopupRect = {
      left: rect.left - current.x,
      top: rect.top - current.y,
      width: rect.width,
      height: rect.height,
    };
    const clamped = clampPopupOffset(current, baseRect, {
      width: window.innerWidth,
      height: window.innerHeight,
    });

    if (clamped.x !== current.x || clamped.y !== current.y) {
      offsetRef.current = clamped;
      setOffset(clamped);
    }
  }, [wrapperRef]);

  // Keep a dragged popup inside the viewport on reopen and on window resize.
  useEffect(() => {
    if (
      !isDraggable ||
      !isOpen ||
      (offset.x === 0 && offset.y === 0) ||
      typeof window === "undefined"
    ) {
      return;
    }

    clampToViewport();
    window.addEventListener("resize", clampToViewport);
    return () => window.removeEventListener("resize", clampToViewport);
  }, [isDraggable, isOpen, offset.x, offset.y, clampToViewport]);

  const handlePointerDown = useCallback<React.PointerEventHandler<HTMLElement>>(
    (event) => {
      if (
        !isDraggable ||
        event.defaultPrevented ||
        (typeof event.button === "number" && event.button !== 0) ||
        !Number.isFinite(event.clientX) ||
        !Number.isFinite(event.clientY)
      ) {
        return;
      }

      if (isInteractiveTarget(event.target)) {
        return;
      }

      const wrapper = wrapperRef.current;
      if (!wrapper || typeof window === "undefined") {
        return;
      }

      stopActiveDrag();

      const rect = wrapper.getBoundingClientRect();
      const startOffset = offsetRef.current;
      const baseRect: PopupRect = {
        left: rect.left - startOffset.x,
        top: rect.top - startOffset.y,
        width: rect.width,
        height: rect.height,
      };

      const pointerId = event.pointerId;
      const startClientX = event.clientX;
      const startClientY = event.clientY;
      const handleElement = event.currentTarget;

      try {
        handleElement.setPointerCapture?.(pointerId);
      } catch {
        // Ignore in environments (e.g. jsdom) that do not support pointer capture.
      }

      const handlePointerMove = (moveEvent: PointerEvent) => {
        if (
          typeof pointerId === "number" &&
          typeof moveEvent.pointerId === "number" &&
          moveEvent.pointerId !== pointerId
        ) {
          return;
        }
        if (
          !Number.isFinite(moveEvent.clientX) ||
          !Number.isFinite(moveEvent.clientY)
        ) {
          return;
        }

        const candidate: PopupOffset = {
          x: startOffset.x + (moveEvent.clientX - startClientX),
          y: startOffset.y + (moveEvent.clientY - startClientY),
        };
        const clamped = clampPopupOffset(candidate, baseRect, {
          width: window.innerWidth,
          height: window.innerHeight,
        });

        const prev = offsetRef.current;
        if (clamped.x !== prev.x || clamped.y !== prev.y) {
          offsetRef.current = clamped;
          setOffset(clamped);
        }
      };

      const handlePointerEnd = (endEvent: PointerEvent) => {
        if (
          typeof pointerId === "number" &&
          typeof endEvent.pointerId === "number" &&
          endEvent.pointerId !== pointerId
        ) {
          return;
        }
        stopActiveDrag();
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerEnd);
      window.addEventListener("pointercancel", handlePointerEnd);

      activeSessionRef.current = {
        pointerId,
        startClientX,
        startClientY,
        startOffset,
        baseRect,
        handleElement,
        cleanup: () => {
          window.removeEventListener("pointermove", handlePointerMove);
          window.removeEventListener("pointerup", handlePointerEnd);
          window.removeEventListener("pointercancel", handlePointerEnd);
        },
      };

      setIsDragging(true);
    },
    [isDraggable, stopActiveDrag, wrapperRef],
  );

  const wrapperStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!isDraggable || (offset.x === 0 && offset.y === 0)) {
      return undefined;
    }
    return {
      transform: `translate3d(${offset.x}px, ${offset.y}px, 0)`,
    };
  }, [isDraggable, offset.x, offset.y]);

  return {
    isDraggable,
    isDragging,
    offset,
    wrapperStyle,
    handlePointerDown,
  };
}
