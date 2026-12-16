export interface ExportSegment {
  text: string;
  translation?: string;
  speaker?: string;
  alreadyChinese?: boolean;
  startSec?: number;
  endSec?: number;
  timestamp?: number;
}

export function clockText(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    pad(Math.floor(ms / 3600000)) +
    ":" +
    pad(Math.floor(ms / 60000) % 60) +
    ":" +
    pad(Math.floor(ms / 1000) % 60) +
    "," +
    String(ms % 1000).padStart(3, "0")
  );
}

export function buildPlainText(segments: ExportSegment[]): string {
  return segments
    .map((s) => {
      const prefix = s.speaker ? `[说话人${s.speaker}] ` : "";
      return s.alreadyChinese || !s.translation ? `${prefix}${s.text}` : `${prefix}${s.translation}\n${s.text}`;
    })
    .join("\n\n");
}

export function buildSRT(segments: ExportSegment[]): string {
  if (segments.length === 0) return "";
  const baseTs = segments[0].timestamp || Date.now() / 1000;
  return segments
    .map((seg, i) => {
      const start = Math.max(0, (seg.timestamp || baseTs) - baseTs);
      const nextTs = segments[i + 1]?.timestamp;
      const end = nextTs ? Math.max(start + 1.2, nextTs - baseTs) : start + 4.0;
      const prefix = seg.speaker ? `[说话人${seg.speaker}] ` : "";
      const body =
        seg.alreadyChinese || !seg.translation ? `${prefix}${seg.text}` : `${prefix}${seg.translation}\n${seg.text}`;
      return `${i + 1}\n${clockText(seg.startSec ?? start)} --> ${clockText(seg.endSec ?? end)}\n${body}\n`;
    })
    .join("\n");
}

export function timestampSlug(): string {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(
    d.getHours()
  ).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
}

export function downloadFile(content: string, filename: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
