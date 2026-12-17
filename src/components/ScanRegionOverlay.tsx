import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { ScanRegion } from '../types/study';
import { clampScanRegion } from '../services/vision/scanGeometry';

interface ScanRegionOverlayProps {
  region: ScanRegion;
  onChange: (next: ScanRegion) => void;
  videoWidth: number;
  videoHeight: number;
  containerRef: React.RefObject<HTMLDivElement | null>;
  hintText: string;
}

type DragMode = 'move' | 'nw' | 'ne' | 'sw' | 'se';

interface VideoBoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Computes the actual rendered video rectangle inside an object-contain container
 * so the scan box maps accurately to video pixels without stretching or offset errors.
 */
function computeContainedVideoRect(
  containerW: number,
  containerH: number,
  videoW: number,
  videoH: number
): VideoBoxRect {
  if (containerW <= 0 || containerH <= 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  if (videoW <= 0 || videoH <= 0) {
    return { left: 0, top: 0, width: containerW, height: containerH };
  }
  const containerAspect = containerW / containerH;
  const videoAspect = videoW / videoH;
  if (videoAspect > containerAspect) {
    const width = containerW;
    const height = containerW / videoAspect;
    return { left: 0, top: (containerH - height) / 2, width, height };
  }
  const height = containerH;
  const width = containerH * videoAspect;
  return { left: (containerW - width) / 2, top: 0, width, height };
}

export function ScanRegionOverlay({
  region,
  onChange,
  videoWidth,
  videoHeight,
  containerRef,
  hintText,
}: ScanRegionOverlayProps) {
  const [boxRect, setBoxRect] = useState<VideoBoxRect>({ left: 0, top: 0, width: 0, height: 0 });
  const dragRef = useRef<{
    mode: DragMode;
    startX: number;
    startY: number;
    startRegion: ScanRegion;
  } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const update = () => {
      setBoxRect(
        computeContainedVideoRect(el.clientWidth, el.clientHeight, videoWidth, videoHeight)
      );
    };

    update();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    ro?.observe(el);
    window.addEventListener('resize', update);

    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [containerRef, videoWidth, videoHeight]);

  if (boxRect.width <= 0 || boxRect.height <= 0) {
    return null;
  }

  const startDrag = (mode: DragMode, e: PointerEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    dragRef.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      startRegion: region,
    };
  };

  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    e.preventDefault();

    const dx = (e.clientX - drag.startX) / Math.max(1, boxRect.width);
    const dy = (e.clientY - drag.startY) / Math.max(1, boxRect.height);
    const s = drag.startRegion;
    const minW = 0.28;
    const minH = 0.22;

    let next: ScanRegion = s;

    if (drag.mode === 'move') {
      next = {
        x: Math.max(0, Math.min(1 - s.width, s.x + dx)),
        y: Math.max(0, Math.min(1 - s.height, s.y + dy)),
        width: s.width,
        height: s.height,
      };
    } else if (drag.mode === 'nw') {
      const right = s.x + s.width;
      const bottom = s.y + s.height;
      const nx = Math.max(0, Math.min(right - minW, s.x + dx));
      const ny = Math.max(0, Math.min(bottom - minH, s.y + dy));
      next = { x: nx, y: ny, width: right - nx, height: bottom - ny };
    } else if (drag.mode === 'ne') {
      const bottom = s.y + s.height;
      const ny = Math.max(0, Math.min(bottom - minH, s.y + dy));
      const nw = Math.max(minW, Math.min(1 - s.x, s.width + dx));
      next = { x: s.x, y: ny, width: nw, height: bottom - ny };
    } else if (drag.mode === 'sw') {
      const right = s.x + s.width;
      const nx = Math.max(0, Math.min(right - minW, s.x + dx));
      const nh = Math.max(minH, Math.min(1 - s.y, s.height + dy));
      next = { x: nx, y: s.y, width: right - nx, height: nh };
    } else if (drag.mode === 'se') {
      const nw = Math.max(minW, Math.min(1 - s.x, s.width + dx));
      const nh = Math.max(minH, Math.min(1 - s.y, s.height + dy));
      next = { x: s.x, y: s.y, width: nw, height: nh };
    }

    onChange(clampScanRegion(next));
  };

  const endDrag = (e: PointerEvent<HTMLElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.05 : 0.02;
    let next: ScanRegion | null = null;
    if (e.key === 'ArrowLeft') {
      next = { ...region, x: region.x - step };
    } else if (e.key === 'ArrowRight') {
      next = { ...region, x: region.x + step };
    } else if (e.key === 'ArrowUp') {
      next = { ...region, y: region.y - step };
    } else if (e.key === 'ArrowDown') {
      next = { ...region, y: region.y + step };
    }
    if (next) {
      e.preventDefault();
      onChange(clampScanRegion(next));
    }
  };

  return (
    <div
      className="absolute overflow-hidden pointer-events-none"
      style={{
        left: `${boxRect.left}px`,
        top: `${boxRect.top}px`,
        width: `${boxRect.width}px`,
        height: `${boxRect.height}px`,
      }}
    >
      {/* Draggable Scan Frame */}
      <div
        role="region"
        tabIndex={0}
        aria-label="Adjustable document scan region. Drag or use arrow keys to move; drag corners to resize."
        onKeyDown={handleKeyDown}
        onPointerDown={(e) => startDrag('move', e)}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="pointer-events-auto absolute border border-white/80 rounded-lg cursor-move touch-none focus:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB]"
        style={{
          left: `${region.x * 100}%`,
          top: `${region.y * 100}%`,
          width: `${region.width * 100}%`,
          height: `${region.height * 100}%`,
          boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.42)',
        }}
      >
        {/* Corner Resize Handles with >=44px touch targets */}
        <button
          type="button"
          aria-label="Resize scan region top-left corner"
          onPointerDown={(e) => startDrag('nw', e)}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className="absolute -top-3 -left-3 w-11 h-11 flex items-center justify-center cursor-nwse-resize touch-none"
        >
          <span className="w-5 h-5 border-t-[3px] border-l-[3px] border-[#6D5DFB] rounded-tl-md bg-white/10" />
        </button>

        <button
          type="button"
          aria-label="Resize scan region top-right corner"
          onPointerDown={(e) => startDrag('ne', e)}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className="absolute -top-3 -right-3 w-11 h-11 flex items-center justify-center cursor-nesw-resize touch-none"
        >
          <span className="w-5 h-5 border-t-[3px] border-r-[3px] border-[#6D5DFB] rounded-tr-md bg-white/10" />
        </button>

        <button
          type="button"
          aria-label="Resize scan region bottom-left corner"
          onPointerDown={(e) => startDrag('sw', e)}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className="absolute -bottom-3 -left-3 w-11 h-11 flex items-center justify-center cursor-nesw-resize touch-none"
        >
          <span className="w-5 h-5 border-b-[3px] border-l-[3px] border-[#6D5DFB] rounded-bl-md bg-white/10" />
        </button>

        <button
          type="button"
          aria-label="Resize scan region bottom-right corner"
          onPointerDown={(e) => startDrag('se', e)}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className="absolute -bottom-3 -right-3 w-11 h-11 flex items-center justify-center cursor-nwse-resize touch-none"
        >
          <span className="w-5 h-5 border-b-[3px] border-r-[3px] border-[#6D5DFB] rounded-br-md bg-white/10" />
        </button>

        {/* Subtle status scrim strictly at bottom edge inside crop box */}
        <div className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 max-w-[92%] truncate px-2.5 py-1 rounded-md bg-black/75 text-white text-[11px] font-medium">
          {hintText}
        </div>
      </div>
    </div>
  );
}
