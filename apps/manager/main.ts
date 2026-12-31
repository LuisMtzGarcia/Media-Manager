import { installSamples, offerFile } from "../../packages/core/local-offers";
import { metadataProvider } from "../../packages/core/requests";
import { chat, help, sayAndDisplay } from "./chat";
import { megaBook } from "../../packages/core/mega";
import { QBittorrent } from "../../packages/core/transfer";
import { readFile } from "node:fs/promises";
import { Releases, readingList, recordProgress } from "../../packages/core/releases";
import {
  annualRequestPlan,
  annualsOverview,
  bindAnnual,
  createAnnual,
  listAnnuals,
  placeAnnual,
  setAnnualRequired,
  setAnnualStateAndSync,
  syncAnnualReadingState,
  type AnnualState,
} from "../../packages/core/annuals";
import { Komga } from "../../packages/core/komga";
import { align, OpenSubtitles } from "../../packages/core/sync";
import { bind, preview } from "../../packages/core/intake";
import { authorizedBook, PixelDrain, Prowlarr } from "../../packages/core/transfer";
import { enrich, artwork } from "../../packages/core/providers";
import { Telegram, listen } from "../../packages/core/telegram";
import { mcp } from "./mcp";
import { serve } from "./api";
import { webChatCommand } from "./web-chat";
import { Diagnostics } from "../../packages/core/diagnostics";
import { LocalAI } from "../../packages/core/ai";
import { log } from "../../packages/core/log";
import { State } from "../../packages/core/state";

import { Pipeline, retryAsset } from "../../packages/core/worker";
import { Storage } from "../../packages/core/storage";
import { dvCommand, DvJobs } from "../../packages/core/dv-jobs";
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
      if (verb === "samples") {
        const entries = await installSamples(state, new Storage());
        return entries.map(({ name, kind, unit }) => ({ name, kind, unit }));
      }
      if (verb === "offer")
        return await offerFile(state, new Storage(), args[0], Number(args[1]), args[2], args[3]);
      if (verb === "refresh") return await new Releases(state).refresh(args[0], Number(args[1]));
      if (verb === "feed") return await new Releases(state).local();
      if (verb === "reading") return await readingList(state, args[0]);
      if (verb === "annuals") return await listAnnuals(state, args[0]);
      if (verb === "annual-overview")
        return await annualsOverview(state, args[0], {
          complete: args[1] === "complete",
          selectedAnnualIds: args[2] ? args[2].split(",").filter(Boolean) : [],
        });
      if (verb === "annual-plan")
        return await annualRequestPlan(state, args[0], {
          complete: args.includes("complete"),
          selectedAnnualIds: (args.find((arg) => arg.startsWith("select="))?.slice(7) ?? "")
            .split(",")
            .filter(Boolean),
        });
      if (verb === "annual-add") {
        const [
          parent,
          id,
          annualNumber,
          year,
          position,
          issue,
          flag,
          editionId,
          fileName,
          fileHash,
        ] = args;
        return await createAnnual(state, {
          id,
          parentTitle: parent,
          annualNumber: Number(annualNumber),
          year: Number(year),
          ...(position === "before"
            ? { beforeIssue: Number(issue) }
            : { afterIssue: Number(issue) }),
          required: flag === "required",
          ...(editionId ? { editionId } : {}),
          ...(fileName ? { fileName } : {}),
          ...(fileHash ? { fileHash } : {}),
          source: "cli",
        });
      }
      if (verb === "annual-bind") {
        const [id, source, expectedHash] = args;
        const storage = new Storage();
        return await bindAnnual(
          state,
          storage,
          {
            id,
            source,
            ...(expectedHash ? { expectedHash } : {}),
          },
          { komga: new Komga(storage) },
        );
      }
      if (verb === "annual-place") {
        const [id, position, issue, rank] = args;
        return await placeAnnual(
          state,
          id,
          position === "before" ? { beforeIssue: Number(issue) } : { afterIssue: Number(issue) },
          rank ? { orderRank: Number(rank) } : {},
        );
      }
      if (verb === "annual-required")
        return await setAnnualRequired(state, args[0], args[1] === "required" || args[1] === "true");
      if (verb === "annual-state") {
        const komga = process.env.KOMGA_PASSWORD ? new Komga(new Storage()) : undefined;
        return await setAnnualStateAndSync(
          state,
          komga,
          args[0],
          args[1] as AnnualState,
        );
      }
      if (verb === "annual-sync")
        return await syncAnnualReadingState(state, new Komga(new Storage()), args[0]);
      if (verb === "progress")
        return await recordProgress(state, args[0], Number(args[1]), args[2] === "complete");
      if (verb === "library")
        return (
          await state.pool.query(
            "select a.id,t.data->>'name' title,a.season,a.unit,a.state,p.position,p.completed from assets a join titles t on a.title=t.id left join progress p on p.title=a.title and p.actor='local' and p.unit=a.unit and p.season=a.season where a.state='available' order by title,a.season,a.unit limit 200",
          )
        ).rows;
      if (verb === "sync") return await align(new Storage(), args[0], args[1], Number(args[2]));
      if (verb === "subtitles") return await new OpenSubtitles().search(args[0], args[1]);
      if (verb === "sub-get")
        return await new OpenSubtitles().get(new Storage(), Number(args[0]), Number(args[1]));
      if (verb === "intake") return await preview(new Storage(), args[0]);
      if (verb === "bind") return await bind(state, new Storage(), args[0], args[1], args[2], args[3]);
      if (verb === "pending")
        return (
          await state.pool.query(
            "select a.id,t.data->>'name' title,t.data->>'year' as year,a.season,a.unit,a.state,a.last_error from assets a join titles t on t.id=a.title where a.state<>'available' order by changed desc limit 50",
          )
        ).rows;
      if (verb === "retry") return await retryAsset(state, args[0]);
      if (verb === "indexers") return await new Prowlarr().search(args.join(" "));
      if (verb === "authorized-cbz") {
        const [id, hash, length] = args;
        const cancel = new AbortController();
        process.once("SIGINT", () => cancel.abort());
        let last = 0;
        return await authorizedBook(
          state,
          new Storage(),
          [new PixelDrain(id)],
          hash,
          Number(length),
          cancel.signal,
          (n) => {
            if (Date.now() - last > 3000) {
              console.error(n, "bytes");
              last = Date.now();
            }
          },
        );
      }
      if (verb === "lookup")
        return await enrich(state, metadataProvider(args[0]), args.slice(1).join(" "));
      if (verb === "art") {
        const t = (await state.pool.query("select data from titles where id=$1", [args[0]])).rows[0]
          ?.data;
        if (!t) throw Error("NO_TITLE");
        return await artwork(new Storage(), t);
      }
      if (verb === "diag")
        return await new Diagnostics(state).report({
          view: args[0],
          trace: args[1] === "-" ? undefined : args[1],
          limit: args[2],
          offset: args[3],
        });
      if (verb === "explain") {
        const counts = await new Diagnostics(state).report({ view: "repeated", limit: 10 });
        return { counts, hypothesis: await new LocalAI().suggest("diagnostic", JSON.stringify(counts)) };
      }
      if (verb === "suggest") {
        const input = args.join(" ");
        const hint = await new LocalAI().suggest("title", input);
        return {
          hint,
          options: resolve(hint || input).map(label),
          action: "Search and confirm separately",
        };
      }
      if (verb === "migrate") {
        await state.migrate();
        return "Ready";
      }
      if (verb === "telegram") return await listen(state);
      if (verb === "web-chat") return await webChatCommand(state, args);
      if (verb === "storage") return new Storage().verify();
      if (verb === "dv")
        return JSON.stringify(await dvCommand(new DvJobs(state, new Storage()), args), null, 2);
      if (verb === "chat") return await chat(state);
      if (verb === "say") {
        await sayAndDisplay(state, args.join(" "));
        return undefined;
      }
      if (verb === "mega-cbz") return await megaBook(new Storage(), args[0], args[1], Number(args[2]));
      if (verb?.startsWith("torrent-")) {
        const qb = new QBittorrent();
        const storage = new Storage();
        const [ref, list] = args;
        if (verb === "torrent-status") return await qb.status(storage, ref);
        if (verb === "torrent-stop") {
          await qb.stop(storage, ref);
          return "Stop requested";
        }
        if (verb === "torrent-start") {
          if (!/^\d+(,\d+)*$/.test(list)) throw Error("BAD_SELECTION");
          await qb.start(storage, ref, list.split(",").map(Number));
          return "Start requested";
        }
        if (verb === "torrent-add") {
          if (ref.endsWith(".torrent")) {
            const file = await storage.intake(ref);
            if (file.bytes > 1024 ** 2) throw Error("TORRENT_SIZE");
            await qb.stage(storage, new Blob([new Uint8Array(await readFile(file.path))]));
          } else await qb.stage(storage, ref);
          return "Submitted stopped. Inspect before selecting files.";
        }
      }
      if (verb === "drain" || verb === "worker") {
        const bot = new Telegram();
        const p = new Pipeline(
          state,
          undefined,
          process.env.TELEGRAM_TOKEN ? (actor, text) => bot.send(actor, text) : undefined,
        );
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
      return help;
    } finally {
      await state.close();
    }
  }
}
@Module({ providers: [Command] })
class App {}
async function main() {
  if (process.argv[2] === "mcp") return mcp();
  if (process.argv[2] === "api") {
    await serve();
    return;
  }
  const app = await NestFactory.createApplicationContext(App, { logger: false, abortOnError: false });
  try {
    const output = await app.get(Command).run(process.argv.slice(2));
    if (output !== undefined) console.log(output);
  } finally {
    await app.close();
  }
}
main().catch((e: unknown) => {
  const code = e instanceof Error && /^[A-Z_]{3,40}$/.test(e.message) ? e.message : "COMMAND_FAILED";
  log(code);
  console.error(code);
  process.exitCode = 1;
});
