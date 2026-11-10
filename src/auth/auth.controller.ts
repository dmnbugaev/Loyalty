import { Body, Controller, Get, HttpCode, HttpStatus, Ip, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { CurrentEmployee, type AuthenticatedEmployee } from "./decorators/current-employee.decorator.js";
import { Public } from "./decorators/public.decorator.js";
import { AuthService } from "./auth.service.js";
import { LoginDto } from "./dto/login.dto.js";

@Controller("auth")
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post("login")
  @HttpCode(HttpStatus.OK)
  login(
    @Body() dto: LoginDto,
    @Ip() ip: string,
    @Req() request: Request,
  ) {
    return this.auth.login(dto, {
      ip,
      userAgent: request.headers["user-agent"],
    });
  }

  @Get("me")
  me(@CurrentEmployee() employee: AuthenticatedEmployee) {
    return this.auth.me(employee.id);
  }
}
