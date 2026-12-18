import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";
import { RateLimitService } from "../auth/rate-limit.service.js";

/**
 * Authenticates the MoySklad POS calling our Loyalty API 1.0 endpoints
 * (/v1/ms-loyalty/:tenant/…): the Lognex-Discount-API-Auth-Token header must
 * match the per-network key from env (LOYALTY_API_KEY_<SLUG>); the tenant is
 * selected by the :tenant path segment — the base URL configured on the
 * MoySklad account includes it. A missing or wrong token is a uniform 401,
 * an unknown network is a 404 — no hints, same semantics as the webhook
 * secret and the service-token guard.
 */
@Injectable()
export class LoyaltyApiGuard implements CanActivate {
  private readonly logger = new Logger(LoyaltyApiGuard.name);

  constructor(private readonly rate: RateLimitService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    // All POS traffic comes from MoySklad's servers (shared egress IPs), so
    // the ceiling is generous: ~6 receipts/min sustained network-wide.
    if (!this.rate.hit("loyaltyapi:ip", 6000, 60 * 60 * 1000)) {
      throw new HttpException("Too many requests", HttpStatus.TOO_MANY_REQUESTS);
    }
    const tenantSlug = request.params?.tenant;
    const presented = request.headers?.["lognex-discount-api-auth-token"];
    if (typeof presented !== "string" || typeof tenantSlug !== "string" || tenantSlug === "") {
      // POS misconfiguration shows up at the cashier as "ничего не найдено":
      // log the source so the till can be fixed without guessing.
      this.logger.warn(
        `POS auth reject (no token): ${request.method} ${request.originalUrl} from ${request.ip}`,
      );
      throw new HttpException("Unauthorized", HttpStatus.UNAUTHORIZED);
    }
    const name = `LOYALTY_API_KEY_${tenantSlug.toUpperCase().replace(/-/g, "_")}`;
    const expected = process.env[name];
    if (!expected) {
      this.logger.warn(`POS auth reject (unknown network ${tenantSlug}): ${request.method} ${request.originalUrl} from ${request.ip}`);
      throw new NotFoundException("Unknown network");
    }
    const a = Buffer.from(presented);
    const b = Buffer.from(expected);
    const same = a.length === b.length && timingSafeEqual(a, b);
    if (!same) {
      this.logger.warn(
        `POS auth reject (bad token, len ${presented.length}): ${request.method} ${request.originalUrl} from ${request.ip}`,
      );
      throw new HttpException("Unauthorized", HttpStatus.UNAUTHORIZED);
    }
    request.loyaltyTenantSlug = tenantSlug;
    return true;
  }
}
