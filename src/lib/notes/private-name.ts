// Matches participations_private_name_length in the database.
export const PRIVATE_NAME_MAX = 80;

// Limit on the free-text private notes (enforced by the save action).
export const PRIVATE_NOTES_MAX = 2000;

// The lender's private name for a position, if they chose to show it next to
// the Note ID.
export function shownPrivateName(p: {
  private_name: string | null;
  show_private_name: boolean;
}): string | null {
  return p.show_private_name ? p.private_name : null;
}
