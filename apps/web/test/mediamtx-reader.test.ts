import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

type Reader = { close(): void; getPeerConnection(): FakePeer | null };
type ReaderConstructor = new (options: {
  url: string;
  token: string;
  autoRetry: boolean;
  requireH265: boolean;
  onTrack: (event: unknown) => void;
  onError: (error: string) => void;
}) => Reader;

const offer = [
  "v=0",
  "a=ice-ufrag:offer",
  "a=ice-pwd:password",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "a=rtpmap:96 H264/90000",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "a=rtpmap:111 opus/48000/2",
  // Unrelated payloads must not receive the Opus stereo preference.
  "a=rtpmap:100 pcma/8000/2",
  "a=rtpmap:101 multiopus/48000/6",
  "a=rtpmap:102 L16/48000/2",
  "",
].join("\r\n");

class FakePeer {
  public connectionState = "connected";
  public ontrack: ((event: unknown) => void) | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public onicecandidate: ((event: unknown) => void) | null = null;
  public ondatachannel: ((event: unknown) => void) | null = null;
  public readonly addTransceiver = vi.fn();
  public readonly createDataChannel = vi.fn();
  public readonly createOffer = vi.fn(() => Promise.resolve({ sdp: offer }));
  public readonly setLocalDescription = vi.fn(() => Promise.resolve());
  public readonly setRemoteDescription = vi.fn(() => Promise.resolve());
  public readonly close = vi.fn(() => {
    this.connectionState = "closed";
    this.onconnectionstatechange?.();
  });
  public readonly setJitter = vi.fn();
  public readonly getReceivers = vi.fn(() => [
    {
      set jitterBufferTarget(value: number) {
        void value;
      },
    },
  ]);
}

function harness(
  postResponse?: Promise<Response>,
  deleteFails = false,
  localSdp = offer,
  requireH265 = false,
  native?: {
    codecs: Array<{ mimeType: string }>;
    nextOffer?: string;
    rejectOffer?: boolean;
    rejectAnswer?: boolean;
  },
) {
  const peers: FakePeer[] = [];
  const choose = vi.fn(() => {
    if (native?.rejectOffer) throw Error("preference unavailable");
  });
  class Peer extends FakePeer {
    public constructor() {
      super();
      this.createOffer.mockResolvedValue({ sdp: localSdp });
      if (native) {
        this.addTransceiver.mockReturnValue({ setCodecPreferences: choose });
        if (native.nextOffer)
          this.createOffer
            .mockResolvedValueOnce({ sdp: localSdp })
            .mockResolvedValue({ sdp: native.nextOffer });
        if (native.rejectAnswer)
          this.setRemoteDescription.mockRejectedValue(new Error("ICE failed"));
      }
      peers.push(this);
    }
  }
  const fetch = vi.fn((_url: string, init: RequestInit) => {
    if (init.method === "OPTIONS")
      return Promise.resolve(new Response(null, { status: 204 }));
    if (init.method === "POST")
      return (
        postResponse ??
        Promise.resolve(
          new Response("answer", {
            status: 201,
            headers: { Location: "/session/one" },
          }),
        )
      );
    if (init.method === "DELETE" && deleteFails)
      return Promise.reject(new Error("disconnected"));
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  const schedule = vi.fn();
  const window = { setTimeout: schedule } as unknown as {
    MediaMTXWebRTCReader: ReaderConstructor;
  };
  runInNewContext(
    readFileSync(resolve("apps/web/src/vendor/mediamtx-reader.js"), "utf8"),
    {
      window,
      RTCPeerConnection: Peer,
      RTCRtpReceiver: { getCapabilities: () => native },
      RTCSessionDescription: class {
        public constructor(public readonly init: unknown) {}
      },
      fetch,
      URL,
      AbortController,
      // The embedded reader must not depend on AbortSignal.any or .timeout.
      AbortSignal: {},
      setTimeout,
      clearTimeout,
    },
  );
  const onTrack = vi.fn();
  const onError = vi.fn();
  const reader = new window.MediaMTXWebRTCReader({
    url: "https://watch.example.test/program/test/whep",
    token: "temporary-token",
    autoRetry: false,
    requireH265,
    onTrack,
    onError,
  });
  return {
    reader,
    peers,
    fetch,
    schedule,
    onTrack,
    onError,
    choose,
    Reader: window.MediaMTXWebRTCReader,
  };
}

describe("MediaMTX reader single recovery owner", () => {
  const both = offer
    .replace("SAVPF 96", "SAVPF 96 35")
    .replace("m=audio", "a=rtpmap:35 H265/90000\r\na=recvonly\r\nm=audio");
  const hevc = both
    .replace("SAVPF 96 35", "SAVPF 35")
    .replace("a=recvonly", "a=sendonly");
  const answer = (body: string) =>
    Promise.resolve(
      new Response(body, {
        status: 201,
        headers: { Location: "/session/hevc" },
      }),
    );
  it("allows a real HEVC offer even without a receiver capabilities API", async () => {
    const t = harness(answer(hevc), false, both, true);
    await vi.waitFor(() =>
      expect(t.peers[0]?.setRemoteDescription).toHaveBeenCalledOnce(),
    );
    expect(t.onError).not.toHaveBeenCalled();
    t.reader.close();
  });
  it.each([
    offer,
    both.replace("a=recvonly", "a=sendonly"),
    both.replace("SAVPF 96 35", "SAVPF 96"),
    both.replace("a=recvonly", "a=inactive"),
    both.replace("m=video 9", "m=video 0"),
    offer.replace("opus/48000/2", "H265/90000"),
  ])("does not post an unusable offer for HEVC %#", async (local) => {
    const t = harness(undefined, false, local, true);
    await vi.waitFor(() => expect(t.onError).toHaveBeenCalledOnce());
    expect(t.onError.mock.calls[0]?.[1]).toBe("hevc-offer");
    expect(t.fetch.mock.calls.map(([, init]) => init.method)).toEqual([
      "OPTIONS",
    ]);
    expect(t.peers[0]?.close).toHaveBeenCalledOnce();
    expect(t.schedule).not.toHaveBeenCalled();
    t.reader.close();
  });
  it.each([
    offer,
    hevc.replace("m=video 9", "m=video 0"),
    hevc.replace("a=sendonly", "a=recvonly"),
    hevc.slice(hevc.indexOf("m=audio")),
  ])("closes the session on an incompatible HEVC answer %#", async (remote) => {
    const t = harness(answer(remote), false, both, true);
    await vi.waitFor(() => expect(t.onError).toHaveBeenCalledOnce());
    expect(t.onError.mock.calls[0]?.[1]).toBe("hevc-answer");
    expect(t.peers[0]?.setRemoteDescription).not.toHaveBeenCalled();
    t.reader.close();
    expect(t.fetch.mock.calls.map(([, init]) => init.method)).toEqual([
      "OPTIONS",
      "POST",
      "DELETE",
    ]);
  });
  const native = [
    { mimeType: "video/VP8" },
    { mimeType: "video/H265" },
    { mimeType: "video/rtx" },
  ];
  it("obtains a native HEVC preference after an incomplete first offer, without inventing a payload", async () => {
    const t = harness(answer(hevc), false, offer, true, {
      codecs: native,
      nextOffer: both,
    });
    await vi.waitFor(() =>
      expect(t.peers[0]?.setRemoteDescription).toHaveBeenCalledOnce(),
    );
    expect(t.peers[0]?.createOffer).toHaveBeenCalledTimes(2);
    expect(t.choose).toHaveBeenCalledExactlyOnceWith([
      native[1],
      native[0],
      native[2],
    ]);
    expect(t.fetch.mock.calls.map(([, i]) => i.method)).toEqual([
      "OPTIONS",
      "POST",
    ]);
    expect(t.onError).not.toHaveBeenCalled();
    t.reader.close();
  });
  it.each([false, true])(
    "cannot force absent video formats when a second native offer or preference fails (%s)",
    async (rejectOffer) => {
      const t = harness(undefined, false, offer, true, {
        codecs: native,
        rejectOffer,
      });
      await vi.waitFor(() => expect(t.onError).toHaveBeenCalledOnce());
      expect(t.choose).toHaveBeenCalledOnce();
      expect(t.fetch.mock.calls.map(([, i]) => i.method)).toEqual(["OPTIONS"]);
      expect(t.onError.mock.calls[0]?.[1]).toBe("hevc-offer");
      t.reader.close();
    },
  );
  it("does not label remote description errors as a decoder problem", async () => {
    const t = harness(answer(hevc), false, both, true, {
      codecs: native,
      rejectAnswer: true,
    });
    await vi.waitFor(() => expect(t.onError).toHaveBeenCalledOnce());
    expect(t.onError.mock.calls[0]?.[1]).toBeUndefined();
    expect(t.choose).not.toHaveBeenCalled();
    expect(t.fetch.mock.calls.map(([, i]) => i.method)).toEqual([
      "OPTIONS",
      "POST",
      "DELETE",
    ]);
    t.reader.close();
  });
  const bundle = (base: string) =>
    base
      .replace("v=0", "v=0\r\na=group:BUNDLE audio0 v1")
      .replace("m=video 9", "m=video 0")
      .replace("a=rtpmap:96", "a=mid:v1\r\na=bundle-only\r\na=rtpmap:96")
      .replace("a=rtpmap:111", "a=mid:audio0\r\na=rtpmap:111");
  it("accepts a bundle-only video section inheriting a real transport", async () => {
    const t = harness(answer(bundle(hevc)), false, bundle(both), true);
    await vi.waitFor(() =>
      expect(t.peers[0]?.setRemoteDescription).toHaveBeenCalledOnce(),
    );
    expect(t.onError).not.toHaveBeenCalled();
    t.reader.close();
  });
  it.each([
    bundle(both).replace("a=bundle-only", "a=sendrecv"),
    bundle(both).replace("audio0 v1", "audio0 v2"),
    bundle(both).replace("m=audio 9", "m=audio 0"),
    bundle(both).replace("audio0 v1", "v1 audio0"),
  ])(
    "rejects a disabled video section with no usable BUNDLE tag %#",
    async (local) => {
      const t = harness(undefined, false, local, true);
      await vi.waitFor(() => expect(t.onError).toHaveBeenCalledOnce());
      expect(t.onError.mock.calls[0]?.[1]).toBe("hevc-offer");
      t.reader.close();
    },
  );
  it("does not label a permission error as incompatible HEVC", async () => {
    const t = harness(
      Promise.resolve(new Response(null, { status: 403 })),
      false,
      both,
      true,
    );
    await vi.waitFor(() => expect(t.onError).toHaveBeenCalledOnce());
    expect(t.onError.mock.calls[0]?.[0]).toContain("403");
    expect(t.onError.mock.calls[0]?.[1]).toBeUndefined();
    t.reader.close();
  });

  it.each([
    "",
    "sprop-stereo=1;useinbandfec=1",
    "stereo=0;maxaveragebitrate=64000;minptime=10",
    "sprop-stereo=0; stereo=1;STEREO=0;useinbandfec=1",
  ])("negotiates stereo Opus in a single peer (%s)", async (parameters) => {
    const local = offer.replace(
      "a=rtpmap:100",
      [
        ...(parameters ? ["a=fmtp:111 " + parameters] : []),
        "a=fmtp:101 num_streams=4",
        "a=rtpmap:100",
      ].join("\r\n"),
    );
    const test = harness(undefined, false, local);
    await vi.waitFor(() =>
      expect(
        test.reader.getPeerConnection()?.setRemoteDescription,
      ).toHaveBeenCalled(),
    );
    expect(test.peers).toHaveLength(1);
    const posted = test.fetch.mock.calls.find(
      ([, init]) => init.method === "POST",
    )?.[1].body;
    if (typeof posted !== "string") throw new Error("Missing WHEP offer");
    const configs = posted
      .split("\r\n")
      .filter((line) => line.startsWith("a=fmtp:111 "));
    expect(configs).toHaveLength(1);
    const values = configs[0]!.slice("a=fmtp:111 ".length).split(";");
    expect(values.filter((p) => /^stereo=/i.test(p))).toEqual(["stereo=1"]);
    expect(values.filter((p) => /^maxaveragebitrate=/i.test(p))).toEqual([
      "maxaveragebitrate=510000",
    ]);
    for (const p of parameters
      .split(";")
      .filter((p) => /^(sprop|useinband|minptime)/.test(p)))
      expect(values).toContain(p);
    expect(posted).toContain("a=fmtp:101 num_streams=4\r\n");
    test.reader.close();
  });

  it("does not override the browser adaptive jitter buffer", async () => {
    const test = harness();
    await vi.waitFor(() =>
      expect(
        test.reader.getPeerConnection()?.setRemoteDescription,
      ).toHaveBeenCalledTimes(1),
    );
    expect(
      test.reader.getPeerConnection()?.getReceivers,
    ).not.toHaveBeenCalled();
    test.reader.close();
  });

  it("closes the peer and session exactly once and rejects late callbacks", async () => {
    const test = harness(undefined, true);
    await vi.waitFor(() =>
      expect(
        test.reader.getPeerConnection()?.setRemoteDescription,
      ).toHaveBeenCalledTimes(1),
    );
    const peer = test.reader.getPeerConnection()!;
    const staleTrack = peer.ontrack!;
    test.reader.close();
    test.reader.close();
    staleTrack({ track: { id: "late", kind: "video" } });
    await Promise.resolve();
    expect(test.reader.getPeerConnection()).toBeNull();
    expect(peer.close).toHaveBeenCalledTimes(1);
    expect(peer.ontrack).toBeNull();
    expect(test.onTrack).not.toHaveBeenCalled();
    expect(test.onError).not.toHaveBeenCalled();
    expect(
      test.fetch.mock.calls.filter(([, init]) => init.method === "DELETE"),
    ).toHaveLength(1);
    expect(test.fetch).toHaveBeenCalledWith(
      "https://watch.example.test/session/one",
      expect.objectContaining({
        method: "DELETE",
        headers: { Authorization: "Bearer temporary-token" },
      }),
    );
  });

  it("notifies one connection failure and never starts an internal retry", async () => {
    const test = harness();
    await vi.waitFor(() =>
      expect(
        test.reader.getPeerConnection()?.setRemoteDescription,
      ).toHaveBeenCalledTimes(1),
    );
    const peer = test.reader.getPeerConnection()!;
    const oldStateChange = peer.onconnectionstatechange!;
    peer.connectionState = "failed";
    oldStateChange();
    oldStateChange();
    expect(test.reader.getPeerConnection()).toBeNull();
    expect(test.onError).toHaveBeenCalledTimes(1);
    expect(test.schedule).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledTimes(1);
    test.reader.close();
  });

  it("deletes a session created by a late POST after close without attaching its answer", async () => {
    let finish!: (value: Response) => void;
    const test = harness(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await vi.waitFor(() =>
      expect(
        test.fetch.mock.calls.some(([, init]) => init.method === "POST"),
      ).toBe(true),
    );
    const peer = test.reader.getPeerConnection()!;
    test.reader.close();
    finish(
      new Response("answer", {
        status: 201,
        headers: { Location: "/session/late" },
      }),
    );
    await vi.waitFor(() =>
      expect(
        test.fetch.mock.calls.filter(([, init]) => init.method === "DELETE"),
      ).toHaveLength(1),
    );
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(test.onError).not.toHaveBeenCalled();
    expect(test.schedule).not.toHaveBeenCalled();
  });

  it("reports rejected WHEP authorization once without retry", async () => {
    const test = harness(Promise.resolve(new Response(null, { status: 401 })));
    await vi.waitFor(() => expect(test.onError).toHaveBeenCalledTimes(1));
    expect(test.onError.mock.calls[0]?.[0]).toContain("401");
    expect(test.schedule).not.toHaveBeenCalled();
    expect(test.reader.getPeerConnection()).toBeNull();
    test.reader.close();
  });

  it("does not forward session credentials to an unexpected Location origin", async () => {
    const test = harness(
      Promise.resolve(
        new Response("answer", {
          status: 201,
          headers: { Location: "https://other.example.test/session" },
        }),
      ),
    );
    await vi.waitFor(() => expect(test.onError).toHaveBeenCalledTimes(1));
    expect(test.onError.mock.calls[0]?.[0]).toContain("origin mismatch");
    expect(
      test.fetch.mock.calls.every(
        ([url]) => !url.includes("other.example.test"),
      ),
    ).toBe(true);
    test.reader.close();
  });
});
