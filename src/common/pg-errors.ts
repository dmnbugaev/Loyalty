/**
 * Drizzle/postgres.js wrap constraint violations in error cause chains;
 * walk them to find the original PostgreSQL error code.
 */
export function isUniqueViolation(error: unknown): boolean {
  return uniqueViolationConstraint(error) !== null;
}

/** Constraint name of a unique violation (e.g. "members_tenant_phone_key"), or null. */
export function uniqueViolationConstraint(error: unknown): string | null {
  let current: unknown = error;
  while (current instanceof Error) {
    if ("code" in current && (current as { code?: string }).code === "23505") {
      const node = current as { constraint?: string; constraint_name?: string };
      return node.constraint ?? node.constraint_name ?? null;
    }
    current = (current as Error & { cause?: unknown }).cause ?? null;
  }
  return null;
}
