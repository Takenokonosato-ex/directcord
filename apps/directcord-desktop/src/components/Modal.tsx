import React, { useEffect } from "react";
import { X } from "lucide-react";

interface Props {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  widthClass?: string;
}

/** Animated dialog: closes on Escape and on backdrop click. */
export const Modal: React.FC<Props> = ({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  widthClass = "max-w-md",
}) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 bg-black/65 flex items-center justify-center z-50 p-4 animate-fade-in"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
    >
      <div
        className={`bg-dc-bg w-full ${widthClass} rounded-xl shadow-2xl border border-white/10 animate-modal-in max-h-[90vh] flex flex-col`}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5">
          <div className="min-w-0">
            <h3 className="text-lg font-bold text-white">{title}</h3>
            {description && <p className="text-xs text-dc-muted mt-1">{description}</p>}
          </div>
          <button
            onClick={onClose}
            className="text-dc-muted hover:text-white transition-colors rounded p-0.5 hover:bg-dc-hover"
            aria-label="閉じる"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="px-5 py-4 overflow-y-auto">{children}</div>
        {footer && (
          <div className="px-5 py-3 bg-dc-sidebar/60 rounded-b-xl flex justify-end gap-2 border-t border-black/20">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
};
