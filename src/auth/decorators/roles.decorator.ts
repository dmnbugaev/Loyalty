import { SetMetadata } from "@nestjs/common";
import { type EmployeeRole } from "../roles.js";

export const ROLES_KEY = "employeeRoles";

/** Roles allowed on the route; super_admin passes every check. */
export const Roles = (...roles: EmployeeRole[]) => SetMetadata(ROLES_KEY, roles);
