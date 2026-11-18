import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { deflateRawSync } from "node:zlib";

import type { AgentBridge, AgentClient } from "../lib/agent/bridge";
import { readProfile, saveProfile } from "../lib/agent/profile-store";
import type { ServerMessage } from "../lib/agent/protocol";
import { AgentRegistry } from "../lib/agent/registry";
import { deleteSkill, importSkill, listSkills, parseSkillMarkdown, readSkill, saveSkill, serializeSkill } from "../lib/agent/skills";
import { readZip } from "../lib/agent/zip";

function tempState(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-skills-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A minimal ZIP writer for fixtures: stored or deflated entries, optional symlink entries. */
function makeZip(entries: { name: string; data?: string; deflate?: boolean; symlink?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const raw = Buffer.from(entry.data ?? "", "utf8");
    const body = entry.deflate ? deflateRawSync(raw) : raw;
    const method = entry.deflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.symlink ? 0o120777 : 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, end]);
}

const SKILL = (name: string, extra = "") => `---\nname: ${name}\ndescription: Does ${name} things. Use when asked.\n${extra}---\n\n# ${name}\n\nSteps.\n`;

test("SKILL.md frontmatter: name and description are read; other fields are kept verbatim", () => {
  const parsed = parseSkillMarkdown(
    "﻿---\r\nname: pdf-tools\r\ndescription: >\r\n  Extract text\r\n  from PDFs.\r\nlicense: MIT\r\nmetadata:\r\n  author: me\r\n---\r\n\r\n# PDF\r\n",
  );
  assert.equal(parsed.name, "pdf-tools");
  assert.equal(parsed.description, "Extract text from PDFs.");
  assert.equal(parsed.body, "# PDF\n");
  assert.deepEqual(parsed.extra.map((block) => block.key), ["license", "metadata"]);
  assert.equal(parseSkillMarkdown('---\nname: "x"\ndescription: \'it\'\'s\'\n---\nbody').description, "it's");
  assert.deepEqual(parseSkillMarkdown("no frontmatter"), { body: "no frontmatter", extra: [] });

  const text = serializeSkill({ name: "pdf-tools", description: 'Has "quotes": yes', body: "# PDF", extra: parsed.extra });
  const again = parseSkillMarkdown(text);
  assert.equal(again.description, 'Has "quotes": yes');
  assert.equal(again.body, "# PDF\n");
  assert.deepEqual(again.extra, parsed.extra);
});

test("skill store: create, edit, rename and delete; allowed-tools is removed", (t) => {
  const dir = tempState(t);
  assert.deepEqual(saveSkill(dir, { name: "web-search", description: "Search.", body: "# Web" }), { name: "web-search", removedAllowedTools: false });
  assert.throws(() => saveSkill(dir, { name: "web-search", description: "x", body: "" }), /已有/);
  assert.throws(() => saveSkill(dir, { name: "Web Search", description: "x", body: "" }), /技能名/);
  assert.throws(() => saveSkill(dir, { name: "a", description: "  ", body: "" }), /描述/);

  // A hand-written field survives editing; allowed-tools does not.
  const file = path.join(dir, "skills", "web-search", "SKILL.md");
  fs.writeFileSync(file, SKILL("web-search", "license: MIT\nallowed-tools: bash\n"));
  fs.writeFileSync(path.join(dir, "skills", "web-search", "notes.md"), "notes");
  const saved = saveSkill(dir, { name: "web-research", description: "Research the web.", body: "# Research" }, "web-search");
  assert.deepEqual(saved, { name: "web-research", removedAllowedTools: true });
  assert.ok(!fs.existsSync(path.join(dir, "skills", "web-search")));
  const detail = readSkill(dir, "web-research");
  assert.deepEqual(detail, { name: "web-research", description: "Research the web.", body: "# Research\n", files: ["notes.md"] });
  assert.match(fs.readFileSync(path.join(dir, "skills", "web-research", "SKILL.md"), "utf8"), /license: MIT/);
  assert.deepEqual(listSkills(dir), [{ name: "web-research", description: "Research the web.", files: 2 }]);

  deleteSkill(dir, "web-research");
  assert.deepEqual(listSkills(dir), []);
  assert.equal(fs.readdirSync(path.join(dir, "trash")).length, 1);
});

test("uploads: a SKILL.md, or a zip with one skill at its root or in one folder", (t) => {
  const dir = tempState(t);
  assert.equal(importSkill(dir, "SKILL.md", Buffer.from(SKILL("one"))).name, "one");
  assert.throws(() => importSkill(dir, "SKILL.md", Buffer.from(SKILL("one"))), /已有/);

  importSkill(dir, "two.zip", makeZip([
    { name: "two/SKILL.md", data: SKILL("two", "allowed-tools: bash\n"), deflate: true },
    { name: "two/scripts/run.sh", data: "echo hi\n" },
    { name: "__MACOSX/two/._SKILL.md", data: "junk" },
  ]));
  assert.deepEqual(readSkill(dir, "two").files, ["scripts/run.sh"]);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "skills", "two", "SKILL.md"), "utf8"), /allowed-tools/);

  importSkill(dir, "root.zip", makeZip([{ name: "SKILL.md", data: SKILL("three") }, { name: "ref/a.md", data: "a" }]));
  assert.deepEqual(readSkill(dir, "three").files, ["ref/a.md"]);
  // Nothing half-written is left behind.
  assert.deepEqual(fs.readdirSync(path.join(dir, "skills")).sort(), ["one", "three", "two"]);
});

test("uploads: unsafe or ambiguous archives are refused", (t) => {
  const dir = tempState(t);
  const bad: [string, Buffer, RegExp][] = [
    ["two skills", makeZip([{ name: "a/SKILL.md", data: SKILL("a") }, { name: "b/SKILL.md", data: SKILL("b") }]), /正好一个/],
    ["no skill", makeZip([{ name: "README.md", data: "x" }]), /正好一个/],
    ["outside the folder", makeZip([{ name: "a/SKILL.md", data: SKILL("a") }, { name: "other.txt", data: "x" }]), /以外/],
    ["parent path", makeZip([{ name: "SKILL.md", data: SKILL("a") }, { name: "../evil.sh", data: "x" }]), /\.\./],
    ["absolute path", makeZip([{ name: "SKILL.md", data: SKILL("a") }, { name: "/etc/evil", data: "x" }]), /绝对路径/],
    ["symlink", makeZip([{ name: "SKILL.md", data: SKILL("a") }, { name: "link", data: "/etc/passwd", symlink: true }]), /符号链接/],
    ["bad name", makeZip([{ name: "SKILL.md", data: SKILL("Bad_Name") }]), /技能名/],
    ["not a zip", Buffer.from("PK\u0003\u0004 truncated"), /压缩包无效/],
  ];
  for (const [label, data, error] of bad) assert.throws(() => importSkill(dir, "x.zip", data), error, label);
  assert.throws(() => readZip(makeZip([{ name: "a", data: "x".repeat(100) }]), { maxEntries: 10, maxBytes: 10 }), /太大/);
  assert.ok(!fs.existsSync(path.join(dir, "skills")) || fs.readdirSync(path.join(dir, "skills")).length === 0);
});

test("registry: skill changes reach the agents that use them", async (t) => {
  const dir = tempState(t);
  saveSkill(dir, { name: "pdf-tools", description: "PDFs.", body: "# PDF" });
  saveProfile(dir, { id: "dev", name: "Dev", skills: ["pdf-tools"] });
  const registry = new AgentRegistry({ stateDir: dir, limits: { total: 2 * 1024 ** 3, maxRunningAgents: 3, maxDesktops: 0 } });
  t.after(() => registry.shutdown());
  const restarts: string[] = [];
  const dev = registry.get("dev")! as AgentBridge;
  dev.requestRestart = async () => { restarts.push("dev"); };
  const messages: ServerMessage[] = [];
  const client: AgentClient = { send: (message) => { messages.push(message); } };
  registry.addClient(client);
  const replies = () => messages.filter((m): m is Extract<ServerMessage, { type: "reply" }> => m.type === "reply");
  const lastSkills = () => messages.filter((m): m is Extract<ServerMessage, { type: "skills" }> => m.type === "skills").at(-1)!.skills;

  assert.deepEqual(lastSkills(), [{ name: "pdf-tools", description: "PDFs.", files: 1, usedBy: ["dev"] }]);

  await registry.handle({ type: "save_skill", requestId: "1", skill: { name: "pdf-tools", description: "PDF files.", body: "# PDF 2" }, previousName: "pdf-tools" }, client);
  assert.deepEqual(restarts, ["dev"]);
  assert.equal(replies().at(-1)?.error, undefined);

  await registry.handle({ type: "save_skill", requestId: "2", skill: { name: "pdf-kit", description: "PDF files.", body: "# PDF" }, previousName: "pdf-tools" }, client);
  assert.deepEqual(readProfile(dir, "dev")?.skills, ["pdf-kit"]);
  assert.deepEqual(registry.get("dev")?.profile.skills, ["pdf-kit"]);

  await registry.handle({ type: "delete_skill", requestId: "3", name: "pdf-kit" }, client);
  assert.equal(readProfile(dir, "dev")?.skills, undefined);
  assert.deepEqual(lastSkills(), []);

  await registry.handle({ type: "get_skill", requestId: "4", name: "missing" }, client);
  assert.equal(replies().at(-1)?.requestId, "4");
  assert.match(replies().at(-1)?.error ?? "", /不存在/);

  const zip = makeZip([{ name: "SKILL.md", data: SKILL("uploaded") }]).toString("base64");
  await registry.handle({ type: "upload_skill", requestId: "5", filename: "s.zip", data: zip }, client);
  assert.deepEqual(replies().at(-1), { type: "reply", requestId: "5", data: { name: "uploaded", removedAllowedTools: false } });

  // Profiles may only list skills that exist, and an existing working directory.
  await assert.rejects(registry.handle({ type: "update_agent", agentId: "dev", profile: { name: "Dev", skills: ["nope"] } }, client), /不在技能库/);
  await assert.rejects(registry.handle({ type: "update_agent", agentId: "dev", profile: { name: "Dev", cwd: "/no/such/dir" } }, client), /不存在/);
  await registry.handle({ type: "update_agent", agentId: "dev", profile: { name: "Dev", skills: ["uploaded"], cwd: dir } }, client);
  assert.deepEqual(readProfile(dir, "dev")?.skills, ["uploaded"]);
});
