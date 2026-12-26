import { useEffect, useId, useRef } from "react";
import "./cinema-light.css";

export type LightTone = "tide" | "iris" | "ember";

interface LightProps {
  readonly paused?: boolean;
  readonly tone?: LightTone;
}

/** A real animated film loop, never a remote image or an autoplay video. */
export function CinemaLight({ paused = false, tone = "tide" }: LightProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const uid = useId();
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    let active = true;
    let release: (() => void) | undefined;
    void import("./film-light.js")
      .then(({ mountFilm }) => {
        if (active) release = mountFilm(target);
      })
      .catch(() => {
        /* The vector loop stays visible if the GPU path is unavailable. */
      });
    return () => {
      active = false;
      release?.();
    };
  }, []);
  return (
    <div
      aria-hidden="true"
      className="cinema-light"
      data-tone={tone}
      data-paused={paused}
    >
      <div className="cinema-light__bloom" />
      <div className="cinema-light__object">
        <canvas ref={canvas} className="cinema-light__canvas" />
        <svg viewBox="0 0 600 560" className="cinema-light__vector" fill="none">
          <defs>
            <linearGradient id={uid} x1=".3" y1="0" x2=".6" y2="1">
              <stop stopColor="#e6fff9" />
              <stop offset=".14" stopColor="#62ecdf" />
              <stop offset=".38" stopColor="#12688b" />
              <stop offset=".65" stopColor="#91badf" />
              <stop offset=".82" stopColor="#8b78fa" />
              <stop offset="1" stopColor="#8fe8fd" />
            </linearGradient>
            <path
              id={uid + "-ribbon"}
              pathLength="1350"
              d="M104 146 C107 72 155 34 241 74 C327 112 416 164 487 224 C549 275 552 310 484 362 C417 413 316 467 235 492 C149 519 111 492 105 402 C100 328 100 229 104 146Z"
            />
            <linearGradient id={uid + "-pane"} x1=".12" y1="0" x2=".82" y2=".9">
              <stop stopColor="#2d867f" />
              <stop offset=".28" stopColor="#127280" />
              <stop offset=".46" stopColor="#66bdc7" />
              <stop offset=".58" stopColor="#225280" />
              <stop offset=".82" stopColor="#363974" />
              <stop offset="1" stopColor="#6665bb" />
            </linearGradient>
          </defs>
          <g strokeLinejoin="round">
            <use
              href={"#" + uid + "-ribbon"}
              stroke={`url(#${uid})`}
              strokeWidth="85"
              opacity=".75"
            />
            <use
              href={"#" + uid + "-ribbon"}
              stroke="#d4ffff"
              strokeWidth="86"
              opacity=".55"
            />
            <use
              href={"#" + uid + "-ribbon"}
              stroke={`url(#${uid})`}
              strokeWidth="80"
            />
            <use
              href={"#" + uid + "-ribbon"}
              stroke="#001326"
              strokeWidth="74"
              opacity=".26"
            />
            <use
              href={"#" + uid + "-ribbon"}
              className="cinema-light__film"
              strokeDasharray="10 15"
              stroke="#061931"
              strokeWidth="69"
              opacity=".82"
            />
            <use
              href={"#" + uid + "-ribbon"}
              stroke={`url(#${uid})`}
              strokeWidth="54"
            />
            <use
              href={"#" + uid + "-ribbon"}
              stroke={`url(#${uid}-pane)`}
              strokeWidth="51"
            />
            <use
              href={"#" + uid + "-ribbon"}
              className="cinema-light__film"
              stroke="#061931"
              strokeWidth="50"
              opacity=".36"
              strokeDasharray="2 148"
            />
            <use
              href={"#" + uid + "-ribbon"}
              stroke={`url(#${uid})`}
              strokeWidth="5"
              strokeDasharray="145 1205"
              className="cinema-light__specular"
            />
          </g>
        </svg>
      </div>
      <div className="cinema-light__caustic" />
    </div>
  );
}
