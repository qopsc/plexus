/**
 * Google rejects thought signatures it did not issue, and a conversation can
 * reach this API carrying another provider's (after a failover, for example).
 * Signatures are tagged on the way out so only Google's own are replayed. The
 * tagged value stays valid base64, which Gemini-format clients check for.
 */
const TAG = 'plexus-interactions:';

/** Google's documented value for function calls that have no signature to replay. */
export const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

export function tagInteractionsSignature(signature: string): string {
  return Buffer.from(TAG + signature).toString('base64');
}

/** The original signature, or undefined when it did not come from this API. */
export function untagInteractionsSignature(tagged: string | undefined): string | undefined {
  if (!tagged) return undefined;
  const decoded = Buffer.from(tagged, 'base64').toString('utf8');
  return decoded.startsWith(TAG) ? decoded.slice(TAG.length) || undefined : undefined;
}
