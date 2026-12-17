/**
 * Loose views over the MoySklad Loyalty API 1.0 request bodies. The global
 * ValidationPipe never sees these (bodies arrive as `unknown` and MoySklad
 * sends fields we do not whitelist), so parsing and validation happen here
 * and in the service — the spec shapes are trusted, everything else is
 * ignored.
 */

export interface MsMeta {
  href?: string;
  id?: string;
  type?: string;
}

export interface MsCounterpartyPayload {
  retailStore?: { meta?: MsMeta; name?: string };
  meta?: MsMeta;
  name?: string;
  discountCardNumber?: string;
  phone?: string;
  email?: string;
  legalFirstName?: string;
  legalMiddleName?: string;
  legalLastName?: string;
  birthDate?: string;
  sex?: string;
  syncId?: string;
  statusCheck?: string;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Reads meta.id out of a nested entity object ({retailStore, meta, …}). */
export function metaIdOf(container: unknown, key: string): string | undefined {
  const nested = asRecord(asRecord(container)?.[key]);
  return asString(asRecord(nested?.meta)?.id);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/**
 * Splits a MoySklad display name ("Фамилия Имя Отчество") into member name
 * parts. Explicit legal* fields win when MoySklad sends them.
 */
export function namePartsFromPayload(payload: MsCounterpartyPayload): {
  lastName: string | null;
  firstName: string | null;
  middleName: string | null;
} {
  const explicit = {
    lastName: payload.legalLastName ?? null,
    firstName: payload.legalFirstName ?? null,
    middleName: payload.legalMiddleName ?? null,
  };
  if (explicit.lastName || explicit.firstName) return explicit;
  const parts = (payload.name ?? "").trim().split(/\s+/).filter(Boolean);
  return {
    lastName: parts[0] ?? null,
    firstName: parts[1] ?? null,
    middleName: parts[2] ?? null,
  };
}

export function fullNameOf(member: {
  lastName: string | null;
  firstName: string | null;
  middleName: string | null;
}): string | null {
  const name = [member.lastName, member.firstName, member.middleName]
    .filter((part): part is string => Boolean(part))
    .join(" ");
  return name !== "" ? name : null;
}
