import { constants } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { loadModelMap, type ModelMapReader } from "../core/model-map.ts";
import { resolveContainedPath } from "../core/paths.ts";
import type { ModelMapDoc } from "../core/types.ts";
import { entryExists, readBoundedRegularText } from "./bounded-read.ts";

export function diskModelMapReader(home: string): ModelMapReader {
  return {
    entryExists,
    resolveContainedPath: async (_root, path) => {
      const resolved = await resolveContainedPath(home, path, realpath);
      if (!(await lstat(path)).isSymbolicLink() && basename(resolved) !== basename(path)) {
        throw new Error("Model map filename must match exactly.");
      }
      return resolved;
    },
    // The selected entry can be a symlink; open its resolved target instead.
    readText: path => readBoundedRegularText(path, { maxBytes: 1_048_576, flags: constants.O_NOFOLLOW }),
  };
}

export function loadDiskModelMap(home: string, path: string): Promise<ModelMapDoc | undefined> {
  return loadModelMap(home, path, diskModelMapReader(home));
}
