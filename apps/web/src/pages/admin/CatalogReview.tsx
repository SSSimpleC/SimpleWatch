import { useEffect, useRef } from "react";
import type { EdgeCatalogItem } from "@simplewatch/contracts";
import { Icon } from "../../components/Prism.js";
import "./catalog-review.css";

export function CatalogReview({
  items,
  onSort,
  onRemove,
  onSubmit,
  onClear,
  onClose,
  canSort,
  locked,
  adding,
  warning,
}: {
  items: readonly EdgeCatalogItem[];
  onSort: () => void;
  onRemove: (id: string) => void;
  onSubmit: () => void;
  onClose: () => void;
  onClear: () => void;
  canSort: boolean;
  locked: boolean;
  adding: boolean;
  warning: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    close.current?.focus({ preventScroll: true });
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="catalog-review"
      aria-labelledby="catalog-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2 id="catalog-title">已选影片 · {items.length}</h2>
        <button
          ref={close}
          type="button"
          className="icon-button"
          aria-label="返回片库"
          onClick={onClose}
        >
          <Icon name="x" size={20} />
        </button>
      </header>
      <div className="catalog-review-tools">
        {canSort && (
          <button
            className="studio-clear"
            type="button"
            onClick={() => {
              onSort();
              list.current?.scrollTo(0, 0);
              close.current?.focus({ preventScroll: true });
            }}
            disabled={locked}
          >
            已选按列表排序
          </button>
        )}
        <button
          className="studio-clear"
          type="button"
          onClick={onClear}
          disabled={adding}
        >
          清空选择
        </button>
      </div>
      {warning && <p role="status">{warning}</p>}
      <ol ref={list} aria-label="放映顺序">
        {items.map((item, index) => {
          const folder = item.relativePath.slice(
            0,
            item.relativePath.lastIndexOf("/") + 1,
          );
          return (
            <li key={item.versionId}>
              <span aria-hidden="true">{index + 1}</span>
              <div>
                <strong>{item.displayName}</strong>
                {folder && (
                  <span dir="auto" title={folder}>
                    {folder}
                  </span>
                )}
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label={`移出本次选择：${item.displayName}`}
                disabled={adding}
                onClick={(event) => {
                  const row = event.currentTarget.closest("li");
                  const next =
                    row?.nextElementSibling ?? row?.previousElementSibling;
                  next?.querySelector("button")?.focus({ preventScroll: true });
                  onRemove(item.versionId);
                }}
              >
                <Icon name="x" size={17} />
              </button>
            </li>
          );
        })}
      </ol>
      <footer>
        <button
          type="button"
          className="button-primary"
          disabled={locked}
          onClick={onSubmit}
        >
          {adding ? "正在添加…" : `加入节目单（${items.length}）`}
        </button>
      </footer>
    </dialog>
  );
}
