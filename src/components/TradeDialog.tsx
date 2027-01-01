import { useEffect, useRef, type ReactNode } from 'react';
import { X, type LucideIcon } from 'lucide-react';

/** 기본 dialog의 포커스 이동·복귀와 Escape를 사용한다. role은 거래 단축키 차단용이다. */
export default function TradeDialog({ title, icon: Icon, onClose, children, compact = false }: {
  title: string;
  icon: LucideIcon;
  onClose: () => void;
  children: ReactNode;
  compact?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog ref={ref} role="dialog" aria-modal="true" aria-label={title}
      className={`trade-dialog ${compact ? 'max-w-sm' : 'max-w-md'}`}
      onCancel={onClose}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="flex max-h-[90dvh] flex-col">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border py-2 pl-5 pr-2">
          <h2 className="flex items-center gap-2.5 text-lg font-bold tracking-tight">
            <Icon className="text-accent" size={20} /> {title}
          </h2>
          <button aria-label="닫기" onClick={onClose}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-muted hover:bg-panel2 hover:text-text">
            <X size={21} />
          </button>
        </div>
        <div className="dialog-content overflow-y-auto overscroll-contain">{children}</div>
      </div>
    </dialog>
  );
}
