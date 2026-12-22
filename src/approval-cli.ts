import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, scryptSync, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { canonical, digest, purpose } from "./swarm/approvals.js";

async function prompt(label: string, hidden: boolean) {
  if (!process.stdin.isTTY) throw Error("Use an interactive terminal.");
  process.stderr.write(label);
  const output = hidden ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : process.stderr;
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  try { return await rl.question(""); }
  finally { rl.close(); if (hidden) process.stderr.write("\n"); }
}

export function terminalText(value: unknown) {
  return canonical(value).replace(/[^\x20-\x7e]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/** Readable text. Anything that could move the cursor or reorder the line is escaped. */
export function reviewText(value: unknown, indent = ""): string {
  const safe = (s: string) => s.replace(/[^\x20-\x7e\p{Script=Latin}]/gu, c => "\\u{" + c.codePointAt(0)!.toString(16) + "}");
  if (typeof value === "string") {
    // The bar marks every line of a value, so text can't pass for a field.
    // Long lines are split, because the terminal would wrap them without one.
    const lines = value.split(/\r?\n/).flatMap(line => safe(line).match(/.{1,72}/g) ?? [""]);
    return lines.length > 1 ? lines.map(line => `\n${indent}| ${line}`).join("") : lines[0];
  }
  if (!value || typeof value !== "object") return String(value);
  return Object.entries(value).map(([k, v]) => {
    const text = reviewText(v, indent + "  ");
    return `\n${indent}${reviewText(k, indent + "  ")}:${text.startsWith("\n") ? "" : " "}${text}`;
  }).join("");
}

const derive = (pass: string, salt: Buffer) => scryptSync(pass, salt, 32, { N: 131072, maxmem: 256 * 1024 * 1024 });
const bytes = (s: string) => Buffer.from(s, "base64");

export async function approvalCommand(args: string[], ask = prompt, print = console.log) {
  const [cmd, file, flag, custom] = args;
  if (args.length !== 2 && !(args.length === 4 && flag === "--key" && custom)) throw Error("Expected command and optional --key <file>.");
  const keyFile = custom ?? path.join(homedir(), ".building-blocks-approver");
  if (cmd === "approver" && file === "init") {
    const pass = await ask("New passphrase: ", true);
    if (!pass || pass !== await ask("Repeat passphrase: ", true)) throw Error("Empty or mismatched passphrase.");
    // Agents may be able to read the key file and guess offline.
    if (pass.length < 12) throw Error("Use at least 12 characters.");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const salt = randomBytes(16), iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", derive(pass, salt), iv);
    const data = Buffer.concat([cipher.update(privateKey.export({ type: "pkcs8", format: "der" })), cipher.final()]);
    writeFileSync(keyFile, JSON.stringify([salt, iv, data, cipher.getAuthTag()].map(b => b.toString("base64"))),
      { mode: 0o600, flag: "wx" });
    print("BUILDING_BLOCKS_APPROVERS=operator:" + publicKey.export({ type: "spki", format: "der" }).toString("base64"));
    return;
  }
  if (cmd !== "approve") throw Error("Expected approver init or approve <request file>.");
  const { work, ...body } = JSON.parse(readFileSync(file, "utf8"));
  if (body.purpose !== purpose || body.work_hash !== digest(work) || body.gate_id !== body.gate?.gate_id ||
      !Number.isSafeInteger(body.expires) || body.expires <= Date.now()) throw Error("Invalid or expired approval request.");
  // The decision comes last, so long work can't push it off the screen.
  print("WORK" + reviewText(work));
  print("\nYOU ARE DECIDING" + reviewText({ ...body, expires: new Date(body.expires).toISOString() }));
  const answer = await ask("Type approve or reject: ", false);
  if (answer !== "approve" && answer !== "reject") throw Error("Decision cancelled.");
  const passed = answer === "approve";
  const [salt, iv, data, tag] = JSON.parse(readFileSync(keyFile, "utf8")).map(bytes);
  const decipher = createDecipheriv("aes-256-gcm", derive(await ask("Passphrase: ", true), salt), iv);
  decipher.setAuthTag(tag);
  let der: Buffer;
  try { der = Buffer.concat([decipher.update(data), decipher.final()]); }
  catch { throw Error("Wrong passphrase or damaged key file."); }
  const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const fingerprint = digest(createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64"));
  const time = String(Date.now());
  const signature = sign(null, Buffer.from(canonical({ ...body, passed, time })), key).toString("hex");
  print(terminalText({ gate_id: body.gate_id, passed, signed_decision: [fingerprint, time, signature].join(".") }));
}
