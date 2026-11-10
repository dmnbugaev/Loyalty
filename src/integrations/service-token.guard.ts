import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { timingSafeEqual } from "node:crypto";

/**
 * Authenticates website backends: X-Service-Token must match the token of
 * the network named by ?tenantSlug=. Tokens live in env per network; a
 * missing or wrong token is a uniform 401 (no hints).
 */
@Injectable()
export class ServiceTokenGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const slug = (request.query?.tenantSlug ?? request.body?.tenantSlug) as string | undefined;
    const presented = request.headers?.["x-service-token"];
    if (typeof presented !== "string" || !slug) {
      throw new HttpException("Unauthorized", HttpStatus.UNAUTHORIZED);
    }
    const tokens = this.config.getOrThrow<Record<string, string>>("serviceTokens.tokens");
    const expected = tokens[slug];
    if (!expected || slug === "") {
      throw new NotFoundException("Unknown network");
    }
    const a = Buffer.from(presented);
    const b = Buffer.from(expected);
    const same = a.length === b.length && timingSafeEqual(a, b);
    if (!same) {
      throw new HttpException("Unauthorized", HttpStatus.UNAUTHORIZED);
    }
    request.serviceTenantSlug = slug;
    return true;
  }
}
