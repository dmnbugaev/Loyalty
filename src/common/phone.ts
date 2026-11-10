import { BadRequestException } from "@nestjs/common";

/**
 * Normalizes a Russian phone number to the canonical 7XXXXXXXXXX form.
 * Accepts +7/8 prefixes, spaces, dashes and parentheses.
 */
export function normalizePhone(input: string): string {
  const digits = input.replace(/\D/g, "");
  let normalized: string;
  if (digits.length === 11 && digits.startsWith("7")) {
    normalized = digits;
  } else if (digits.length === 11 && digits.startsWith("8")) {
    normalized = `7${digits.slice(1)}`;
  } else if (digits.length === 10) {
    normalized = `7${digits}`;
  } else {
    throw new BadRequestException("Phone must be a valid Russian number");
  }
  return normalized;
}
