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
import {
  annualsOverview,
  bindAnnual,
  configuredKomga,
  createAnnual,
  placeAnnual,
  setAnnualRequired,
  setAnnualStateAndSync,
} from "../../packages/core/annuals";
import { Storage } from "../../packages/core/storage";

export function annualApiError(error: unknown): never {
  if (error instanceof Error && /^[A-Z_]{3,40}$/.test(error.message))
    throw new BadRequestException(error.message);
  throw error;
}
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
  @Get("annuals")
  async annuals(@Headers("authorization") header: string, @Query() input: unknown) {
    if (!authorized(header)) throw new UnauthorizedException();
    const controlFree = (value: string) => !/[\p{Cc}\p{Cf}]/u.test(value);
    const parsed = z
      .object({
        parent: z.string().trim().min(1).max(200).refine(controlFree),
        complete: z.enum(["true", "false"]).optional(),
        selected: z.string().max(2000).refine(controlFree).optional(),
      })
      .strict()
      .safeParse(input);
    if (!parsed.success) throw new BadRequestException();
    try {
      return await annualsOverview(this.state, parsed.data.parent, {
        complete: parsed.data.complete === "true",
        selectedAnnualIds: (parsed.data.selected ?? "").split(",").filter(Boolean),
      });
    } catch (error) {
      annualApiError(error);
    }
  }
  @Post("annuals")
  async annualCommand(@Headers("authorization") header: string, @Body() input: unknown) {
    if (
      !authorized(header, process.env.OPERATOR_TOKEN ?? "") ||
      process.env.OPERATOR_TOKEN === process.env.DASHBOARD_TOKEN
    )
      throw new UnauthorizedException();
    const controlFree = (value: string) => !/[\p{Cc}\p{Cf}]/u.test(value);
    const annualId = z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9._-]+$/)
      .refine(controlFree);
    const anchor = {
      afterIssue: z.number().int().positive().max(100000).nullable().optional(),
      beforeIssue: z.number().int().positive().max(100000).nullable().optional(),
    };
    const parsed = z
      .discriminatedUnion("action", [
        z
          .object({
            action: z.literal("create"),
            id: annualId,
            parent: z.string().trim().min(1).max(200).refine(controlFree),
            annualNumber: z.number().int().positive().max(100000),
            year: z.number().int().min(1800).max(2100),
            required: z.boolean().optional(),
            orderRank: z.number().int().positive().max(100000).nullable().optional(),
            editionId: z.string().trim().min(1).max(120).nullable().optional(),
            fileName: z.string().trim().min(1).max(260).nullable().optional(),
            fileHash: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
            source: z.string().trim().min(1).max(240).refine(controlFree).optional(),
            ...anchor,
          })
          .strict(),
        z
          .object({
            action: z.literal("bind"),
            id: annualId,
            source: z.string().trim().min(1).max(260).refine(controlFree),
            expectedHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
          })
          .strict(),
        z
          .object({
            action: z.literal("place"),
            id: annualId,
            orderRank: z.number().int().positive().max(100000).nullable().optional(),
            ...anchor,
          })
          .strict(),
        z
          .object({
            action: z.literal("required"),
            id: annualId,
            required: z.boolean(),
          })
          .strict(),
        z
          .object({
            action: z.literal("state"),
            id: annualId,
            state: z.enum(["active", "cancelled", "stopped"]),
          })
          .strict(),
      ])
      .safeParse(input);
    if (!parsed.success) throw new BadRequestException();
    const data = parsed.data;
    try {
      if (data.action === "bind") {
        const storage = new Storage();
        const komga = configuredKomga(storage);
        return await bindAnnual(
          this.state,
          storage,
          {
            id: data.id,
            source: data.source,
            ...(data.expectedHash ? { expectedHash: data.expectedHash } : {}),
          },
          komga ? { komga } : {},
        );
      }
      if (data.action === "create")
        return await createAnnual(this.state, {
          id: data.id,
          parentTitle: data.parent,
          annualNumber: data.annualNumber,
          year: data.year,
          ...(data.afterIssue !== undefined ? { afterIssue: data.afterIssue } : {}),
          ...(data.beforeIssue !== undefined ? { beforeIssue: data.beforeIssue } : {}),
          ...(data.required !== undefined ? { required: data.required } : {}),
          ...(data.orderRank !== undefined ? { orderRank: data.orderRank } : {}),
          ...(data.editionId !== undefined ? { editionId: data.editionId } : {}),
          ...(data.fileName !== undefined ? { fileName: data.fileName } : {}),
          ...(data.fileHash !== undefined ? { fileHash: data.fileHash } : {}),
          source: data.source ?? "api",
        });
      if (data.action === "place")
        return await placeAnnual(
          this.state,
          data.id,
          {
            ...(data.afterIssue !== undefined ? { afterIssue: data.afterIssue } : {}),
            ...(data.beforeIssue !== undefined ? { beforeIssue: data.beforeIssue } : {}),
          },
          data.orderRank !== undefined ? { orderRank: data.orderRank } : {},
        );
      if (data.action === "state")
        return await setAnnualStateAndSync(
          this.state,
          configuredKomga(new Storage()),
          data.id,
          data.state,
        );
      return await setAnnualRequired(this.state, data.id, data.required);
    } catch (error) {
      annualApiError(error);
    }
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
