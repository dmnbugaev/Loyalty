/**
 * class-transformer instantiates DTO classes with every declared field
 * defined (absent ones as `undefined`, useDefineForClassFields), so a plain
 * Object.keys(dto) over-reports what the caller actually sent. These helpers
 * keep only the fields that were present in the request — the audit log must
 * show real changes, not the DTO's shape.
 */
export function definedEntries(dto: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(dto).filter(([, value]) => value !== undefined),
  );
}

export function definedKeys(dto: object): string[] {
  return Object.keys(definedEntries(dto));
}
