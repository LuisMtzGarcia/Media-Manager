import {
  Controller,
  Post,
  Body,
  Get,
  Headers,
  Query,
  Module,
  UnauthorizedException,
  BadRequestException,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { Diagnostics, authorized, query } from "../../packages/core/diagnostics";
import { z } from "zod";
import { Requests } from "../../packages/core/requests";
import { command } from "../../packages/core/controls";
import { State } from "../../packages/core/state";
import { log } from "../../packages/core/log";
@Controller("v1")
class Dashboard {
  private readonly state = new State();
  private readonly diagnostics = new Diagnostics(this.state);
  @Get("diagnostics")
  async read(@Headers("authorization") header: string, @Query() input: unknown) {
    if (!authorized(header)) throw new UnauthorizedException();
    const parsed = query.safeParse(input);
    if (!parsed.success || (parsed.data.view === "trace" && !parsed.data.trace))
      throw new BadRequestException();
    return this.diagnostics.report(parsed.data);
  }
  @Post("searches")
  async searches(@Headers("authorization") header: string, @Body() input: unknown) {
    if (
      !authorized(header, process.env.OPERATOR_TOKEN ?? "") ||
      process.env.OPERATOR_TOKEN === process.env.DASHBOARD_TOKEN
    )
      throw new UnauthorizedException();
    const parsed = z
      .object({ id: z.uuid(), command: z.string().trim().max(500).regex(command) })
      .strict()
      .safeParse(input);
    if (!parsed.success) throw new BadRequestException();
    return new Requests(this.state).handle("local", "api-" + parsed.data.id, parsed.data.command);
  }
  async onModuleDestroy() {
    await this.state.close();
  }
}
@Module({ controllers: [Dashboard] })
class Api {}
export async function serve(port = 3210) {
  if (!process.env.DASHBOARD_TOKEN) throw Error("AUTH_REQUIRED");
  const app = await NestFactory.create(Api, { logger: false, abortOnError: false });
  app.enableShutdownHooks();
  await app.listen(port, "127.0.0.1");
  log("STARTED", undefined, "api");
  return app;
}
