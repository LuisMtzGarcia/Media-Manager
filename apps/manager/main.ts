import { State } from "../../packages/core/state";
import { Requests } from "../../packages/core/requests";
import { Pipeline } from "../../packages/core/worker";
import { Storage } from "../../packages/core/storage";
import "reflect-metadata";
import { Injectable, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { resolve, label } from "../../packages/core/catalog";
@Injectable()
class Command {
  async run([verb, ...args]: string[]) {
    if (verb === "find") return resolve(args.join(" ")).map(label);
    const state = new State();
    try {
      if (verb === "migrate") {
        await state.migrate();
        return "Ready";
      }
      if (verb === "storage") return new Storage().verify();
      if (verb === "say") {
        const raw = args.join(" ");
        const storage = /storage/i.test(raw)
          ? await new Storage()
              .verify()
              .then((x) => Math.floor(x.free / 2 ** 30) + " GiB free")
              .catch(() => undefined)
          : undefined;
        return await new Requests(state).handle("local", crypto.randomUUID(), raw, storage);
      }
      if (verb === "drain" || verb === "worker") {
        const p = new Pipeline(state);
        try {
          await p.run(verb === "drain");
        } finally {
          await p.close();
        }
        return (
          await state.pool.query(
            "select body from notices join requests on requests.id=notices.request where actor='local' order by sent desc limit 5",
          )
        ).rows;
      }
      if (verb === "events")
        return (
          await state.pool.query("select code,provider,duration from events order by id desc limit 12")
        ).rows;
      return "Media Manager | find, migrate, storage, say, worker, drain, events";
    } finally {
      await state.close();
    }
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
