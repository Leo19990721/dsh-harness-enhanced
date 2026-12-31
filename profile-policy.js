import { lstatSync } from 'node:fs';
import { join } from 'node:path';

// The office installer writes {"office":true} before activation. Presence is
// sufficient: a damaged, unreadable or linked marker must never widen access.
// Only a missing marker selects personal defaults. Don't follow marker links.
export function isOfficeProfile(dir = process.env.DSH_PROFILE_DIR) {
  if (!dir) return false;
  try {
    lstatSync(join(dir, 'office-profile.json'));
    return true;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}
