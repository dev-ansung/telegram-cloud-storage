import type { FileKind } from "@/lib/file-kind";
import { cn } from "@/lib/utils";

/** Small colored file-type icon. Visual only — it never changes the actions. */
export function FileTypeIcon({
  kind,
  className,
}: {
  kind: FileKind;
  className?: string;
}) {
  const Icon = kind.icon;
  return <Icon aria-hidden="true" className={cn("size-4 shrink-0", kind.className, className)} />;
}
