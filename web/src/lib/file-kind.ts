import {
  Clapperboard,
  File,
  FileArchive,
  FileCode,
  FileImage,
  FileMusic,
  FileSpreadsheet,
  FileText,
  type LucideIcon,
  PenTool,
  Presentation,
} from "lucide-react";

/** File kind: the label in the Type column and the icon in the Name column. */
export interface FileKind {
  label: string;
  icon: LucideIcon;
  /** Tailwind text color for the icon. */
  className: string;
}

const VIDEO: FileKind = { label: "Video", icon: Clapperboard, className: "text-sky-600" };
const AUDIO: FileKind = { label: "Audio", icon: FileMusic, className: "text-pink-600" };
const IMAGE: FileKind = { label: "Image", icon: FileImage, className: "text-amber-600" };
const DOCUMENT: FileKind = { label: "Document", icon: FileText, className: "text-red-600" };
const ARCHIVE: FileKind = { label: "Archive", icon: FileArchive, className: "text-stone-500" };
const SPREADSHEET: FileKind = {
  label: "Spreadsheet",
  icon: FileSpreadsheet,
  className: "text-emerald-600",
};
const PRESENTATION: FileKind = {
  label: "Presentation",
  icon: Presentation,
  className: "text-orange-600",
};
const CODE: FileKind = { label: "Code", icon: FileCode, className: "text-violet-600" };
const DESIGN: FileKind = { label: "Design", icon: PenTool, className: "text-purple-600" };
const GENERIC: FileKind = { label: "File", icon: File, className: "text-muted-foreground" };

const BY_EXTENSION: Record<string, FileKind> = {
  mp4: VIDEO,
  mov: VIDEO,
  mkv: VIDEO,
  webm: VIDEO,
  avi: VIDEO,
  m4v: VIDEO,
  wmv: VIDEO,
  mp3: AUDIO,
  wav: AUDIO,
  flac: AUDIO,
  ogg: AUDIO,
  oga: AUDIO,
  m4a: AUDIO,
  aac: AUDIO,
  opus: AUDIO,
  png: IMAGE,
  jpg: IMAGE,
  jpeg: IMAGE,
  gif: IMAGE,
  webp: IMAGE,
  svg: IMAGE,
  bmp: IMAGE,
  heic: IMAGE,
  heif: IMAGE,
  avif: IMAGE,
  tif: IMAGE,
  tiff: IMAGE,
  pdf: DOCUMENT,
  doc: DOCUMENT,
  docx: DOCUMENT,
  txt: DOCUMENT,
  md: DOCUMENT,
  rtf: DOCUMENT,
  epub: DOCUMENT,
  odt: DOCUMENT,
  zip: ARCHIVE,
  rar: ARCHIVE,
  "7z": ARCHIVE,
  tar: ARCHIVE,
  gz: ARCHIVE,
  bz2: ARCHIVE,
  xz: ARCHIVE,
  xls: SPREADSHEET,
  xlsx: SPREADSHEET,
  csv: SPREADSHEET,
  ods: SPREADSHEET,
  ppt: PRESENTATION,
  pptx: PRESENTATION,
  key: PRESENTATION,
  odp: PRESENTATION,
  js: CODE,
  mjs: CODE,
  cjs: CODE,
  ts: CODE,
  tsx: CODE,
  jsx: CODE,
  py: CODE,
  go: CODE,
  rs: CODE,
  java: CODE,
  c: CODE,
  h: CODE,
  cpp: CODE,
  hpp: CODE,
  cs: CODE,
  rb: CODE,
  php: CODE,
  swift: CODE,
  css: CODE,
  scss: CODE,
  html: CODE,
  htm: CODE,
  json: CODE,
  xml: CODE,
  yaml: CODE,
  yml: CODE,
  toml: CODE,
  sh: CODE,
  sql: CODE,
  fig: DESIGN,
  psd: DESIGN,
  ai: DESIGN,
  sketch: DESIGN,
  xd: DESIGN,
  eps: DESIGN,
};

/** Kind from the filename extension first, the mime type as a fallback. */
export function fileKind(filename: string, mimeType: string): FileKind {
  const dot = filename.lastIndexOf(".");
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : "";
  const byExt = BY_EXTENSION[ext];
  if (byExt) return byExt;
  const mime = mimeType.toLowerCase();
  if (mime.startsWith("video/")) return VIDEO;
  if (mime.startsWith("audio/")) return AUDIO;
  if (mime.startsWith("image/")) return IMAGE;
  if (mime.includes("spreadsheet") || mime.includes("excel") || mime === "text/csv") {
    return SPREADSHEET;
  }
  if (mime.includes("presentation") || mime.includes("powerpoint")) return PRESENTATION;
  if (mime.includes("zip") || mime.includes("tar") || mime.includes("rar") || mime.includes("7z")) {
    return ARCHIVE;
  }
  if (
    mime === "application/pdf" ||
    mime.startsWith("text/") ||
    mime.includes("msword") ||
    mime.includes("wordprocessingml")
  ) {
    return DOCUMENT;
  }
  if (mime === "application/json" || mime.includes("javascript") || mime.includes("typescript")) {
    return CODE;
  }
  return GENERIC;
}
