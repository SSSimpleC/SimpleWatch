import { describe, it, expect, vi } from "vitest";
import { MicrophoneRate } from "../src/voice/microphone-rate.js";

function sender() {
  let rate = 128_000;
  const write = vi.fn((p: RTCRtpSendParameters) => {
    rate = p.encodings[0]!.maxBitrate!;
    return Promise.resolve();
  });
  const rtc = {
    getParameters: () => ({
      encodings: [{ maxBitrate: rate, active: true, priority: "high" }],
    }),
    setParameters: write,
  } as unknown as RTCRtpSender;
  return { rtc, write };
}
async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
describe("voice share bitrate budget", () => {
  it("changes only the active uplink ceiling, coalesces overlapping changes and respects 96k fallback", async () => {
    const a = sender();
    const rate = new MicrophoneRate(128);
    rate.update(a.rtc, false);
    expect(a.write).not.toHaveBeenCalled();
    rate.update(a.rtc, true);
    rate.update(a.rtc, true);
    await settle();
    expect(rate.kbps).toBe(80);
    expect(a.write).toHaveBeenLastCalledWith({
      encodings: [{ maxBitrate: 80_000, active: true, priority: "high" }],
    });
    rate.update(a.rtc, false);
    await settle();
    expect(rate.kbps).toBe(128);
    const fallback = new MicrophoneRate(96);
    fallback.update(a.rtc, true);
    expect(fallback.kbps).toBe(96);
    expect(a.write).toHaveBeenCalledTimes(2);
  });
  it("the last intent wins while setParameters is pending, with no parallel writes", async () => {
    const a = sender();
    const rate = new MicrophoneRate(128);
    rate.update(a.rtc, true);
    rate.update(a.rtc, false);
    expect(a.write).toHaveBeenCalledTimes(1);
    await settle();
    expect(a.write).toHaveBeenCalledTimes(2);
    expect(rate.kbps).toBe(128);
  });
  it("backs off on competing negotiations and does not spin if the browser ignores updates", async () => {
    const a = sender();
    a.write
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce(undefined);
    const rate = new MicrophoneRate(128);
    rate.update(a.rtc, true);
    await settle();
    expect(a.write).toHaveBeenCalledTimes(1);
    rate.update(a.rtc, true, true);
    await settle();
    expect(rate.kbps).toBe(96);
    rate.update(a.rtc, false, true);
    expect(a.write).toHaveBeenCalledTimes(3);
  });
  it("does not pin 96 when the second failure belongs to a share that has already ended", async () => {
    const a = sender();
    let reject!: () => void;
    a.write.mockRejectedValueOnce(new Error("busy")).mockImplementationOnce(
      () =>
        new Promise<void>((_, fail) => {
          reject = () => fail(new Error("stale"));
        }),
    );
    const rate = new MicrophoneRate(128);
    rate.update(a.rtc, true);
    await settle();
    rate.update(a.rtc, true, true);
    rate.update(a.rtc, false);
    reject();
    await settle();
    expect(rate.kbps).toBe(128);
    rate.update(a.rtc, true);
    await settle();
    expect(rate.kbps).toBe(80);
  });

  it("ignores retired results, tracks a new sender and never touches a disposed mic", async () => {
    const a = sender(),
      b = sender();
    const rate = new MicrophoneRate(128);
    rate.update(a.rtc, true);
    rate.update(b.rtc, true);
    await settle();
    expect(b.write).toHaveBeenCalledTimes(1);
    expect(rate.kbps).toBe(80);
    rate.update(b.rtc, false);
    rate.update(b.rtc, true);
    rate.dispose();
    await settle();
    expect(b.write).toHaveBeenCalledTimes(2);
  });
});
