import type { Page } from "@playwright/test";

export interface PublishConfig {
  url: string;
  token: string;
}

// Independent of the host SPA: closing a screening must evict this sender
// server-side. Keep the fixture page alive until the relay has drained.
export async function publishFixture(page: Page, config: PublishConfig) {
  await page.evaluate(
    async ({ url, token }) => {
      if (
        location.origin !== "https://127.0.0.1:18443" ||
        !/^https:\/\/127\.0\.0\.1:18443\/program\/[\w-]+\/whip$/.test(url) ||
        !token ||
        /\s/.test(token)
      )
        throw new Error("Invalid loopback WHIP configuration");

      const canvas = document.createElement("canvas");
      canvas.width = 960;
      canvas.height = 540;
      document.body.append(canvas);
      const draw = canvas.getContext("2d")!;
      let timer = 0;
      const drawFrame = () => {
        draw.fillStyle = "#152033";
        draw.fillRect(0, 0, 960, 540);
        draw.fillStyle = "#ffa541";
        draw.fillRect(((performance.now() / 4) % 1060) - 100, 175, 100, 100);
        timer = requestAnimationFrame(drawFrame);
      };
      drawFrame();
      const stream = canvas.captureStream(60);
      const audio = new AudioContext({ sampleRate: 48_000 });
      const peer = new RTCPeerConnection({
        iceServers: [],
        bundlePolicy: "max-bundle",
      });
      // Never expose SDP, credentials or device details in CI output.
      Object.assign(window, {
        readFixtureVideo: async () => {
          const report = await peer.getStats();
          for (const raw of report.values()) {
            const row = raw as RTCOutboundRtpStreamStats;
            if (row.type === "outbound-rtp" && row.kind === "video")
              return {
                fps: row.framesPerSecond,
                sent: row.framesSent,
                width: row.frameWidth,
                height: row.frameHeight,
                limit: row.qualityLimitationReason,
              };
          }
          return null;
        },
      });
      window.addEventListener(
        "pagehide",
        () => {
          cancelAnimationFrame(timer);
          peer.close();
          stream.getTracks().forEach((track) => track.stop());
          void audio.close();
        },
        { once: true },
      );
      await audio.resume();
      const output = audio.createMediaStreamDestination();
      const mix = audio.createChannelMerger(2);
      mix.connect(output);
      for (const [channel, frequency] of [440, 660].entries()) {
        const tone = audio.createOscillator();
        tone.frequency.value = frequency;
        const gain = audio.createGain();
        gain.gain.value = 0.03;
        tone.connect(gain).connect(mix, 0, channel);
        tone.start();
      }
      stream.addTrack(output.stream.getAudioTracks()[0]!);
      for (const track of stream.getTracks()) {
        const video = track.kind === "video";
        if (video) track.contentHint = "motion";
        const mime = video ? "video/h264" : "audio/opus";
        const codecs = RTCRtpSender.getCapabilities(track.kind)?.codecs.filter(
          (entry) => entry.mimeType.toLowerCase() === mime,
        );
        if (!codecs?.length) throw new Error("H264/Opus required");
        const transceiver = peer.addTransceiver(track, {
          direction: "sendonly",
          streams: [stream],
          sendEncodings: [{ maxBitrate: video ? 3_200_000 : 192_000 }],
        });
        transceiver.setCodecPreferences(codecs);
        if (video) {
          // This fixture, unlike the real tab publisher, models a fixed
          // 960×540 OBS output. Keep the receiver resolution assertion strict.
          const params = transceiver.sender.getParameters();
          params.degradationPreference = "maintain-resolution";
          await transceiver.sender.setParameters(params);
        }
      }
      const offer = await peer.createOffer();
      const opus = /^a=rtpmap:(\d+) opus\/48000\/2/im.exec(offer.sdp ?? "");
      if (!opus) throw new Error("Missing Opus in WHIP offer");
      const key = "a=fmtp:" + opus[1] + " ";
      const sdp = (offer.sdp ?? "")
        .split("\r\n")
        .map((line) =>
          line.startsWith(key)
            ? line + ";stereo=1;sprop-stereo=1;maxaveragebitrate=192000;cbr=1"
            : line,
        )
        .join("\r\n");
      await peer.setLocalDescription({ type: "offer", sdp });
      // The loopback relay advertises its passive TCP candidate in the answer.
      // Never send local interface candidates or follow a credential redirect.
      const response = await fetch(url, {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        mode: "same-origin",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/sdp",
        },
        body: sdp
          .split("\r\n")
          .filter((line) => !line.startsWith("a=candidate:"))
          .join("\r\n"),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status !== 201)
        throw new Error("WHIP HTTP " + response.status);
      const answer = await response.text();
      if (!/^a=candidate:/m.test(answer))
        throw new Error("Missing relay candidate");
      await peer.setRemoteDescription({ type: "answer", sdp: answer });
      const deadline = performance.now() + 8000;
      while (peer.connectionState !== "connected") {
        if (performance.now() > deadline)
          throw new Error("Loopback WHIP connection timeout");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    { url: config.url, token: config.token },
  );
}
