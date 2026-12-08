import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shimUrl = pathToFileURL(path.join(projectRoot, "tests", "rn-web-shim.mjs")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native") {
      return { url: shimUrl, shortCircuit: true };
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const baseDir = path.dirname(fileURLToPath(context.parentURL));
      const candidate = path.resolve(baseDir, specifier);
      for (const ext of ["", ".ts", ".tsx", ".mjs", ".js"]) {
        const fullPath = candidate + ext;
        if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          return { url: pathToFileURL(fullPath).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});
