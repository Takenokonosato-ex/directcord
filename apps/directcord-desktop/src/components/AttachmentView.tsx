import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Download, FileText, Film, Music, Image as ImageIcon } from "lucide-react";
import type { AttachmentDto } from "../types";

interface Props {
  attachment: AttachmentDto;
  onImageClick?: (dataUrl: string, fileName: string) => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const AttachmentView: React.FC<Props> = ({ attachment, onImageClick }) => {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isImage = attachment.mime_type.startsWith("image/");
  const isVideo = attachment.mime_type.startsWith("video/");
  const isAudio = attachment.mime_type.startsWith("audio/");

  useEffect(() => {
    if (!isImage && !isVideo && !isAudio) return;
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
  }, [attachment.file_id, attachment.mime_type, isImage, isVideo, isAudio]);

  const handleDownload = async () => {
    try {
      let url = dataUrl;
      if (!url) {
        const b64 = await invoke<string>("read_attachment_base64", {
          fileId: attachment.file_id,
        });
        url = `data:${attachment.mime_type || "application/octet-stream"};base64,${b64}`;
      }
      const a = document.createElement("a");
      a.href = url;
      a.download = attachment.file_name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch {
      setError("ダウンロードに失敗しました");
    }
  };

  if (isImage && dataUrl) {
    return (
      <div className="mt-1.5 inline-block max-w-md">
        <img
          src={dataUrl}
          alt={attachment.file_name}
          onClick={() => onImageClick?.(dataUrl, attachment.file_name)}
          className="max-h-72 rounded-lg border border-white/10 cursor-zoom-in hover:brightness-105 transition"
        />
        <div className="flex items-center justify-between text-[11px] text-dc-muted mt-1">
          <span className="truncate max-w-[260px]">
            {attachment.file_name} ({formatSize(attachment.size_bytes)})
          </span>
          <button
            onClick={handleDownload}
            className="text-dc-muted hover:text-white inline-flex items-center gap-1 ml-2"
          >
            <Download className="w-3 h-3" /> 保存
          </button>
        </div>
      </div>
    );
  }

  if (isVideo && dataUrl) {
    return (
      <div className="mt-1.5 max-w-md">
        <video
          src={dataUrl}
          controls
          className="max-h-72 rounded-lg border border-white/10 bg-black w-full"
        />
        <div className="flex items-center justify-between text-[11px] text-dc-muted mt-1">
          <span className="truncate">
            {attachment.file_name} ({formatSize(attachment.size_bytes)})
          </span>
          <button
            onClick={handleDownload}
            className="text-dc-muted hover:text-white inline-flex items-center gap-1 ml-2"
          >
            <Download className="w-3 h-3" /> 保存
          </button>
        </div>
      </div>
    );
  }

  if (isAudio && dataUrl) {
    return (
      <div className="mt-1.5 max-w-sm p-2.5 rounded-lg bg-dc-sidebar border border-white/10">
        <div className="text-xs text-white mb-1.5 truncate">{attachment.file_name}</div>
        <audio src={dataUrl} controls className="w-full h-8" />
      </div>
    );
  }

  return (
    <div className="mt-1.5 max-w-sm p-3 rounded-lg bg-dc-sidebar border border-white/10 flex items-center gap-3">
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
        <div className="text-xs text-dc-muted">
          {error ?? formatSize(attachment.size_bytes)}
        </div>
      </div>
      <button
        onClick={handleDownload}
        title="ファイルを保存"
        className="p-2 rounded-md hover:bg-dc-hover text-dc-muted hover:text-white transition-colors shrink-0"
      >
        <Download className="w-4 h-4" />
      </button>
    </div>
  );
};
