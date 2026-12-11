import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pack, readChunks } from "../src/exchange/delivery.js";
import { handoverFor } from "../src/exchange/handover.js";
import { issue, verify } from "../src/reports/archive.js";
import { compare } from "../src/reports/changes.js";
import { evidence } from "../src/reports/evidence.js";
import { inspectIntake } from "../src/reports/intake.js";
import { delivery, grant, policy, request, choice } from "./fixtures.js";

const assistedPolicy = {
  ...policy,
  rooms: [
    ...policy.rooms,
    { id: "RiverAnnex", district: "River", capacity: 40, tracks: ["caption", "main"] },
  ],
  staffing: {
    posts: [{ id: "Captioner", track: "caption", handover: 5 }],
    travel: [{ from: "River", to: "East", minutes: 20 }],
  },
};

const captionGrant = (key: string, district: string) =>
  grant(key, 1, { track: "caption", district, begin: 60, end: 500, count: 20 });
const duty = (key: string, person: string, district: string, version = 1) =>
  ["DUTY", key, String(version), person, "Captioner", district, "60", "500",
    '辅助值班 "随片说明"\n第二行'];

const assisted = (id: string, room: string, start: number) =>
  request(id, { film: "Reeds", edition: "Full", track: "caption", seats: 10, received: 50,
    priority: 3, earliest: 40, latest: 520, choices: [choice(id + "Choice", start, room)] });

async function buildDir(bytes: Buffer, cutoffDuties?: Buffer) {
  const directory = await mkdtemp(join(tmpdir(), "screening-staff-"));
  const local = (name: string) => join(directory, name);
  const json = (name: string, value: unknown) => writeFile(local(name), JSON.stringify(value) + "\n");
  const programme = { requests: [
    assisted("Early", "Gallery", 100),
    assisted("Later", "RiverAnnex", 110),
  ], bookings: [] };
  const all = cutoffDuties ? Buffer.concat([bytes, cutoffDuties]) : bytes;
  const manifest = { sources: [{ label: "Intake", file: "receipts.csv", handover: "handover.json" }] };
  await Promise.all([
    json("policy.json", assistedPolicy),
    json("programme.json", programme),
    json("manifest.json", manifest),
    writeFile(local("receipts.csv"), all),
  ]);
  const handover = handoverFor(readChunks("Intake", [all]), 200);
  await json("handover.json", { schema: "screening-handover/1", ...handover });
  return {
    directory, local, inputs: {
      policy: local("policy.json"), programme: local("programme.json"),
      manifest: local("manifest.json"), width: 7,
    }, close: () => rm(directory, { recursive: true, force: true }),
  };
}

const baseBytes = () => Buffer.concat([
  delivery("NorthStudio", "NorthGrants", 40, [
    captionGrant("NorthRiver", "River"),
  ]),
  delivery("CityUnit", "CityGrants", 41, [
    captionGrant("CityRiver", "River"),
  ]),
  delivery("NorthStudio", "SoloDuty", 42, [duty("AdaDuty", "Ada", "River")]),
]);

test("staffing conflicts, evidence and intake flow through the sealed desk pipeline", async t => {
  const work = await buildDir(baseBytes());
  t.after(work.close);
  const issued = await issue(work.inputs, 200, work.local("period1.json"));
  const report = issued.report;
  const early = report.screenings.find(row => row.id === "Early")!;
  const later = report.screenings.find(row => row.id === "Later")!;
  assert.equal(early.outcome, "allocated");
  assert.equal(early.attempts[0].staff?.selected?.person, "Ada");
  assert.equal(later.outcome, "refused");
  assert.equal(later.attempts[0].code, "staff_busy");
  assert.equal(later.attempts[0].staff?.candidates[0].blockage?.request, "Early");

  // Verification reproduces the staffing decision even at a 1-byte read width.
  const checked = await verify(work.local("period1.json"), { ...work.inputs, width: 1 });
  assert.equal(checked.verified, true);

  // Evidence cites the DUTY record that the decision relied on, byte range intact.
  const receipt = await evidence(work.local("period1.json"), work.inputs.manifest, "Early");
  const dutyRecord = receipt.records.find(row => row.text.startsWith("DUTY,"));
  assert.ok(dutyRecord);
  assert.match(dutyRecord.text, /随片说明/);
  assert.equal(dutyRecord.sha.length, 64);

  // Intake traces the staffing delivery to the screening it staffed and the one it blocked.
  const intake = await inspectIntake(work.local("period1.json"), "NorthStudio", "SoloDuty");
  const touched = intake.screenings.map(row => row.request).sort();
  assert.deepEqual(touched, ["Early", "Later"]);
  const earlyUsage = intake.screenings.find(row => row.request === "Early")!.usages[0];
  assert.equal(earlyUsage.staff?.selected[0], "NorthStudio/duty/AdaDuty");
});

test("a second interpreter in a later handover restores the blocked screening and compares cleanly", async t => {
  const first = await buildDir(baseBytes());
  t.after(first.close);
  await issue(first.inputs, 200, first.local("period1.json"));
  const secondDuty = delivery("NorthStudio", "BackupDuty", 80, [duty("BoDuty", "Bo", "River")]);
  const second = await buildDir(baseBytes(), secondDuty);
  t.after(second.close);
  const issued2 = await issue(second.inputs, 200, second.local("period2.json"));
  const later = issued2.report.screenings.find(row => row.id === "Later")!;
  assert.equal(later.outcome, "allocated");
  assert.equal(later.attempts[0].staff?.selected?.person, "Bo");

  const changes = await compare(first.local("period1.json"), second.local("period2.json"));
  const entry = changes.screenings.find(row => row.id === "Later")!;
  assert.equal(entry.change, "outcome");
  assert.deepEqual(entry.after?.choices, ["available"]);
  assert.ok(changes.intake.some(row => row.receipt === "NorthStudio/BackupDuty"));

  const intake = await inspectIntake(second.local("period2.json"), "NorthStudio", "BackupDuty");
  assert.equal(intake.filings[0].outcome, "applied");
  const laterUsage = intake.screenings.find(row => row.request === "Later")!.usages[0];
  assert.equal(laterUsage.staff?.selected[0], "NorthStudio/duty/BoDuty");
  // The earlier screening kept Ada, so Bo was only a reviewed candidate there.
  const earlyUsage = intake.screenings.find(row => row.request === "Early")!.usages[0];
  assert.deepEqual(earlyUsage.staff?.selected, []);
  assert.ok(earlyUsage.staff?.reviewed.includes("NorthStudio/duty/BoDuty"));
});

test("a cancelled duty reappears as missing coverage and survives report verification", async t => {
  const cancellation = pack({ partner: "NorthStudio", id: "CancelDuty", received: 90 },
    [["CANCEL", "AdaDuty", "2", "duty", "Ada called away"]]);
  const work = await buildDir(baseBytes(), cancellation);
  t.after(work.close);
  const issued = await issue(work.inputs, 200, work.local("period.json"));
  const early = issued.report.screenings.find(row => row.id === "Early")!;
  assert.equal(early.outcome, "refused");
  assert.equal(early.attempts[0].code, "staff_unavailable");
  assert.equal(early.attempts[0].staff?.reason, "no_duty");
  const checked = await verify(work.local("period.json"), { ...work.inputs, width: 3 });
  assert.equal(checked.verified, true);
});
