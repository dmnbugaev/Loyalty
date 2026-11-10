import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { Public } from "../auth/decorators/public.decorator.js";
import type { Request } from "express";
import { IsOptional, IsString, Length, Matches } from "class-validator";
import { listTenantFilter } from "../common/tenant-scope.js";
import { IdentityRequestsService } from "./identity-requests.service.js";

class MiniAppIdentityRequestDto {
  @IsString()
  @Matches(/^[a-z0-9-]+$/)
  tenantSlug!: string;

  @IsString()
  @Length(100, 8192)
  initData!: string;

  @IsString()
  @Length(6, 20)
  phone!: string;
}

class ReviewDto {
  @IsOptional()
  @IsString()
  @Length(3, 300)
  note?: string;
}

@Controller()
export class IdentityRequestsController {
  constructor(
    private readonly identityRequests: IdentityRequestsService,
    private readonly rate: RateLimitService,
  ) {}

  /** Mini App integration: signed initData + claimed phone → pending request. */
  @Public()
  @Post("integrations/miniapp/identity-requests")
  async createFromMiniApp(
    @Body() dto: MiniAppIdentityRequestDto,
    @Ip() ip: string,
    @Req() request: Request,
  ) {
    // Cheap per-IP limiter against request flooding.
    if (!this.rate.hit(`idreq-ip:${ip}`, 20, 60 * 60 * 1000)) {
      throw new HttpException("Too many requests", HttpStatus.TOO_MANY_REQUESTS);
    }
    void request;
    return this.identityRequests.createFromMiniApp(dto);
  }

  @Get("identity-requests")
  @Roles("super_admin", "tenant_admin", "manager")
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("tenantId") tenantId?: string,
    @Query("status") status?: string,
  ) {
    return this.identityRequests.list(listTenantFilter(actor, tenantId), status);
  }

  /** Binding grants OTP delivery — tenant admins verify the person in store. */
  @Post("identity-requests/:id/approve")
  @HttpCode(HttpStatus.OK)
  @Roles("super_admin", "tenant_admin")
  async approve(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: ReviewDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    return this.identityRequests.approve(id, actor, dto.note);
  }

  @Post("identity-requests/:id/reject")
  @HttpCode(HttpStatus.OK)
  @Roles("super_admin", "tenant_admin")
  async reject(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: ReviewDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    await this.identityRequests.reject(id, actor, dto.note);
    return { id, status: "rejected" };
  }
}
