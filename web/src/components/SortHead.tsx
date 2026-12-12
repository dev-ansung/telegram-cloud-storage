import { Button } from "@/components/ui/button";
import { TableHead } from "@/components/ui/table";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";

export type SortDir = "asc" | "desc";

export interface SortState<T extends string> {
  key: T;
  dir: SortDir;
}

interface SortHeadProps<T extends string> {
  label: string;
  sortKey: T;
  sort: SortState<T>;
  onSort: (key: T) => void;
  align?: "left" | "right";
  className?: string;
}

/** Sortable table header: a ghost button with a direction arrow. */
export function SortHead<T extends string>({
  label,
  sortKey,
  sort,
  onSort,
  align = "left",
  className,
}: SortHeadProps<T>) {
  const active = sort.key === sortKey;
  const Icon = active ? (sort.dir === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <TableHead className={className}>
      <Button
        variant="ghost"
        size="sm"
        className={align === "right" ? "-mr-2 h-8 px-2 font-medium" : "-ml-2 h-8 px-2 font-medium"}
        aria-label={`Sort by ${label.toLowerCase()}`}
        onClick={() => onSort(sortKey)}
      >
        {label}
        <Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
      </Button>
    </TableHead>
  );
}
