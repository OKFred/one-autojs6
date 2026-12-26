import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";

// Compare normalized windows without publishing private identifiers or matches.
const blocked = new Set([
  "276a8bc458036a1afdfcf2b9c8afac6572e5151ca79d8e716e260e8e28947aff",
  "f2ec28741b478c8564cce1ea50c92dc0664bc16280b92b8a9ea3d8b92efa1cc2",
  "88e2cce43eeadb36ce19668116709ef3f6f44b7b364d4d23fd545d2af826e6da",
  "da14d8f7500f7e616dfc98b515e41587ad6500cfc166990a363adc96a097bd6a",
  "4af7a484ac281625ec1bcf725dd94b492afe3608071fd369cd932cb2409c6ff1",
  "6362a966d9f2a89d2987b389f2478988baea915398a188cd30347846db3ec97b",
  "2cf9d90ac13316ec563aa803a2c87a91b739c8ebe54a315934a5b92e34e91b20",
  "807653390331c6b2df5e3a45019f0cb811b33abe4f0a85bfbf7cc90c4511143d",
]);

/** @param {string} text Untrusted content, never included in diagnostics. */
function check(text) {
  const seen = new Set();
  for (const [word] of text.normalize("NFKC").toLowerCase().matchAll(/[a-z]{6,}|[\u3400-\u9fff]{2,}/g)) {
    for (const size of word.charCodeAt(0) < 128 ? [6] : [2, 3]) {
      for (let i = 0; i + size <= word.length; i++) {
        const part = word.slice(i, i + size);
        if (seen.has(part)) continue;
        if (blocked.has(hash("sha256", part))) throw new Error();
        seen.add(part);
      }
    }
  }
}

/** @param {string[]} args Fixed Git plumbing options. @param {string} [input] Standard input. */
function git(args, input) {
  return execFileSync("git", args, {
    input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** @param {string} ids One Git object identifier per line. */
function inspect(ids) {
  if (ids.trim()) check(git(["cat-file", "--batch"], ids));
}

try {
  const mode = process.argv[2];
  if (mode === "index") {
    check(git(["branch", "--show-current"]));
    const files = git(["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "--diff-filter=AMT"]).split("\0");
    const ids = [];
    for (let i = 0; i + 1 < files.length; i += 2) {
      check(files[i + 1]);
      const [, mode, , oid] = files[i].split(" ");
      if (mode !== "160000") ids.push(oid);
    }
    inspect(ids.join("\n"));
  } else if (mode === "message") {
    check(readFileSync(process.argv[3], "utf8"));
  } else if (mode === "push") {
    const tips = [];
    for (const line of readFileSync(0, "utf8").trim().split(/\r?\n/).filter(Boolean)) {
      const [, oid, ref] = line.split(" ");
      if (/^0+$/.test(oid)) continue;
      check(ref);
      tips.push(oid);
    }
    if (tips.length) inspect(git(["rev-list", "--objects", "--no-object-names", "--stdin"], tips.join("\n")));
  } else if (mode === "history") {
    check(process.env.GITHUB_REF || "");
    check(process.env.GITHUB_HEAD_REF || "");
    inspect(git(["rev-list", "--objects", "--no-object-names", "HEAD"]));
  } else throw new Error();
} catch {
  console.error("Publication check failed. Review private identifiers and Git inputs locally.");
  process.exitCode = 1;
}
