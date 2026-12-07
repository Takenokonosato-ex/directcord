import React, { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, Copy, Download, FileText, Film, Music, Image as ImageIcon, Play } from "lucide-react";
import type { AttachmentDto } from "../types";
import { formatSize } from "../utils/format";

interface Props {
  attachment: AttachmentDto;
  onImageClick?: (dataUrl: string, fileName: string) => void;
  onSaved?: (path: string) => void;
  onError?: (message: string) => void;
}

/** Videos larger than this are only decoded after the user presses play. */
const AUTOLOAD_VIDEO_LIMIT = 8 * 1024 * 1024;

/** True once the element has scrolled near the viewport (lazy loading). */
function useNearViewport<T extends Element>(): [React.RefObject<T>, boolean] {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (visible || !ref.current) return;
    const el = ref.current;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "400px 0px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);
  return [ref, visible];
}

export const AttachmentView = React.memo(function AttachmentView({
  attachment,
  onImageClick,
  onSaved,
  onError,
}: Props) {
    const [dataUrl, setDataUrl] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [videoRequested, setVideoRequested] = useState(false);
    const [copiedImage, setCopiedImage] = useState(false);
    const [containerRef, nearViewport] = useNearViewport<HTMLDivElement>();

    const isImage = attachment.mime_type.startsWith("image/");
    const isVideo = attachment.mime_type.startsWith("video/");
    const isAudio = attachment.mime_type.startsWith("audio/");
    const isMedia = isImage || isVideo || isAudio;
    const shouldLoad =
      isMedia &&
      nearViewport &&
      (!isVideo || videoRequested || attachment.size_bytes <= AUTOLOAD_VIDEO_LIMIT);

    useEffect(() => {
      if (!shouldLoad || dataUrl) return;
      let cancelled = false;
      invoke<string>("read_attachment_base64", { fileId: attachment.file_id })
        .then((b64) => {
          if (!cancelled) {
            setDataUrl(`data:${attachment.mime_type || "application/octet-stream"};base64,${b64}`);
          }
        })
        .catch(() => {
          if (!cancelled) setError("ローカルファイルが見つかりません");
        });
      return () => {
        cancelled = true;
      };
    }, [shouldLoad, dataUrl, attachment.file_id, attachment.mime_type]);

    const handleSave = async () => {
      if (saving) return;
      setSaving(true);
      try {
        const path = await invoke<string>("save_attachment", {
          fileId: attachment.file_id,
          fileName: attachment.file_name,
        });
        onSaved?.(path);
      } catch (err) {
        onError?.(`保存に失敗しました: ${String(err)}`);
      } finally {
        setSaving(false);
      }
    };

    // Put the image on the clipboard (as PNG) so it can be pasted into other apps.
    const handleCopyImage = async () => {
      if (!dataUrl) return;
      try {
        const img = new Image();
        img.src = dataUrl;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext("2d")?.drawImage(img, 0, 0);
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
        if (!blob) throw new Error("PNGへの変換に失敗しました");
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        setCopiedImage(true);
        window.setTimeout(() => setCopiedImage(false), 1500);
      } catch (err) {
        onError?.(`画像のコピーに失敗しました: ${String(err)}`);
      }
    };

    const copyImageButton =
      isImage && dataUrl ? (
        <button
          onClick={handleCopyImage}
          className="text-dc-muted hover:text-white inline-flex items-center gap-1 ml-2 shrink-0"
          title="画像をクリップボードにコピー（他のアプリやチャットに Ctrl+V で貼り付け）"
        >
          {copiedImage ? <Check className="w-3 h-3 text-dc-green" /> : <Copy className="w-3 h-3" />}
          {copiedImage ? "コピー済み" : "コピー"}
        </button>
      ) : null;

    const saveButton = (
      <button
        onClick={handleSave}
        disabled={saving}
        className="text-dc-muted hover:text-white inline-flex items-center gap-1 ml-2 shrink-0 disabled:opacity-50"
        title="Downloads\DirectCord に保存"
      >
        <Download className={`w-3 h-3 ${saving ? "animate-bounce" : ""}`} /> 保存
      </button>
    );

    const caption = (
      <div className="flex items-center justify-between text-[11px] text-dc-muted mt-1">
        <span className="truncate max-w-[260px]">
          {attachment.file_name} ({formatSize(attachment.size_bytes)})
        </span>
        <span className="inline-flex items-center">
          {copyImageButton}
          {saveButton}
        </span>
      </div>
    );

    if (isImage && !error) {
      return (
        <div ref={containerRef} className="mt-1.5 inline-block max-w-md">
          {dataUrl ? (
            <img
              src={dataUrl}
              alt={attachment.file_name}
              onClick={() => onImageClick?.(dataUrl, attachment.file_name)}
              className="max-h-72 rounded-lg border border-white/10 cursor-zoom-in hover:brightness-110 transition duration-200 animate-fade-in"
            />
          ) : (
            <div className="w-64 h-40 rounded-lg skeleton animate-shimmer border border-white/10" />
          )}
          {caption}
        </div>
      );
    }

    if (isVideo && !error) {
      return (
        <div ref={containerRef} className="mt-1.5 max-w-md">
          {dataUrl ? (
            <video
              src={dataUrl}
              controls
              autoPlay={videoRequested}
              className="max-h-72 rounded-lg border border-white/10 bg-black w-full animate-fade-in"
            />
          ) : shouldLoad ? (
            <div className="w-full h-48 rounded-lg skeleton animate-shimmer border border-white/10" />
          ) : (
            <button
              onClick={() => setVideoRequested(true)}
              className="group w-full h-48 rounded-lg bg-black/60 border border-white/10 flex flex-col items-center justify-center gap-2 text-dc-muted hover:text-white transition-colors"
            >
              <span className="w-14 h-14 rounded-full bg-dc-blurple/90 flex items-center justify-center text-white group-hover:scale-110 transition-transform">
                <Play className="w-6 h-6 ml-0.5" />
              </span>
              <span className="text-xs">クリックして読み込み（{formatSize(attachment.size_bytes)}）</span>
            </button>
          )}
          {caption}
        </div>
      );
    }

    if (isAudio && !error) {
      return (
        <div
          ref={containerRef}
          className="mt-1.5 max-w-sm p-2.5 rounded-lg bg-dc-sidebar border border-white/10"
        >
          <div className="flex items-center justify-between text-xs text-white mb-1.5">
            <span className="truncate">{attachment.file_name}</span>
            {saveButton}
          </div>
          {dataUrl ? (
            <audio src={dataUrl} controls className="w-full h-8" />
          ) : (
            <div className="w-full h-8 rounded skeleton animate-shimmer" />
          )}
        </div>
      );
    }

    return (
      <div
        ref={containerRef}
        className="mt-1.5 max-w-sm p-3 rounded-lg bg-dc-sidebar border border-white/10 flex items-center gap-3 hover:border-white/20 transition-colors"
      >
        <div className="w-10 h-10 rounded-md bg-dc-rail flex items-center justify-center text-dc-blurple shrink-0">
          {isImage ? (
            <ImageIcon className="w-5 h-5" />
          ) : isVideo ? (
            <Film className="w-5 h-5" />
          ) : isAudio ? (
            <Music className="w-5 h-5" />
          ) : (
            <FileText className="w-5 h-5" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-[#00a8fc] truncate">{attachment.file_name}</div>
          <div className={`text-xs ${error ? "text-dc-red" : "text-dc-muted"}`}>
            {error ?? formatSize(attachment.size_bytes)}
          </div>
        </div>
        <button
          onClick={handleSave}
          disabled={saving || !!error}
          title="Downloads\DirectCord に保存"
          className="p-2 rounded-md hover:bg-dc-hover text-dc-muted hover:text-white transition-colors shrink-0 disabled:opacity-40"
        >
          <Download className={`w-4 h-4 ${saving ? "animate-bounce" : ""}`} />
        </button>
      </div>
    );
  }
);
