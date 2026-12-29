import { Icon } from "../../components/Prism.js";
export function BackgroundCall({
  onReturn,
  onStopSharing,
}: {
  onReturn: () => void;
  onStopSharing: (() => void) | null;
}) {
  return (
    <aside className="room-call-bar" aria-label="后台放映室">
      <button type="button" onClick={onReturn}>
        <Icon name="arrow-left" size={18} />
        回房间
      </button>
      {onStopSharing && (
        <button type="button" className="call-live" onClick={onStopSharing}>
          停止网页直播
        </button>
      )}
    </aside>
  );
}
