// A lender is ON a note only once their funds have CLEARED. Before that, a
// registration is just a commitment: it shows as "Pending" while the note is
// still Open (they can still send funds or back out) and is not part of the
// note at all once funding has closed.
export function isPendingFunding(
  p: { funding_cleared: boolean | null },
  noteStatus: string | null | undefined,
): boolean {
  return !p.funding_cleared && noteStatus === "Open";
}

// Whether the lender should see this position at all: cleared, or still
// pending on an Open note.
export function isVisibleToLender(
  p: { funding_cleared: boolean | null },
  noteStatus: string | null | undefined,
): boolean {
  return Boolean(p.funding_cleared) || isPendingFunding(p, noteStatus);
}
