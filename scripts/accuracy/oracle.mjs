// Extracts go-to-definition ground truth from
// `llvm-tblgen --print-detailed-records`.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const LOCATION_RE = /\|([^|:\s]+):(\d+)\|/g;
const LINE_ENDS_WITH_LOCATION_RE = /\|[^|:\s]+:\d+\|\s*$/;
const FIELD_RE =
  /^ {4}(field )?(\S+) (\S+?) = ([\s\S]*?)\s+((?:\|[^|]+\|\s*)+)$/;

function parseLocations(text) {
  return [...text.matchAll(LOCATION_RE)].map((m) => ({
    file: m[1],
    line: Number(m[2]),
  }));
}

/**
 * Run llvm-tblgen on `rootFile` and keep what the evaluation of `targetFile`
 * needs. Locations are { file: basename, line: 1-based }.
 *
 * - classes: location, template args, fields, superclasses.
 * - records: location and defm sequence. Fields and superclasses are kept only
 *   for records named in the target file; records are the bulk of the output.
 * - letLines: "field@line" -> records whose field was last set on that line of
 *   the target file, which identifies the records a `let ... in` applies to.
 */
export async function buildOracle({
  llvmTblgen,
  rootFile,
  includePaths,
  targetFile,
}) {
  const targetName = path.basename(targetFile);
  const targetText = fs
    .readFileSync(targetFile, "utf8")
    .replace(/\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const usedNames = new Set(targetText.match(/[A-Za-z_][A-Za-z0-9_]*/g));

  const classes = {};
  const records = {};
  const letLines = {};

  let section = "";
  let current = null;
  let mode = "";
  let pendingField = "";

  const finishField = (text) => {
    const m = text.match(FIELD_RE);
    if (!m || !current) return;
    const [, , type, rawName, , locationText] = m;
    const location = parseLocations(locationText).at(-1);
    if (mode === "targs") {
      current.targs[rawName.split(":").at(-1)] = { type, ...location };
      return;
    }
    if (
      section === "classes" ||
      current.keepAllFields ||
      location.file === targetName
    ) {
      current.fields[rawName] = { type, ...location };
    }
    if (section === "records" && location.file === targetName) {
      (letLines[`${rawName}@${location.line}`] ??= []).push(current.name);
    }
  };

  const child = spawn(
    llvmTblgen,
    [
      "--print-detailed-records",
      ...includePaths.flatMap((p) => ["-I", p]),
      rootFile,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const exited = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });

  const lines = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (line.startsWith("--------------------")) {
      if (pendingField) finishField(pendingField);
      pendingField = "";
      section = line.includes("Classes")
        ? "classes"
        : line.includes("Records")
          ? "records"
          : "other";
      current = null;
      continue;
    }
    if (section !== "classes" && section !== "records") continue;
    if (pendingField) {
      pendingField += "\n" + line;
      if (LINE_ENDS_WITH_LOCATION_RE.test(line)) {
        finishField(pendingField);
        pendingField = "";
      }
      continue;
    }
    if (line === "") continue;

    if (!line.startsWith(" ")) {
      const m = line.match(/^(\S+)\s+((?:\|[^|]+\|\s*)+)$/);
      if (!m) {
        current = null;
        continue;
      }
      const name = m[1];
      current = {
        name,
        ...parseLocations(m[2])[0],
        targs: {},
        fields: {},
        supers: [],
      };
      if (section === "classes") {
        classes[name] = current;
      } else {
        current.keepAllFields = usedNames.has(name);
        records[name] = current;
      }
      mode = "";
      continue;
    }
    if (!current) continue;

    if (line.startsWith("  Template args:")) {
      mode = "targs";
    } else if (line.startsWith("  Defm sequence:")) {
      current.defmSeq = parseLocations(line);
    } else if (line.startsWith("  Superclasses:")) {
      const rest = line.slice("  Superclasses:".length).trim();
      current.supers =
        rest === "(none)"
          ? []
          : rest.split(/\s+/).map((s) => ({ name: s.replace(/[()]/g, "") }));
    } else if (line.startsWith("  Fields:")) {
      mode = "fields";
    } else if (line.startsWith("    ")) {
      if (LINE_ENDS_WITH_LOCATION_RE.test(line)) finishField(line);
      else pendingField = line;
    }
  }

  const exitCode = await exited;
  if (exitCode !== 0) {
    throw new Error(`llvm-tblgen exited with code ${exitCode}`);
  }

  for (const [name, record] of Object.entries(records)) {
    if (!usedNames.has(name) && Object.keys(record.fields).length === 0) {
      records[name] = {
        name,
        file: record.file,
        line: record.line,
        defmSeq: record.defmSeq,
      };
    }
    delete records[name].keepAllFields;
  }

  return { classes, records, letLines };
}
