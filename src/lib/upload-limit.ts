/**
 * The largest upload the app accepts.
 *
 * Vercel refuses a request body over 4.5 MB before the app sees it, and answers
 * with something other than JSON. Stopping at 4 MB leaves room for the rest of
 * the form and lets the app explain the refusal itself.
 *
 * Shared by the browser, which checks before sending, and the endpoints, which
 * cannot trust that it did.
 *
 * @see docs/REQUIREMENTS.md FR-3
 * @module
 */

/** Four megabytes. Roughly 40,000 rows of CSV. */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

/** The same limit, for messages. */
export const MAX_UPLOAD_LABEL = '4 MB';
