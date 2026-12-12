import "reflect-metadata";
import { Injectable, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { resolve, label } from "../../packages/core/catalog";
@Injectable()
class Command {
  async run([verb, ...args]: string[]) {
    if (verb === "find") return resolve(args.join(" ")).map(label);
    return "Media Manager | find <title>";
  }
}
@Module({ providers: [Command] })
class App {}
async function main() {
  const app = await NestFactory.createApplicationContext(App, { logger: false, abortOnError: false });
  try {
    console.log(await app.get(Command).run(process.argv.slice(2)));
  } finally {
    await app.close();
  }
}
main().catch(() => {
  console.error("COMMAND_FAILED");
  process.exitCode = 1;
});
