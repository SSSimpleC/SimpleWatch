// A focused widget owns Space, even when focus is on a nested icon or the
// widget lives inside a shadow root. The dedicated PTT button handles its own
// keyboard events; the global shortcut must never double-trigger it.
const controls = [
  "a",
  "area",
  "button",
  "input",
  "label",
  "option",
  "select",
  "textarea",
  "summary",
  "dialog",
  "audio[controls]",
  "video[controls]",
  "[contenteditable]",
  "[tabindex]",
  "[aria-haspopup]",
  "[aria-activedescendant]",
  ...`alertdialog button checkbox combobox dialog grid gridcell link listbox
      menu menubar menuitem menuitemcheckbox menuitemradio option radio radiogroup
      scrollbar searchbox slider spinbutton switch tab tablist textbox toolbar tree
      treegrid treeitem`
    .split(/\s+/)
    .map((role) => `[role~="${role}"]`),
].join(",");

export function isUnmodifiedPress(event: KeyboardEvent): boolean {
  return !(
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.getModifierState("AltGraph")
  );
}

export function canStartGlobalPushToTalk(event: KeyboardEvent): boolean {
  if (
    event.code !== "Space" ||
    event.key !== " " ||
    !isUnmodifiedPress(event) ||
    document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])')
  )
    return false;

  return (
    event.target instanceof Element &&
    !event
      .composedPath()
      .some((node) => node instanceof Element && node.matches(controls))
  );
}
