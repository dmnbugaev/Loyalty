import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, Post, Put, Res } from "@nestjs/common";
import { Public } from "../auth/decorators/public.decorator.js";
import { MsVendorAppService } from "./ms-vendor-app.service.js";

/**
 * Vendor API 1.0 lifecycle callbacks (MoySklad → us, Bearer JWT signed with
 * the app secret) plus the settings iframe the owner uses to bind the
 * MoySklad account to a Loya network. Docs: dev.moysklad.ru/doc/api/vendor/1.0.
 */
@Controller()
@Public()
export class MsVendorAppController {
  constructor(private readonly vendor: MsVendorAppService) {}

  /** Activation (Install / Resume / TariffChanged / Autoprolongation). */
  @Put("api/moysklad/vendor/1.0/apps/:appId/:accountId")
  @HttpCode(HttpStatus.OK)
  async activate(
    @Headers("authorization") authorization: string | undefined,
    @Param("appId") appId: string,
    @Param("accountId") accountId: string,
    @Body() body: Record<string, unknown>,
  ): Promise<{ status: string }> {
    this.vendor.verifyVendorJwt(authorization);
    return this.vendor.activate(accountId, body ?? {});
  }

  /** Deactivation (Uninstall / Suspend); settings survive both. */
  @Delete("api/moysklad/vendor/1.0/apps/:appId/:accountId")
  @HttpCode(HttpStatus.OK)
  async deactivate(
    @Headers("authorization") authorization: string | undefined,
    @Param("appId") appId: string,
    @Param("accountId") accountId: string,
    @Body() body: Record<string, unknown>,
  ): Promise<void> {
    this.vendor.verifyVendorJwt(authorization);
    await this.vendor.deactivate(accountId, body ?? {});
  }

  /** Optional status probe (currently unused by MoySklad). */
  @Get("api/moysklad/vendor/1.0/apps/:appId/:accountId")
  async status(
    @Headers("authorization") authorization: string | undefined,
    @Param("appId") appId: string,
    @Param("accountId") accountId: string,
  ): Promise<{ status: string }> {
    this.vendor.verifyVendorJwt(authorization);
    return this.vendor.status(accountId);
  }

  /**
   * The settings iframe (descriptor main window). MoySklad opens it with
   * ?contextKey=… — the page exchanges it for the account context, offers
   * the networks configured on our side, and binds one. Must be embeddable
   * in the MoySklad web UI, so the global X-Frame-Options: DENY is replaced
   * with a frame-ancestors CSP for this route only.
   */
  @Get("ms-app/settings")
  async settingsPage(
    @Res({ passthrough: true }) res: { removeHeader: (name: string) => void; setHeader: (name: string, value: string) => void },
  ): Promise<string> {
    res.removeHeader("X-Frame-Options");
    res.setHeader(
      "Content-Security-Policy",
      "frame-ancestors 'self' https://online.moysklad.ru https://apps.moysklad.ru",
    );
    return settingsPageHtml();
  }

  /** contextKey → account context (server-side, via apps-api). */
  @Post("ms-app/settings/context")
  @HttpCode(HttpStatus.OK)
  async exchangeContext(@Body() body: { contextKey?: string }) {
    if (!body?.contextKey) return { error: "Требуется contextKey" };
    const context = await this.vendor.exchangeContext(body.contextKey);
    const install = await this.vendor.loadInstall(context.accountId);
    const tenants = await this.vendor.listConfigurableTenants();
    return {
      accountId: context.accountId,
      accountName: context.accountName ?? install?.accountName ?? null,
      status: install?.status ?? null,
      linkedTenantSlug: install?.status === "Activated" ? install.tenantSlug ?? null : null,
      tenants,
      settingsToken: this.vendor.issueSettingsToken(context.accountId),
    };
  }

  /** Bind the account to a network and activate the loyalty program. */
  @Post("ms-app/settings/apply")
  @HttpCode(HttpStatus.OK)
  async applySettings(@Body() body: { accountId?: string; tenantSlug?: string; settingsToken?: string }) {
    if (!body?.accountId || !body?.tenantSlug || !body?.settingsToken) {
      return { error: "Нужны accountId, tenantSlug и settingsToken" };
    }
    return this.vendor.applySettings(body.accountId, body.tenantSlug, body.settingsToken);
  }
}

/** Minimal dependency-free iframe page (single file, no build step). */
function settingsPageHtml(): string {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Лоя — настройка кассы МойСклад</title>
<style>
  :root { color-scheme: light; }
  body { font: 15px/1.5 -apple-system, "Segoe UI", Roboto, sans-serif; margin: 0; background: #f6f7f9; color: #1c2733; }
  .card { max-width: 560px; margin: 48px auto; background: #fff; border-radius: 12px; padding: 28px 32px; box-shadow: 0 2px 10px rgb(16 24 40 / 8%); }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { margin: 6px 0 14px; color: #5a6a7a; }
  label { display: block; margin: 14px 0 6px; font-weight: 600; }
  select { width: 100%; padding: 10px; border: 1px solid #ccd6e0; border-radius: 8px; font-size: 15px; background: #fff; }
  button { margin-top: 20px; width: 100%; padding: 11px; border: 0; border-radius: 8px; background: #2f6fed; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
  button:disabled { background: #9db8f2; cursor: default; }
  .ok { color: #137a37; font-weight: 600; }
  .err { color: #b3261e; }
  .hidden { display: none; }
  code { background: #eef2f7; padding: 1px 5px; border-radius: 4px; }
</style>
</head>
<body>
<div class="card">
  <h1>Программа лояльности «Лоя»</h1>
  <p id="subtitle">Свяжите этот аккаунт МойСклад с сетью программы лояльности:
  касса начнёт показывать бонусы покупателей и списывать баллы прямо в чеке.</p>
  <div id="loading">Загрузка…</div>
  <div id="form" class="hidden">
    <label for="tenant">Сеть</label>
    <select id="tenant"></select>
    <button id="apply" type="button">Связать и включить программу</button>
    <p id="message" role="status"></p>
  </div>
</div>
<script>
(function () {
  var params = new URLSearchParams(window.location.search);
  var contextKey = params.get("contextKey");
  var loading = document.getElementById("loading");
  var form = document.getElementById("form");
  var select = document.getElementById("tenant");
  var button = document.getElementById("apply");
  var message = document.getElementById("message");
  var settingsToken = null;

  fetch("/v1/ms-app/settings/context", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contextKey: contextKey }),
  })
    .then(function (r) { return r.json(); })
    .then(function (data) {
      if (data.error) { loading.textContent = data.error; return; }
      window.__accountId = data.accountId;
      settingsToken = data.settingsToken;
      if (data.linkedTenantSlug) {
        message.textContent = "Аккаунт уже связан с сетью «" + data.linkedTenantSlug +
          "». Повторная привязка перезапишет настройку.";
        message.className = "";
      }
      if (!data.tenants || data.tenants.length === 0) {
        loading.textContent = "Нет настроенных сетей — обратитесь к администратору Лои.";
        return;
      }
      loading.className = "hidden";
      form.className = "";
      data.tenants.forEach(function (tenant) {
        var option = document.createElement("option");
        option.value = tenant.slug;
        option.textContent = tenant.name + (tenant.linkedAccountId && tenant.linkedAccountId !== data.accountId ? " (занята другим аккаунтом)" : "");
        option.disabled = Boolean(tenant.linkedAccountId) && tenant.linkedAccountId !== data.accountId;
        if (data.linkedTenantSlug === tenant.slug) option.selected = true;
        select.appendChild(option);
      });
    })
    .catch(function () { loading.textContent = "Не удалось загрузить настройку — откройте окно заново."; });

  button.addEventListener("click", function () {
    button.disabled = true;
    message.textContent = "";
    fetch("/v1/ms-app/settings/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantSlug: select.value, settingsToken: settingsToken, accountId: window.__accountId }),
    })
      .then(async function (response) {
        var data = await response.json().catch(function () { return null; });
        if (!response.ok || !data || data.ok !== true) {
          var detail = data && (response.ok ? data.error : data.message);
          throw new Error(typeof detail === "string" && detail
            ? detail
            : "Не удалось подтвердить привязку. Откройте настройки решения заново и повторите попытку.");
        }
        message.textContent = "Готово. Активируйте программу лояльности: Настройки → Скидки.";
        message.className = "ok";
      })
      .catch(function (error) {
        message.textContent = error.message;
        message.className = "err";
        button.disabled = false;
      });
  });
})();
</script>
</body>
</html>`;
}
