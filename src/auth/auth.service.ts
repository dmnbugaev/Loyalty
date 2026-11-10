import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { verify, hash } from "@node-rs/argon2";
import { randomBytes } from "node:crypto";
import type { EmployeeRow } from "../employees/employees.service.js";
import { EmployeesService, type LoginMeta } from "../employees/employees.service.js";
import { RateLimitService } from "./rate-limit.service.js";
import type { JwtPayload } from "./jwt-payload.js";
import type { LoginDto } from "./dto/login.dto.js";

/** Generic message: never reveals whether the login exists. */
const INVALID_CREDENTIALS = "Invalid login or password";

export interface EmployeeDto {
  id: string;
  login: string;
  fullName: string;
  role: EmployeeRow["role"];
  tenantId: string | null;
  status: string;
}

export interface LoginResult {
  accessToken: string;
  employee: EmployeeDto;
}

/** Argon2 hash of random bytes, verified for unknown logins to equalize timing. */
let dummyHash: string | undefined;

@Injectable()
export class AuthService {
  constructor(
    private readonly jwt: JwtService,
    private readonly employees: EmployeesService,
    private readonly rate: RateLimitService,
    private readonly config: ConfigService,
  ) {}

  async login(dto: LoginDto, meta: LoginMeta): Promise<LoginResult> {
    const login = dto.login.trim().toLowerCase();
    const limit = this.config.getOrThrow<number>("authRateLimit.max");
    const windowMs = this.config.getOrThrow<number>("authRateLimit.windowMs");
    const bucket = `login:${meta.ip ?? "unknown"}:${login}`;
    if (!this.rate.hit(bucket, limit, windowMs)) {
      throw new HttpException("Too many login attempts", HttpStatus.TOO_MANY_REQUESTS);
    }

    const found = await this.employees.findByLoginWithTenant(login);
    const employee = found?.employee;
    const passwordOk = employee
      ? await verify(employee.passwordHash, dto.password)
      : await verify(await this.dummy(), dto.password);

    if (!employee || !passwordOk) {
      if (employee) {
        await this.employees.recordLogin(employee.id, meta, false);
      }
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    if (employee.status !== "active") {
      await this.employees.recordLogin(employee.id, meta, false);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    if (found?.tenantStatus === "suspended") {
      throw new ForbiddenException("Network is suspended");
    }

    const payload: JwtPayload = {
      sub: employee.id,
      login: employee.login,
      fullName: employee.fullName,
      role: employee.role as JwtPayload["role"],
      tenantId: employee.tenantId,
    };
    const accessToken = await this.jwt.signAsync(payload);
    await this.employees.recordLogin(employee.id, meta, true);
    return { accessToken, employee: toDto(employee) };
  }

  /** Fresh row on every call so role/status changes apply immediately. */
  async me(employeeId: string): Promise<EmployeeDto> {
    const employee = await this.employees.findById(employeeId);
    if (!employee || employee.status !== "active") {
      throw new UnauthorizedException();
    }
    return toDto(employee);
  }

  private async dummy(): Promise<string> {
    dummyHash ??= await hash(randomBytes(32).toString("hex"), {
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    return dummyHash;
  }
}

function toDto(row: EmployeeRow): EmployeeDto {
  return {
    id: row.id,
    login: row.login,
    fullName: row.fullName,
    role: row.role,
    tenantId: row.tenantId,
    status: row.status,
  };
}
