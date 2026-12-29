/* Vendored from MediaMTX v1.18.2; upstream MIT license: THIRD_PARTY_NOTICES.md */
'use strict';

/**
 * @callback OnError
 * @param {string} err - error.
 * @param {'hevc-offer'|'hevc-answer'} [reason] - HEVC unavailable at this SDP stage.
 */

/**
 * @callback OnTrack
 * @param {RTCTrackEvent} evt - track event.
 */

/**
 * @callback OnDataChannel
 * @param {RTCDataChannelEvent} evt - data channel event.
 */

/**
 * @typedef Conf
 * @type {object}
 * @property {string} url - absolute URL of the WHEP endpoint.
 * @property {string} user - username.
 * @property {string} pass - password.
 * @property {string} token - token.
 * @property {boolean} [autoRetry=true] - disable when the application owns bounded retries and credentials.
 * @property {boolean} [requireH265=false] - fail before playback on incompatible HEVC SDP.
 * @property {OnError} onError - called when there's an error.
 * @property {OnTrack} onTrack - called when there's a track available.
 * @property {OnDataChannel} onDataChannel - called when there's a data channel available.
 */

/** WebRTC/WHEP reader. */
class MediaMTXWebRTCReader {
  /**
   * Create a MediaMTXWebRTCReader.
   * @param {Conf} conf - configuration.
   */
  constructor(conf) {
    this.retryPause = 2000;
    this.conf = conf;
    this.state = 'running';
    this.restartTimeout = null;
    this.pc = null;
    this.offerData = null;
    this.sessionUrl = null;
    this.queuedCandidates = [];
    this.requestAbort = null;
    // The program is H.264 or HEVC + Opus. Avoid three short-lived peer connections
    // probing PCM / multichannel codecs that this service never publishes.
    this.#start();
  }

  /**
   * Close the reader and all its resources.
   */
  close() {
    this.state = 'closed';

    if (this.pc !== null) {
      this.pc.ontrack = null;
      this.pc.onconnectionstatechange = null;
      this.pc.onicecandidate = null;
      this.pc.ondatachannel = null;
      this.pc.close();
      this.pc = null;
    }

    if (this.restartTimeout !== null) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    this.requestAbort?.abort();
    this.requestAbort = null;
    this.#deleteSession();
    this.queuedCandidates = [];
  }

  /** Return the active peer connection for read-only diagnostics. */
  getPeerConnection() {
    return this.pc;
  }

  static #unquoteCredential(v) {
    return JSON.parse(`"${v}"`);
  }

  static #linkToIceServers(links) {
    return (links !== null) ? links.split(', ').map((link) => {
      const m = link.match(/^<(.+?)>; rel="ice-server"(; username="(.*?)"; credential="(.*?)"; credential-type="password")?/i);
      const ret = {
        urls: [m[1]],
      };

      if (m[3] !== undefined) {
        ret.username = this.#unquoteCredential(m[3]);
        ret.credential = this.#unquoteCredential(m[4]);
        ret.credentialType = 'password';
      }

      return ret;
    }) : [];
  }

  // Receiver capabilities are only a hint. Verify the payload is actually
  // offered/accepted on a live video m-line, not in an unrelated section.
  static #noHevcOffer = new Error('H.265 video not offered');
  static #noHevcAnswer = new Error('H.265 video not accepted');

  // No setLocalDescription here: the local diagnostic uses exactly the same
  // offer path without gathering ICE candidates or signalling to a server.
  static async receiverOffer(pc, video, hevc) {
    const offer = await pc.createOffer();
    if (!hevc || MediaMTXWebRTCReader.#hasHevc(offer.sdp, true)) return offer;
    // Some engines omit optional formats in their initial offer. Ask the
    // browser itself to prioritise its native decoders, once, without ever
    // manufacturing a payload type, fmtp or a codec it doesn't implement.
    if (typeof video?.setCodecPreferences === 'function' && pc.signalingState !== 'closed') {
      try {
        const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs ?? [];
        const isHevc = c => /^video\/(?:h265|hevc)$/i.test(c.mimeType);
        const native = codecs.filter(isHevc);
        if (native.length) {
          video.setCodecPreferences([...native, ...codecs.filter(c => !isHevc(c))]);
          return await pc.createOffer();
        }
      } catch {
        // A rejected preference must not turn a missing profile into a retry loop.
      }
    }
    return offer;
  }

  static async canOfferHevc(pc) {
    const video = pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.createDataChannel('');
    const offer = await MediaMTXWebRTCReader.receiverOffer(pc, video, true);
    return MediaMTXWebRTCReader.#hasHevc(offer.sdp, true);
  }

  static #hasHevc(sdp, local) {
    const [session, ...media] = sdp.split(/^m=/m);
    const direction = (part) => /^a=(sendonly|recvonly|inactive|sendrecv)\s*$/m.exec(part)?.[1];
    return media.some((section) => {
      const [header, ...attributes] = section.split(/\r?\n/);
      const [kind, port, , ...ids] = header.split(/\s+/);
      const mode = direction(section) ?? direction(session);
      if (kind !== 'video' || !/^\d+$/.test(port) || mode === 'inactive'
        || mode === (local ? 'sendonly' : 'recvonly')) return false;
      // RFC 9143 §7.2 and RFC 8843: zero is not rejection when a bundled
      // media section explicitly inherits the transport of its BUNDLE tag.
      if (Number(port) === 0) {
        const mid = /^a=mid:([^\s]+)\r?$/m.exec(section)?.[1];
        if (!mid || !attributes.includes('a=bundle-only')) return false;
        const group = session.split(/\r?\n/).find(line =>
          line.startsWith('a=group:BUNDLE ') && line.trim().split(/\s+/).slice(2).includes(mid));
        const tag = group?.split(/\s+/)[1];
        if (!tag || !media.some(line => /^[^\s]+ [1-9]\d* /.test(line)
          && line.split(/\r?\n/).includes('a=mid:' + tag))) return false;
      }
      return attributes.some((line) => {
        const match = /^a=rtpmap:(\d+)\s+H265\/90000\s*$/i.exec(line);
        return match && ids.includes(match[1]);
      });
    });
  }

  static #parseOffer(sdp) {
    const ret = {
      iceUfrag: '',
      icePwd: '',
      medias: [],
    };

    for (const line of sdp.split('\r\n')) {
      if (line.startsWith('m=')) {
        ret.medias.push(line.slice('m='.length));
      } else if (ret.iceUfrag === '' && line.startsWith('a=ice-ufrag:')) {
        ret.iceUfrag = line.slice('a=ice-ufrag:'.length);
      } else if (ret.icePwd === '' && line.startsWith('a=ice-pwd:')) {
        ret.icePwd = line.slice('a=ice-pwd:'.length);
      }
    }

    return ret;
  }

  // RFC 7587: stereo is a receive preference. sprop-stereo describes a
  // sender; a recvonly offer must not mistake one key for the other.
  static #editOffer(sdp) {
    return sdp.split('\r\nm=').map((section) => {
      if (!section.startsWith('audio ')) return section;
      const lines = section.split('\r\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const match = /^a=rtpmap:(\d+)\s+opus\/48000\/2\s*$/i.exec(lines[i]);
        if (!match) continue;
        const prefix = `a=fmtp:${match[1]} `;
        const index = lines.findIndex((line) => line.startsWith(prefix));
        const parameters = index < 0 ? [] : lines[index].slice(prefix.length)
          .split(';').map((p) => p.trim())
          .filter((p) => p && !/^(stereo|maxaveragebitrate)\s*=/i.test(p));
        // This is a ceiling for the decoder, not a claim about the source.
        parameters.push('stereo=1', 'maxaveragebitrate=510000');
        const fmtp = prefix + parameters.join(';');
        if (index < 0) lines.splice(i + 1, 0, fmtp);
        else lines[index] = fmtp;
      }
      return lines.join('\r\n');
    }).join('\r\nm=');
  }

  static #generateSdpFragment(od, candidates) {
    const candidatesByMedia = {};
    for (const candidate of candidates) {
      const mid = candidate.sdpMLineIndex;
      if (candidatesByMedia[mid] === undefined) {
        candidatesByMedia[mid] = [];
      }
      candidatesByMedia[mid].push(candidate);
    }

    let frag = `a=ice-ufrag:${od.iceUfrag}\r\n`
      + `a=ice-pwd:${od.icePwd}\r\n`;

    let mid = 0;

    for (const media of od.medias) {
      if (candidatesByMedia[mid] !== undefined) {
        frag += `m=${media}\r\n`
          + `a=mid:${mid}\r\n`;

        for (const candidate of candidatesByMedia[mid]) {
          frag += `a=${candidate.candidate}\r\n`;
        }
      }
      mid++;
    }

    return frag;
  }

  #handleError(err) {
    if (this.state === 'running') {
      // Change state before closing the peer: close events must not recursively schedule retries.
      this.state = this.conf.autoRetry === false ? 'failed' : 'restarting';
      if (this.pc !== null) {
        this.pc.ontrack = null;
        this.pc.onconnectionstatechange = null;
        this.pc.onicecandidate = null;
        this.pc.ondatachannel = null;
        this.pc.close();
        this.pc = null;
      }
      this.requestAbort?.abort();
      this.offerData = null;
      this.#deleteSession();
      this.queuedCandidates = [];
      if (this.conf.autoRetry !== false) {
        this.restartTimeout = window.setTimeout(() => {
          this.restartTimeout = null;
          if (this.state !== 'restarting') return;
          this.state = 'running';
          this.#start();
        }, this.retryPause);
      }

      if (this.conf.onError !== undefined) {
        const message = this.conf.autoRetry === false ? String(err) : `${err}, retrying in some seconds`;
        if (err === MediaMTXWebRTCReader.#noHevcOffer) this.conf.onError(message, 'hevc-offer');
        else if (err === MediaMTXWebRTCReader.#noHevcAnswer) this.conf.onError(message, 'hevc-answer');
        else this.conf.onError(message);
      }
    }
  }

  #start() {
    this.requestAbort = new AbortController();
    this.#requestICEServers()
      .then((iceServers) => this.#setupPeerConnection(iceServers))
      .then((offer) => this.#sendOffer(offer))
      .then((answer) => this.#setAnswer(answer))
      .catch((err) => {
        this.#handleError(err);
      });
  }

  #authHeader() {
    if (this.conf.user !== undefined && this.conf.user !== '') {
      const credentials = btoa(`${this.conf.user}:${this.conf.pass}`);
      return {'Authorization': `Basic ${credentials}`};
    }
    if (this.conf.token !== undefined && this.conf.token !== '') {
      return {'Authorization': `Bearer ${this.conf.token}`};
    }
    return {};
  }

  // AbortSignal.any is not available on every mobile WebRTC engine. Keep
  // early close and the network deadline independent, including on old Safari.
  async #fetch(url, options, untilClose = true, timeoutMs = 10000) {
    const parent = untilClose ? this.requestAbort?.signal : null;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    if (parent?.aborted) abort();
    else parent?.addEventListener('abort', abort, { once: true });
    try {
      return await fetch(url, { ...options, redirect: 'error', signal: controller.signal });
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abort);
    }
  }

  #requestICEServers() {
    return this.#fetch(this.conf.url, {
      method: 'OPTIONS',
      headers: {
        ...this.#authHeader(),
      },
    })
      .then((res) => MediaMTXWebRTCReader.#linkToIceServers(res.headers.get('Link')));
  }

  #setupPeerConnection(iceServers) {
    if (this.state !== 'running') {
      throw new Error('closed');
    }

    this.pc = new RTCPeerConnection({
      iceServers,
      // https://webrtc.org/getting-started/unified-plan-transition-guide
      sdpSemantics: 'unified-plan',
    });

    const direction = 'recvonly';
    const video = this.pc.addTransceiver('video', { direction });
    this.pc.addTransceiver('audio', { direction });
    // Leave the browser's adaptive jitter buffer in control. Zero or a forced
    // target is not an end-to-end latency guarantee and can reduce stability.

    // using data channels requires creating a data channel locally
    this.pc.createDataChannel('');

    this.pc.onicecandidate = (evt) => this.#onLocalCandidate(evt);
    this.pc.onconnectionstatechange = () => this.#onConnectionState();
    this.pc.ontrack = (evt) => this.#onTrack(evt);
    this.pc.ondatachannel = (evt) => this.#onDataChannel(evt);

    return MediaMTXWebRTCReader.receiverOffer(this.pc, video, this.conf.requireH265)
      .then((offer) => {
        if (this.state !== 'running') throw new Error('closed');
        offer.sdp = MediaMTXWebRTCReader.#editOffer(offer.sdp);
        if (this.conf.requireH265 && !MediaMTXWebRTCReader.#hasHevc(offer.sdp, true)) {
          throw MediaMTXWebRTCReader.#noHevcOffer;
        }
        this.offerData = MediaMTXWebRTCReader.#parseOffer(offer.sdp);

        return this.pc.setLocalDescription(offer)
          .then(() => offer.sdp);
      });
  }

  #sendOffer(offer) {
    if (this.state !== 'running') {
      throw new Error('closed');
    }

    return this.#fetch(this.conf.url, {
      method: 'POST',
      // Allow a late 201 to return its Location after close, then delete it below.
      // Still bound the handshake so a stalled POST cannot leave the UI connecting forever.
      headers: {
        ...this.#authHeader(),
        'Content-Type': 'application/sdp',
      },
      body: offer,
    }, false)
      .then((res) => {
        switch (res.status) {
          case 201:
            break;
          case 404:
            throw new Error('stream not found');
          case 400:
            return res.json().then((e) => { throw new Error(e.error); });
          default:
            throw new Error(`bad status code ${res.status}`);
        }

        const location = res.headers.get('location');
        if (!location) throw new Error('WHEP session location missing');
        const session = new URL(location, this.conf.url);
        if (session.origin !== new URL(this.conf.url).origin) {
          throw new Error('WHEP session location origin mismatch');
        }
        this.sessionUrl = session.toString();
        if (this.state !== 'running') {
          this.#deleteSession();
          throw new Error('closed');
        }

        return res.text();
      });
  }

  #setAnswer(answer) {
    if (this.state !== 'running') {
      throw new Error('closed');
    }

    if (this.conf.requireH265 && !MediaMTXWebRTCReader.#hasHevc(answer, false)) {
      throw MediaMTXWebRTCReader.#noHevcAnswer;
    }
    return this.pc.setRemoteDescription(new RTCSessionDescription({
      type: 'answer',
      sdp: answer,
    }))
      .then(() => {
        if (this.state !== 'running') {
          return;
        }

        if (this.queuedCandidates.length !== 0) {
          this.#sendLocalCandidates(this.queuedCandidates);
          this.queuedCandidates = [];
        }
      });
  }

  #onLocalCandidate(evt) {
    if (this.state !== 'running') {
      return;
    }

    if (evt.candidate !== null) {
      if (this.sessionUrl === null) {
        this.queuedCandidates.push(evt.candidate);
      } else {
        this.#sendLocalCandidates([evt.candidate]);
      }
    }
  }

  #sendLocalCandidates(candidates) {
    if (this.state !== 'running' || this.sessionUrl === null) return;
    this.#fetch(this.sessionUrl, {
      method: 'PATCH',
      headers: {
        ...this.#authHeader(),
        'Content-Type': 'application/trickle-ice-sdpfrag',
        'If-Match': '*',
      },
      body: MediaMTXWebRTCReader.#generateSdpFragment(this.offerData, candidates),
    })
      .then((res) => {
        switch (res.status) {
          case 204:
            break;
          case 404:
            throw new Error('stream not found');
          default:
            throw new Error(`bad status code ${res.status}`);
        }
      })
      .catch((err) => {
        this.#handleError(err.toString());
      });
  }

  #onConnectionState() {
    if (this.state !== 'running') {
      return;
    }

    // "closed" can arrive before "failed" and without
    // the close() method being called at all.
    // It happens when the other peer sends a termination
    // message like a DTLS CloseNotify.
    if (this.pc.connectionState === 'failed'
      || this.pc.connectionState === 'closed'
    ) {
      this.#handleError('peer connection closed');
    }
  }

  #onTrack(evt) {
    if (this.state !== 'running') return;
    if (this.conf.onTrack !== undefined) {
      this.conf.onTrack(evt);
    }
  }

  #onDataChannel(evt) {
    if (this.state !== 'running') return;
    if (this.conf.onDataChannel !== undefined) {
      this.conf.onDataChannel(evt);
    }
  }

  #deleteSession() {
    const sessionUrl = this.sessionUrl;
    this.sessionUrl = null;
    if (sessionUrl !== null) {
      void this.#fetch(sessionUrl, {
        method: 'DELETE',
        headers: this.#authHeader(),
      }, false, 1500).catch(() => { /* Best effort; server also removes a closed peer. */ });
    }
  }
}

window.MediaMTXWebRTCReader = MediaMTXWebRTCReader;

