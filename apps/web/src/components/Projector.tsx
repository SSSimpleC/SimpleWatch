import { useId } from "react";
import "./projector.css";

// Both reels are on a single mechanism. This is an idle state, not a
// loading indicator; nothing from the media library is accessed here.
export function Projector() {
  const id = useId();
  const surface = `url(#${id}-shell)`;
  const rim = `url(#${id}-rim)`;
  const lens = `url(#${id}-lens)`;
  return (
    <div className="idle-projector" aria-hidden="true">
      <div className="idle-beam" />
      <svg viewBox="0 0 440 340" focusable="false">
        <defs>
          <linearGradient id={id + "-shell"} x1=".15" y1="0" x2=".58" y2="1">
            <stop stopColor="#a6faeb" stopOpacity=".74" />
            <stop offset=".2" stopColor="#428392" stopOpacity=".66" />
            <stop offset=".61" stopColor="#214675" stopOpacity=".94" />
            <stop offset="1" stopColor="#18233e" />
          </linearGradient>
          <linearGradient id={id + "-rim"} x1=".23" y1="0" x2=".68" y2="1">
            <stop stopColor="#ddfff2" />
            <stop offset=".36" stopColor="#8dccee" />
            <stop offset=".77" stopColor="#3b659a" />
            <stop offset="1" stopColor="#aaaef3" />
          </linearGradient>
          <radialGradient id={id + "-lens"}>
            <stop stopColor="white" />
            <stop offset=".42" stopColor="#c0fff3" />
            <stop offset="1" stopColor="#97e5ff" stopOpacity=".34" />
          </radialGradient>
        </defs>
        <g stroke={rim} strokeWidth="2">
          <path
            d="M189 224l-15 50h-36l22-50m119 0 19 50h36l-26-50"
            fill={surface}
          />
          <path
            d="M136 274h47m108 0h49"
            strokeWidth="6"
            strokeLinecap="round"
          />
          {[175, 292].map((cx, index) => (
            <g
              key={cx}
              transform={`translate(${cx} ${index === 0 ? 100 : 105})`}
            >
              <circle r="57" cy="3" fill="#102b47" />
              <circle r="55" fill={surface} />
              <g className="idle-reel">
                <circle
                  r="51"
                  strokeDasharray="2 6"
                  strokeWidth="2.8"
                  opacity=".69"
                />
                {[0, 60, 120, 180, 240, 300].map((angle) => (
                  <circle
                    transform={`rotate(${angle})`}
                    key={angle}
                    cy="-31"
                    r="12"
                    fill="#132942"
                    strokeWidth="1.5"
                  />
                ))}
              </g>
              <circle r="9" fill={rim} />
              <circle r="4" fill="#183355" stroke="none" />
            </g>
          ))}
          <path
            d="M166 144H317Q343 144 343 170V221Q343 247 317 247H166Q140 247 140 221V170Q140 144 166 144Z"
            fill={surface}
          />
          <path
            d="M149 162Q154 151 169 151H312"
            stroke="#edfff8"
            strokeOpacity=".51"
            strokeLinecap="round"
            fill="none"
          />
          <path
            d="M288 180h28m-28 11h28m-28 11h28m-28 11h28"
            strokeWidth="5"
            strokeLinecap="round"
            strokeOpacity=".8"
          />
          <path d="M146 175h-22l-31-12v65l31-12h22Z" fill={surface} />
          <rect x="82" width="20" y="158" height="75" rx="9" fill={surface} />
          <ellipse
            cx="83"
            cy="195.5"
            rx="9"
            ry="35"
            fill={lens}
            className="idle-lens"
          />
          <g stroke="none">
            <rect
              x="182"
              y="179"
              width="76"
              height="32"
              rx="8"
              fill="#091d355c"
            />
            <path
              stroke="#b4f7ee"
              strokeWidth="3"
              strokeLinecap="round"
              d="M194 189h30m-30 6h19m-19 6h26"
              opacity=".73"
            />
            <circle
              cx="244"
              cy="195"
              r="5"
              fill="#b4f7ee"
              className="idle-lens"
            />
          </g>
        </g>
      </svg>
    </div>
  );
}
