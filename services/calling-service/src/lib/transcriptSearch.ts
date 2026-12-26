/**
 * Transcript index and search are off for launch (D-016, CAL-174): the outcome
 * is saved before a deal is won, so searching for won calls finds almost nothing.
 * To bring them back: update the outcome when a deal changes, and check that the
 * embedding model still exists. A constant, not a setting, so that this isn't
 * skipped. `: boolean` keeps the code behind it compiled and checked.
 */
export const TRANSCRIPT_SEARCH_ENABLED: boolean = false;
