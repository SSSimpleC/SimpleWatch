import { useId } from "react";
import "./studio-light.css";

type Projection = "closed" | "idle" | "vod" | "live";

// The two panes are light, not measured audio levels or synthetic traffic.
export function StudioLight({ mode }: { mode: Projection }) {
  const id = useId();
  return (
    <div className="studio-light" data-mode={mode} aria-hidden="true">
      <svg viewBox="0 0 1000 400" preserveAspectRatio="none" focusable="false">
        <defs>
          <linearGradient id={id} x1="0" y1=".55" x2="1" y2=".3">
            <stop stopColor="var(--flare-1)" stopOpacity="0" />
            <stop offset=".35" stopColor="var(--flare-1)" stopOpacity=".29" />
            <stop offset=".62" stopColor="var(--flare-1)" />
            <stop offset=".82" stopColor="var(--flare-2)" />
            <stop offset="1" stopColor="var(--flare-3)" />
          </linearGradient>
        </defs>
        {[0, 1].map((band) => (
          <g
            key={band}
            stroke={`url(#${id})`}
            fill="none"
            className={"studio-trace studio-trace--" + band}
          >
            {Array.from({ length: 36 }, (_, i) => {
              const k = i / 35;
              const path = band
                ? `M-40 ${170 + k * 150} C300 ${400 + k * 140},530 ${240 - 530 * k}, 782 ${260 - 56 * k} S1040 ${20 + k * 120},1140 25`
                : `M-40 ${370 + k * 143} C290 ${510 - 190 * k}, 340 ${-60 + 630 * k}, 705 ${173 - 65 * k} S1055 ${68 - 90 * k},1130 -63`;
              return (
                <path
                  key={i}
                  d={path}
                  strokeWidth={i === 0 ? 1.55 : 0.86}
                  opacity={i === 0 ? 0.9 : 0.57 - 0.5 * k}
                />
              );
            })}
          </g>
        ))}
      </svg>
    </div>
  );
}
