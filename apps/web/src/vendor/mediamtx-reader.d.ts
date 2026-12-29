export {};

declare global {
  interface Window {
    MediaMTXWebRTCReader: new (options: {
      url: string;
      user: string;
      pass: string;
      token: string;
      autoRetry?: boolean;
      requireH265?: boolean;
      onTrack: (event: RTCTrackEvent) => void;
      onError: (error: string, reason?: "hevc") => void;
    }) => {
      close(): void;
      getPeerConnection(): RTCPeerConnection | null;
    };
  }
}
