import { Lock } from "lucide-react";

// The lender's private name for a position, shown beside the Note ID.
export function PrivateNameTag({ name }: { name: string }) {
  return (
    <span
      title="Private name: only you can see this"
      className="inline-flex min-w-0 items-center gap-1 text-sm font-medium normal-case tracking-normal text-foreground"
    >
      <Lock aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      <span className="sr-only">Private name: </span>
      <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
    </span>
  );
}
