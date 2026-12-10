import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readChunks } from "../src/exchange/delivery.js";
import { handoverFor } from "../src/exchange/handover.js";
import { issue, verify } from "../src/reports/archive.js";
import { evidence } from "../src/reports/evidence.js";
import { compare } from "../src/reports/changes.js";
import { inspectIntake } from "../src/reports/intake.js";
import { fixture } from "./fixtures.js";
import {
  choice, city, delivery, duty, grant, initial, policy, request,
} from "./fixtures.js";

async function staffWorkspace() {
  const directory = await mkdtemp(join(tmpdir(), "screening-accept-"));
  const local = (name: string) => join(directory, name);
  const json = async (name: string, value: unknown) => writeFile(local(name), JSON.stringify(value) + "\n");
  const north = (id: string, received: number, rows: string[][]) => delivery("NorthStudio", id, received, rows);
  const rights = Buffer.concat([
    initial, city,
    north("NorthEast", 46, [grant("NorthEast", 1, { district: "East", begin: 100, end: 210 })]),
    delivery("CityUnit", "CityEast", 47, [grant("CityEast", 1, { district: "East", begin: 100, end: 210 })]),
  ]);
  const programme = {
    requests: [
      request("AssistOne", { priority: 5, assist: "Sign", choices: [choice("AtRiver", 110, "Gallery")] }),
      request("AssistTwo", { priority: 4, assist: "Sign", latest: 220, received: 75,
        choices: [choice("AtEast", 150, "EastHall")] }),
    ],
    bookings: [],
  };
  const manifest = { sources: [
    { label: "Intake", file: "receipts.csv", handover: "handover.json" },
    { label: "Roster", file: "roster.csv" },
  ] };
  const base = {
    policy: local("policy.json"), programme: local("programme.json"),
    manifest: local("manifest.json"), width: 1,
  };
  async function build(roster: Buffer, cutoff: number, output: string, width = 1) {
    const handover = { schema: "screening-handover/1", ...handoverFor(readChunks("Intake", [rights]), cutoff) };
    await Promise.all([
      json("policy.json", policy), json("programme.json", programme), json("manifest.json", manifest),
      json("handover.json", handover), writeFile(local("receipts.csv"), rights),
      writeFile(local("roster.csv"), roster),
    ]);
    const issued = await issue({ ...base, width }, cutoff, local(output));
    return { issued, inputs: { ...base, width } };
  }
  return { directory, local, build, close: () => rm(directory, { recursive: true, force: true }) };
}

const work = await fixture();
const staff = await staffWorkspace();
try {
  const before = work.local("at-85.json");
  const after = work.local("at-100.json");
  const early = await issue({ ...work.inputs, width: 1 }, 85, before);
  const later = await issue({ ...work.inputs, width: 7 }, 100, after);
  assert.equal(early.report.screenings[0].selected, "Afternoon");
  assert.equal(later.report.screenings[0].selected, "Morning");
  assert.deepEqual(later.report.summary.counts, { allocated: 2, refused: 0, received_later: 0 });
  assert.equal((await verify(before, work.inputs)).verified, true);
  assert.equal((await verify(after, work.inputs)).verified, true);
  const citation = await evidence(after, work.inputs.manifest, "First");
  assert.equal(citation.records.length, 2);
  assert.match(citation.records[0].text, /首映/);
  const change = await compare(before, after);
  const cancellation = await inspectIntake(after, "NorthStudio", "Withdraw");
  assert.deepEqual(change.screenings.map(row => row.change), ["slot", "outcome"]);
  assert.equal(cancellation.filings[0].prior?.delivery, "Notice");

  const north = (id: string, received: number, rows: string[][]) => delivery("NorthStudio", id, received, rows);
  const firstRoster = north("Roster", 50, [
    duty("AvaRiver", 1, { person: "Ava", district: "River", begin: 90, end: 200 }),
    duty("AvaEast", 1, { person: "Ava", district: "East", begin: 90, end: 210 }),
  ]);
  const first = await staff.build(firstRoster, 80, "staff-before.json", 1);
  const refused = first.issued.report.screenings.find(row => row.id === "AssistTwo")!;
  assert.equal(refused.outcome, "refused");
  assert.equal(refused.attempts[0].code, "staff_busy");
  const secondRoster = Buffer.concat([
    firstRoster,
    north("RosterTwo", 90, [duty("BenEast", 1, { person: "Ben", district: "East", begin: 90, end: 210 })]),
  ]);
  const second = await staff.build(secondRoster, 100, "staff-after.json", 3);
  const swapped = second.issued.report.screenings.find(row => row.id === "AssistTwo")!;
  assert.equal(swapped.attempts[0].staff?.selected?.person, "Ben");
  assert.equal((await verify(staff.local("staff-after.json"), second.inputs)).verified, true);
  const staffChange = await compare(staff.local("staff-before.json"), staff.local("staff-after.json"));
  assert.equal(staffChange.screenings.find(row => row.id === "AssistTwo")?.change, "outcome");
  assert.ok(staffChange.staffUsage.some(row => row.person === "Ben" && row.before === 0 && row.after === 1));
  const dutyEvidence = await evidence(staff.local("staff-after.json"), second.inputs.manifest, "AssistTwo");
  assert.ok(dutyEvidence.records.some(row => row.text.startsWith("DUTY,") && row.text.includes("Ben")));
  const rosterIntake = await inspectIntake(staff.local("staff-after.json"), "NorthStudio", "RosterTwo");
  assert.equal(rosterIntake.filings[0].outcome, "applied");
  assert.deepEqual(rosterIntake.screenings[0].usages[0].staffSelected, ["NorthStudio/duty/BenEast"]);

  console.log(JSON.stringify({
    festival: early.report.festival,
    firstIssue: { cutoff: 85, selection: early.report.screenings[0].selected },
    secondIssue: { cutoff: 100, selection: later.report.screenings[0].selected },
    verified: true, differences: change.screenings.map(row => row.change), citations: citation.records.length,
    staffSwap: {
      before: refused.attempts[0].code,
      after: swapped.attempts[0].staff?.selected?.person,
      evidence: dutyEvidence.records.filter(row => row.text.startsWith("DUTY,")).length,
    },
  }));
} finally {
  await work.close();
  await staff.close();
}
