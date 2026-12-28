import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { chatIntro, help } from "../apps/manager/chat";
import { catalog, isPlaceholderTitle, resolve } from "../packages/core/catalog";
import { startHelp } from "../packages/core/requests";

const active = catalog.filter((title) => !isPlaceholderTitle(title) && !title.retired);

function titleResolves(command: string) {
  const cleaned = command
    .replace(/^(?:try\s+)?/i, "")
    .replace(/\b(?:issue|chapter|ch\.?|episode)\s*#?\d+\b/gi, " ")
    .replace(/\bseason\s+\d+\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return resolve(cleaned, active);
}

function downloadCommands(text: string) {
  const found: string[] = [];
  for (const match of text.matchAll(/`(Download [^`]+)`/g)) found.push(match[1]);
  for (const match of text.matchAll(/say ["'](Download [^"']+)["']/g)) found.push(match[1]);
  for (const match of text.matchAll(/[“"](Download [^”"]+)[”"]/g)) found.push(match[1]);
  for (const match of text.matchAll(/^Download .+$/gm)) found.push(match[0].trim());
  for (const match of text.matchAll(/Try (Download [^.]+)\./g)) found.push(match[1]);
  return found;
}

function collectionCommands(text: string) {
  const found: string[] = [];
  for (const match of text.matchAll(/\/collection ([^`\n.]+?)(?: for |\.|`|$)/g)) {
    const title = match[1].trim();
    if (/^(?:TITLE\b|\[|season\s+N\b)/i.test(title) || title.includes("[")) continue;
    found.push(title);
  }
  return found;
}

test("every suggested example title resolves on a normal database", () => {
  const readme = readFileSync("README.md", "utf8");
  const acquisition = readFileSync("docs/ACQUISITION.md", "utf8");
  const downloads = [
    ...downloadCommands(startHelp),
    ...downloadCommands(help),
    ...downloadCommands(chatIntro),
    ...downloadCommands(readme),
    ...downloadCommands(acquisition),
  ];
  assert.ok(downloads.length >= 5, "expected suggested download examples");
  for (const command of downloads) {
    const resolved = titleResolves(command);
    assert.ok(resolved.length > 0, command);
    assert.ok(
      resolved.every((title) => !isPlaceholderTitle(title) && !title.retired),
      command,
    );
  }
  const collections = [
    ...collectionCommands(startHelp),
    ...collectionCommands(readme),
    ...collectionCommands(acquisition),
  ];
  assert.ok(collections.length >= 1, "expected a collection example");
  for (const title of collections) {
    assert.ok(titleResolves(title).length > 0, title);
  }
});
