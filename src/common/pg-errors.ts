/**
 * Drizzle/postgres.js wrap constraint violations in error cause chains;
 * walk them to find the original PostgreSQL error code.
 */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    if ("code" in current && (current as { code?: string }).code === "23505") {
      return true;
    }
    current = (current as Error & { cause?: unknown }).cause ?? null;
  }
  return false;
}
