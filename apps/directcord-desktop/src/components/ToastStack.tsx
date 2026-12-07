import React from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import type { ToastItem } from "../types";

interface Props {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}

const STYLES = {
  info: { icon: Info, bar: "bg-dc-blurple", iconClass: "text-dc-blurple" },
  success: { icon: CheckCircle2, bar: "bg-dc-green", iconClass: "text-dc-green" },
  error: { icon: AlertCircle, bar: "bg-dc-red", iconClass: "text-dc-red" },
} as const;

export const ToastStack: React.FC<Props> = ({ toasts, onDismiss }) => (
  <div
    className="fixed bottom-24 right-5 z-[60] flex flex-col gap-2 items-end pointer-events-none"
    aria-live="polite"
  >
    {toasts.map((t) => {
      const style = STYLES[t.kind];
      const Icon = style.icon;
      return (
        <div
          key={t.id}
          className="pointer-events-auto relative overflow-hidden min-w-[260px] max-w-sm bg-dc-rail border border-white/10 rounded-lg shadow-2xl pl-4 pr-2 py-2.5 flex items-start gap-2.5 animate-toast-in"
          role={t.kind === "error" ? "alert" : "status"}
        >
          <span className={`absolute left-0 top-0 bottom-0 w-1 ${style.bar}`} />
          <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${style.iconClass}`} />
          <div className="flex-1 min-w-0">
            <div className="text-xs text-dc-text break-words">{t.text}</div>
            {t.action && (
              <button
                onClick={() => {
                  t.action?.onClick();
                  onDismiss(t.id);
                }}
                className="mt-1 text-xs font-semibold text-[#00a8fc] hover:underline"
              >
                {t.action.label}
              </button>
            )}
          </div>
          <button
            onClick={() => onDismiss(t.id)}
            className="text-dc-muted hover:text-white p-0.5 rounded"
            aria-label="閉じる"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      );
    })}
  </div>
);
