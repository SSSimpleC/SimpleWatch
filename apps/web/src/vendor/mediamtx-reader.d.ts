export {};

declare global {
  interface Window {
    MediaMTXWebRTCReader: {
      canOfferHevc(pc: RTCPeerConnection): Promise<boolean>;
      new (options: {
        url: string;
        user: string;
        pass: string;
        token: string;
        autoRetry?: boolean;
        requireH265?: boolean;
        onTrack: (event: RTCTrackEvent) => void;
        onError: (error: string, reason?: "hevc-offer" | "hevc-answer") => void;
      }): {
        close(): void;
        getPeerConnection(): RTCPeerConnection | null;
      };
    };
  }
}
