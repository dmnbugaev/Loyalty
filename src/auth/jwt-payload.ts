import type { AuthenticatedEmployee } from "./decorators/current-employee.decorator.js";

/** JWT claims: `sub` carries the employee id (jsonwebtoken convention). */
export type JwtPayload = Omit<AuthenticatedEmployee, "id"> & { sub: string };
