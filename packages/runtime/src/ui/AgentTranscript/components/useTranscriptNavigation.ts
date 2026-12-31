import { useEffect, useMemo, type RefObject } from 'react';
import type { VListHandle } from 'virtua';

// Virtua 0.51.3's imperative jumps can re-aim on every resize, even after
// manual input. A smooth replacement can itself wait for unmeasured rows.
// Use the list's geometry, but own and cancel every deferred scroll write.
export function useTranscriptNavigation(
  listRef: RefObject<VListHandle | null>,
  containerRef: RefObject<HTMLDivElement | null>,
  lastOffset: RefObject<number>,
  sessionId: string,
) {
  const navigation = useMemo(() => {
    let frame: number | undefined;
    let highlight: ReturnType<typeof setTimeout> | undefined;
    const scroller = () => containerRef.current?.querySelector<HTMLElement>('.rich-transcript-vlist');
    const positionList = (el: HTMLElement, top: number) => {
      el.scrollTop = top;
      // A jump can clamp to the end. Its queued scroll event must not
      // resume following and cancel the card alignment or highlight.
      lastOffset.current = el.scrollTop;
    };
    const cancel = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (highlight !== undefined) clearTimeout(highlight);
      frame = undefined;
      highlight = undefined;
    };
    return {
      cancel,
      scrollToIndex(index: number, { align }: { align: 'start' | 'center' }) {
        cancel();
        const el = scroller();
        if (!el) return;
        // Allow the target row to mount and settle, then relinquish control
        // even if unrelated rows continue to stream.
        let remaining = 6;
        const position = () => {
          frame = undefined;
          const list = listRef.current;
          if (!list || el !== scroller()) return;
          // A grouped row can disappear between frames. Virtua's raw geometry
          // getters do not clamp indices like its imperative API does.
          const row = Math.max(0, Math.min(index, list.findItemIndex(list.scrollSize)));
          const offset = list.getItemOffset(row);
          const top = align === 'center' ? offset + (list.getItemSize(row) - list.viewportSize) / 2 : offset;
          if (!Number.isFinite(top)) return;
          if (Math.abs(el.scrollTop - top) > 1) positionList(el, top);
          if (--remaining > 0) frame = requestAnimationFrame(position);
        };
        position();
      },
      scrollBy(delta: number) {
        cancel();
        const el = scroller();
        if (el) positionList(el, el.scrollTop + delta);
      },
      afterJump(callback: () => void) {
        highlight = setTimeout(callback, 100);
      },
    };
  }, [listRef, containerRef, lastOffset, sessionId]);
  useEffect(() => navigation.cancel, [navigation]);
  return navigation;
}
