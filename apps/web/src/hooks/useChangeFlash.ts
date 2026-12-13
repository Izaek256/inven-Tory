/**
 * Flash effect for changed cells in response to live events.
 *
 * Respects prefers-reduced-motion.
 */

import { useEffect, useRef, useState } from 'react';

export interface ChangeFlash<T> {
  id: T;
  timestamp: number;
}

/** Track changes and provide a flash class for recent changes. */
export function useChangeFlash<T>(
  changes: ChangeFlash<T>[],
  flashDuration = 1000,
): (id: T) => string {
  const [flashingIds, setFlashingIds] = useState<Set<T>>(new Set());
  const timeoutsRef = useRef<Map<T, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    const now = Date.now();
    const newFlashing = new Set<T>();

    for (const change of changes) {
      if (now - change.timestamp < flashDuration) {
        newFlashing.add(change.id);
      }
    }

    // Capture the stable Map once so the cleanup closure never reads a ref.
    const timeouts = timeoutsRef.current;

    // Clear old timeouts
    for (const id of flashingIds) {
      if (!newFlashing.has(id)) {
        const timeout = timeouts.get(id);
        if (timeout) {
          clearTimeout(timeout);
          timeouts.delete(id);
        }
      }
    }

    // Set new timeouts
    for (const id of newFlashing) {
      if (!flashingIds.has(id)) {
        const timeout = setTimeout(
          () => {
            setFlashingIds((prev) => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
            timeouts.delete(id);
          },
          flashDuration - (now - changes.find((c) => c.id === id)!.timestamp),
        );
        timeouts.set(id, timeout);
      }
    }

    setFlashingIds(newFlashing);

    return (): void => {
      for (const timeout of timeouts.values()) {
        clearTimeout(timeout);
      }
      timeouts.clear();
    };
  }, [changes, flashDuration, flashingIds]);

  // Check for reduced motion preference
  const prefersReducedMotion = useRef(
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  ).current;

  if (prefersReducedMotion) {
    return () => '';
  }

  return (id: T) => (flashingIds.has(id) ? 'flash-changed' : '');
}
