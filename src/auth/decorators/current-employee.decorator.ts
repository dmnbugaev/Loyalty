import { type ExecutionContext, createParamDecorator } from "@nestjs/common";
import type { EmployeeRole } from "../roles.js";

export interface AuthenticatedEmployee {
  id: string;
  login: string;
  fullName: string;
  role: EmployeeRole;
  /** Null only for platform super admins. */
  tenantId: string | null;
}

export const CurrentEmployee = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedEmployee =>
    ctx.switchToHttp().getRequest().employee,
);
