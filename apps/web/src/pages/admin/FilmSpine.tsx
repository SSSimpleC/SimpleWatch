/**
 * A per-file strip of refracted light, not an invented poster or a video
 * preview. There are no network requests, extra decoders, or cached frames.
 */
export function FilmSpine({ identity }: { identity: string }) {
  let seed = 0;
  for (const char of identity)
    seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
  const offset = seed % 16;
  return (
    <span className={`film-spine spectrum-${seed % 6}`} aria-hidden="true">
      <svg viewBox="0 0 86 54" preserveAspectRatio="none">
        {Array.from({ length: 12 }, (_, i) => (
          <path
            key={i}
            d={`M -5 ${36 + offset + i * 2.5} C 26 ${12 + offset - i},54 ${68 - offset - i},96 ${-10 + i * 3}`}
            stroke="currentColor"
            fill="none"
            strokeWidth={i === 3 ? 1.35 : 0.65}
            opacity={0.78 - i * 0.046}
          />
        ))}
      </svg>
    </span>
  );
}

export function HouseSeats({
  count,
  maximum,
}: {
  count: number;
  maximum: number;
}) {
  return (
    <div
      className="studio-seats"
      role="img"
      aria-label={`已入座 ${count} 人，共 ${maximum} 席`}
    >
      <div className="studio-seat-row" aria-hidden="true">
        {Array.from({ length: maximum }, (_, index) => (
          <svg
            viewBox="0 0 32 32"
            fill="none"
            key={index}
            className={index < count ? "occupied" : ""}
          >
            <path d="M6 18V8.2C6 5 8 3.5 11 3.5H21C24 3.5 26 5 26 8.2V18" />
            <path d="M10 19.5V16a3.4 3.4 0 0 0-6.8 0v6c0 2.7 1.7 4.4 4.6 4.4H24c2.9 0 4.8-1.7 4.8-4.4v-6a3.4 3.4 0 0 0-6.8 0v3.5c-3.7-.9-8.3-.9-12 0Z" />
            <path d="M7.5 27v2m17-2v2" />
          </svg>
        ))}
      </div>
      <span aria-hidden="true">
        <b>{count}</b> / {maximum} 席
      </span>
    </div>
  );
}
