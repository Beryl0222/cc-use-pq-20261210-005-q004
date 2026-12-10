import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readChunks } from "../src/exchange/delivery.js";
import { handoverFor } from "../src/exchange/handover.js";
import { compare } from "../src/reports/changes.js";
import { evidence } from "../src/reports/evidence.js";
import { issue } from "../src/reports/archive.js";
import { inspectIntake } from "../src/reports/intake.js";
import { choice, delivery, duty, grant, initial, city, policy, request } from "./fixtures.js";

const north = (id: string, received: number, rows: string[][]) => delivery("NorthStudio", id, received, rows);
const eastGrants = Buffer.concat([
  north("NorthEast", 46, [grant("NorthEast", 1, { district: "East", begin: 100, end: 210 })]),
  delivery("CityUnit", "CityEast", 47, [grant("CityEast", 1, { district: "East", begin: 100, end: 210 })]),
]);
const rights = Buffer.concat([initial, city, eastGrants]);

const programme = {
  requests: [
    request("AssistOne", { priority: 5, assist: "Sign", choices: [choice("AtRiver", 110, "Gallery")] }),
    request("AssistTwo", { priority: 4, assist: "Sign", choices: [choice("AtEast", 150, "EastHall")],
      latest: 220, received: 75 }),
  ],
  bookings: [],
};

async function workspace(roster: Buffer, cutoff: number, output: string, width = 7) {
  const directory = await mkdtemp(join(tmpdir(), "staff-desk-"));
  const local = (name: string) => join(directory, name);
  const json = async (name: string, value: unknown) => writeFile(local(name), JSON.stringify(value) + "\n");
  const manifest = { sources: [
    { label: "Intake", file: "receipts.csv", handover: "handover.json" },
    { label: "Roster", file: "roster.csv" },
  ] };
  const handover = { schema: "screening-handover/1", ...handoverFor(readChunks("Intake", [rights]), cutoff) };
  await Promise.all([
    json("policy.json", policy), json("programme.json", programme), json("manifest.json", manifest),
    json("handover.json", handover), writeFile(local("receipts.csv"), rights),
    writeFile(local("roster.csv"), roster),
  ]);
  const inputs = { policy: local("policy.json"), programme: local("programme.json"),
    manifest: local("manifest.json"), width };
  const report = await issue(inputs, cutoff, local(output));
  return { directory, inputs, local, close: () => rm(directory, { recursive: true, force: true }), report };
}

test("issued reports cite the duty records that prove the interpreter can attend", async t => {
  const roster = north("Roster", 50, [
    duty("AvaRiver", 1, { person: "Ava", district: "River", begin: 90, end: 200 }),
    duty("AvaEast", 1, { person: "Ava", district: "East", begin: 90, end: 210 }),
    duty("BenEast", 1, { person: "Ben", district: "East", begin: 90, end: 210 }),
  ]);
  const work = await workspace(roster, 100, "issued.json");
  t.after(work.close);
  const decision = work.report.report.screenings.find(row => row.id === "AssistTwo")!;
  assert.equal(decision.attempts[0].staff?.selected?.person, "Ben");
  assert.ok(decision.attempts[0].staff?.conflicts?.some(row => row.person === "Ava" && row.reason === "handover_gap"));
  const receipt = await evidence(work.local("issued.json"), work.inputs.manifest, "AssistTwo");
  const texts = receipt.records.map(row => row.text);
  assert.ok(texts.some(text => text.startsWith("DUTY,") && text.includes("Ben")));
  assert.ok(texts.some(text => text.startsWith("DUTY,") && text.includes("Ava")));
  assert.ok(receipt.records.every(row => ["Intake", "Roster"].includes(row.file)));
  const intake = await inspectIntake(work.local("issued.json"), "NorthStudio", "Roster");
  const usage = intake.screenings.find(row => row.request === "AssistTwo")!.usages[0];
  assert.deepEqual(usage.staffSelected, ["NorthStudio/duty/BenEast"]);
  assert.ok(usage.staffReviewed?.includes("NorthStudio/duty/AvaEast"));
});

test("a roster revision that swaps personnel is explained by compare and stays traceable", async t => {
  const firstRoster = north("Roster", 50, [
    duty("AvaRiver", 1, { person: "Ava", district: "River", begin: 90, end: 200 }),
    duty("AvaEast", 1, { person: "Ava", district: "East", begin: 90, end: 210 }),
  ]);
  const first = await workspace(firstRoster, 80, "before.json");
  t.after(first.close);
  const before = first.report.report.screenings.find(row => row.id === "AssistTwo")!;
  assert.equal(before.outcome, "refused");
  assert.equal(before.attempts[0].code, "staff_busy");
  const secondRoster = Buffer.concat([
    firstRoster,
    north("RosterTwo", 90, [duty("BenEast", 1, { person: "Ben", district: "East", begin: 90, end: 210 })]),
  ]);
  const second = await workspace(secondRoster, 100, "after.json", 1);
  t.after(second.close);
  const after = second.report.report.screenings.find(row => row.id === "AssistTwo")!;
  assert.equal(after.outcome, "allocated");
  assert.equal(after.attempts[0].staff?.selected?.person, "Ben");
  const changes = await compare(first.local("before.json"), second.local("after.json"));
  const entry = changes.screenings.find(row => row.id === "AssistTwo")!;
  assert.equal(entry.change, "outcome");
  assert.ok(changes.staffUsage.some(row => row.person === "Ben" && row.before === 0 && row.after === 1));
  assert.ok(changes.intake.some(row => row.receipt === "NorthStudio/RosterTwo" && !row.previous.length));
  const narrow = await evidence(second.local("after.json"), second.inputs.manifest, "AssistTwo");
  assert.ok(narrow.records.some(row => row.text.startsWith("DUTY,") && row.text.includes("Ben")));
});
