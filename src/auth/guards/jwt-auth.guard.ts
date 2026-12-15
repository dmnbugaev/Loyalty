import {
  Inject,
  Injectable,
  type CanActivate,
  type ExecutionContext,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { and, eq } from "drizzle-orm";
import { DB, type Db } from "../../database/database.module.js";
import { employees } from "../../database/schema.js";
import { PUBLIC_KEY } from "../decorators/public.decorator.js";
import type { JwtPayload } from "../jwt-payload.js";

function bearerToken(header: unknown): string | null {
  if (typeof header !== "string") return null;
  const [scheme, token] = header.split(" ");
  return scheme === "Bearer" && token ? token : null;
}

/**
 * Verifies the JWT signature, then attaches the current active employee row.
 * Role, tenant and profile changes apply immediately to previously issued tokens.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
    @Inject(DB) private readonly db: Db,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest();
    const token = bearerToken(request.headers?.authorization);
    if (!token) throw new UnauthorizedException();

    let payload: JwtPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtPayload>(token);
    } catch {
      throw new UnauthorizedException();
    }
    if (!payload?.sub || typeof payload.sub !== "string") {
      throw new UnauthorizedException();
    }

    const [row] = await this.db
      .select({
        id: employees.id,
        login: employees.login,
        fullName: employees.fullName,
        role: employees.role,
        tenantId: employees.tenantId,
      })
      .from(employees)
      .where(and(eq(employees.id, payload.sub), eq(employees.status, "active")))
      .limit(1);
    // Unknown, deleted or disabled employee: token no longer valid.
    if (!row) throw new UnauthorizedException();

    request.employee = {
      id: row.id,
      login: row.login,
      fullName: row.fullName,
      role: row.role as JwtPayload["role"],
      tenantId: row.tenantId,
    };
    return true;
  }
}
