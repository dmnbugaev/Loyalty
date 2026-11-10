import {
  ForbiddenException,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { ROLES_KEY } from "../decorators/roles.decorator.js";
import type { AuthenticatedEmployee } from "../decorators/current-employee.decorator.js";
import type { EmployeeRole } from "../roles.js";

/** Coarse role gate; resource-specific checks stay in services. */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<EmployeeRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!roles || roles.length === 0) return true;

    const employee = context.switchToHttp().getRequest()
      .employee as AuthenticatedEmployee | undefined;
    if (!employee) throw new ForbiddenException();
    if (employee.role === "super_admin") return true;
    if (roles.includes(employee.role)) return true;
    throw new ForbiddenException();
  }
}
