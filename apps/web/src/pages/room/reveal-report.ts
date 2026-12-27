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
    const dock = shell.querySelector(".voice-panel")?.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    const top = (header?.bottom ?? 0) + 10;
    const bottom =
      (dock && dock.height > 0 ? dock.top : window.innerHeight) - 12;
    if (bottom <= top || bounds.top >= bottom || bounds.bottom <= top) return;
    const offset = Math.min(
      bounds.top - top,
      Math.max(0, bounds.bottom - bottom),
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
