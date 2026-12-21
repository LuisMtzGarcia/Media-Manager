import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileHash } from "./storage";

export type DvStat = {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  nlink: number;
  size: number;
};
export interface DvFs {
  lstat(path: string): Promise<DvStat>;
  realpath(path: string): Promise<string>;
  mkdir(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
  hash(path: string): Promise<string>;
}

export const nodeDvFs: DvFs = {
  lstat: (path) => lstat(path),
  realpath: (path) => realpath(path),
  mkdir: async (path) => {
    await mkdir(path);
  },
  readdir: (path) => readdir(path),
  hash: (path) => fileHash(path),
};

export function samePath(left: string, right: string) {
  return resolve(left).toLowerCase() === resolve(right).toLowerCase();
}

export function contained(base: string, child: string) {
  const rel = relative(resolve(base), resolve(child));
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
}
