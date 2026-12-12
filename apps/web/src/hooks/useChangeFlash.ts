/**
 * useChangeFlash — briefly flashes a CSS class on a value when it changes.
 *
 * Returns a ref to attach to the element and a boolean `flashing` state.
 * Respects prefers-reduced-motion by not flashing when the user prefers it.
 *
 * Usage:
 *   const { flashing } = useChangeFlash(value);
 *   <span className={flashing ? 'tile-flash' : ''}>{value}</span>
 */
import { useEffect, useRef, useState } from 'react';

const FLASH_DURATION_MS = 600;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function useChangeFlash<T>(value: T, skipFirst = true): { flashing: boolean } {
  const [flashing, setFlashing] = useState(false);
  const prevRef = useRef<T>(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isFirstRef = useRef(true);

  useEffect(() => {
    if (isFirstRef.current) {
      isFirstRef.current = false;
      prevRef.current = value;
      return;
    }
    if (value === prevRef.current) return;
    prevRef.current = value;

    if (skipFirst || prefersReducedMotion()) return;

    if (timerRef.current) clearTimeout(timerRef.current);
    setFlashing(true);
    timerRef.current = setTimeout(() => setFlashing(false), FLASH_DURATION_MS);

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [value, skipFirst]);

  return { flashing };
}
