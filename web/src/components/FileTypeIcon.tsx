import type { FileKind } from "@/lib/file-kind";
import { cn } from "@/lib/utils";

/** File-type icon in a soft colored tile. Visual only — it never changes the actions. */
export function FileTypeIcon({
  kind,
  className,
}: {
  kind: FileKind;
  className?: string;
}) {
  const Icon = kind.icon;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-9 shrink-0 items-center justify-center rounded-[0.7rem]",
        kind.className,
        className,
      )}
    >
      <Icon className="size-4.5" />
    </span>
  );
}
