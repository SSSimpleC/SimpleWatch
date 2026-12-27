// All same-origin pages carry the same non-personal marker. Never reveal
// room membership, the account or even the URL to an unrelated capturing site.
export function markPrivateTab(): boolean {
  try {
    if (typeof window === "undefined" || window.top !== window) return false;
    const devices = navigator.mediaDevices as
      | (MediaDevices & {
          setCaptureHandleConfig?(config: {
            handle: string;
            permittedOrigins: string[];
            exposeOrigin: boolean;
          }): void;
        })
      | undefined;
    if (!devices?.setCaptureHandleConfig) return false;
    devices.setCaptureHandleConfig({
      handle: "simplewatch-room",
      permittedOrigins: [location.origin],
      exposeOrigin: false,
    });
    return true;
  } catch {
    return false;
  }
}

export const privateTabMarked = markPrivateTab();
