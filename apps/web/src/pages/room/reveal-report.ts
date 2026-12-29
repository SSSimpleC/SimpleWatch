/** Opening a compact report must not put the last rows behind the fixed
 * voice dock. Scroll only the occluded distance, once, on explicit open. */
export function revealReport(panel: HTMLDetailsElement) {
  if (!panel.open) return;
  requestAnimationFrame(() => {
    const shell = panel.closest('.room-shell[data-immersive="false"]');
    if (
      !panel.isConnected ||
      !panel.open ||
      !shell ||
      !window.matchMedia("(max-width: 960px)").matches
    )
      return;
    const header = shell.querySelector(".room-header")?.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    const top = Math.max(header?.bottom ?? 0, 0) + 10;
    // The fixed phone tray now has two rows. In landscape the same
    // controls are on a separate rail; they don't cover this disclosure.
    let bottom = window.innerHeight;
    for (const el of shell.querySelectorAll(
      ".audience-panel :is(.voice-panel, .room-roster)",
    )) {
      const box = el.getBoundingClientRect();
      if (
        box.width > 0 &&
        box.height > 0 &&
        box.left < bounds.right &&
        box.right > bounds.left &&
        window.getComputedStyle(el).position === "fixed"
      )
        bottom = Math.min(bottom, box.top);
    }
    bottom -= 12;
    if (bottom <= top || bounds.top >= bottom || bounds.bottom <= top) return;
    // Do not jump back up to a summary the user already scrolled past.
    const offset = Math.max(
      0,
      Math.min(bounds.top - top, bounds.bottom - bottom),
    );
    if (Math.abs(offset) > 1)
      window.scrollBy({
        top: offset,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
  });
}
