/**
 * Follow an individual control without making its popover part of the
 * scrolling roster. Narrow screens keep their original in-flow surfaces.
 */
export function followStripControl(anchor: HTMLElement, panel: HTMLElement) {
  const rail = anchor.closest<HTMLElement>(".audience-panel");
  if (!rail) return;
  const roster = anchor.closest<HTMLElement>(".seat-list");
  function place() {
    const strip = anchor.closest<HTMLElement>(".company-strip");
    const parent = panel.offsetParent;
    if (
      !strip ||
      !parent ||
      window.getComputedStyle(panel).position !== "absolute"
    )
      return;
    const trigger = anchor.getBoundingClientRect();
    const height = panel.offsetHeight;
    const center = trigger.top + trigger.height / 2;
    const header = strip
      .closest(".room-shell")
      ?.querySelector(".room-header")
      ?.getBoundingClientRect();
    const top = Math.max(12, (header?.bottom ?? 0) + 12);
    const bottom = window.innerHeight - 12;
    const y = Math.max(top, Math.min(center - height / 2, bottom - height));
    panel.style.setProperty(
      "--flyout-y",
      y - parent.getBoundingClientRect().top - parent.clientTop + "px",
    );
    panel.style.setProperty(
      "--tip-y",
      Math.max(16, Math.min(height - 16, center - y)) + "px",
    );
  }
  place();
  // The rail moves with the sticky header, and can grow when a viewer
  // joins or the Host enables push to talk. Observe only while open.
  const observer =
    typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
  observer?.observe(rail);
  observer?.observe(panel);
  if (roster) observer?.observe(roster);
  window.addEventListener("resize", place);
  window.addEventListener("scroll", place, true);
  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", place);
    window.removeEventListener("scroll", place, true);
  };
}
