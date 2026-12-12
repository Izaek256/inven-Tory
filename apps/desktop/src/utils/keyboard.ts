/** Shared keyboard helpers for global shortcuts. */

/** True when a modal/dialog is open; shortcuts must not run then. */
export function isModalOpen(): boolean {
  return Boolean(
    document.querySelector(
      '[role="dialog"][aria-modal="true"], .it-modal-overlay, .modal-overlay, .it-modal',
    ),
  );
}

/** True while an IME composition is in progress. */
export function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

/** Focus the first usable primary control inside the main content. */
export function focusPrimaryField(): void {
  const main = document.getElementById('main-content');
  if (!main) return;
  const candidates = Array.from(
    main.querySelectorAll<HTMLElement>('[data-primary-focus], input, textarea, select'),
  );
  const target = candidates.find((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
  if (target) {
    target.focus();
    if (target instanceof HTMLInputElement) target.select();
  } else {
    main.focus();
  }
}
