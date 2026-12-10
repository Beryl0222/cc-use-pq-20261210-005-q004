import assert from "node:assert/strict";
import { test } from "node:test";
import { readChunks } from "../src/exchange/delivery.js";
import { readPolicy } from "../src/rights/catalogue.js";
import { replay } from "../src/rights/register.js";
import { allocate } from "../src/screening/allocate.js";
import { readProgramme } from "../src/screening/requests.js";
import {
  cancelDuty, choice, city, delivery, duty, grant, initial, pause, policy, request, withdrawal,
} from "./fixtures.js";

const catalogue = readPolicy(policy);
const source = (name: string, ...bytes: Buffer[]) => readChunks(name, bytes);
const north = (id: string, received: number, rows: string[][]) => delivery("NorthStudio", id, received, rows);
const eastGrants = Buffer.concat([
  north("EastOne", 46, [grant("NorthEast", 1, { district: "East", begin: 100, end: 210 })]),
  delivery("CityUnit", "CityEast", 47, [grant("CityEast", 1, { district: "East", begin: 100, end: 210 })]),
]);
const rights = Buffer.concat([
  initial, north("NorthSmall", 41, [grant("NorthSmall", 1, { seats: 16, count: 5 })]),
  city, pause, withdrawal, eastGrants,
]);

function run(requests: ReturnType<typeof request>[], roster: Buffer, cutoff = 100) {
  const programme = readProgramme({ requests, bookings: [] }, catalogue);
  const registry = replay(catalogue, [source("Intake", rights), source("Roster", roster)], cutoff);
  return { programme, registry, answers: allocate(catalogue, programme, registry, cutoff) };
}

test("one interpreter cannot cover two parallel assisted screenings and candidates explain who is busy", () => {
  const roster = north("RosterParallel", 50, [duty("AvaDuty", 1, { person: "Ava", begin: 90, end: 200 })]);
  const { answers } = run([
    request("First", { priority: 5, assist: "Sign", choices: [choice("Morning", 110, "Gallery")] }),
    request("Second", { priority: 4, assist: "Sign", choices: [choice("Parallel", 112, "SmallHall")] }),
  ], roster);
  const [first, second] = answers.decisions;
  assert.equal(first.outcome, "allocated");
  assert.equal(first.selected, "Morning");
  assert.equal(first.attempts[0].staff?.selected?.person, "Ava");
  assert.equal(second.outcome, "refused");
  const staff = second.attempts[0].staff!;
  assert.equal(second.attempts[0].code, "staff_busy");
  assert.equal(staff.reason, "window");
  assert.equal(staff.selected, undefined);
  const conflict = staff.conflicts![0];
  assert.deepEqual([conflict.person, conflict.reason, conflict.blocking], ["Ava", "overlap", "First"]);
  assert.equal(staff.candidates[0].reference, "NorthStudio/duty/AvaDuty");
  assert.deepEqual(answers.staffUsage, [{ person: "Ava", count: 1 }]);
});

test("back-to-back duties need both handover and inter-district travel inside the interval", () => {
  const roster = Buffer.concat([
    north("RosterTravel", 50, [
      duty("AvaRiver", 1, { person: "Ava", district: "River", begin: 90, end: 200 }),
      duty("AvaEast", 1, { person: "Ava", district: "East", begin: 90, end: 210 }),
      duty("BenEast", 1, { person: "Ben", district: "East", begin: 90, end: 210 }),
    ]),
  ]);
  const build = (aStart: number, bStart: number) => run([
    request("RiverShow", { priority: 5, assist: "Sign", choices: [choice("AtRiver", aStart, "Gallery")] }),
    request("EastShow", { priority: 4, assist: "Sign", latest: 220,
      choices: [choice("AtEast", bStart, "EastHall")] }),
  ], roster);
  const tight = build(100, 150);
  assert.equal(tight.answers.decisions[0].attempts[0].staff?.selected?.person, "Ava");
  const blocked = tight.answers.decisions[1].attempts[0].staff!;
  assert.equal(tight.answers.decisions[1].outcome, "allocated");
  const gap = blocked.conflicts!.find(row => row.person === "Ava")!;
  assert.equal(gap.reason, "handover_gap");
  assert.equal(gap.travel, 15);
  assert.equal(gap.handover, 10);
  assert.equal(gap.need, 25);
  assert.equal(gap.have, 10);
  assert.equal(blocked.selected?.person, "Ben");
  const workable = build(100, 165);
  const east = workable.answers.decisions[1].attempts[0].staff!;
  assert.equal(workable.answers.decisions[1].outcome, "allocated");
  assert.equal(east.selected?.person, "Ava");
  assert.equal(east.conflicts, undefined);
  const solo = run([
    request("RiverShow", { priority: 5, assist: "Sign", choices: [choice("AtRiver", 100, "Gallery")] }),
    request("EastShow", { priority: 4, assist: "Sign", choices: [choice("AtEast", 150, "EastHall")] }),
  ], north("RosterSoloTravel", 50, [
    duty("AvaRiver", 1, { person: "Ava", district: "River", begin: 90, end: 200 }),
    duty("AvaEast", 1, { person: "Ava", district: "East", begin: 90, end: 210 }),
  ]));
  assert.equal(solo.answers.decisions[1].attempts[0].code, "staff_busy");
  assert.equal(solo.answers.decisions[1].attempts[0].staff?.reason, "window");
});

test("same-district handover still applies and the door buffer widens both coverage ends", () => {
  const roster = north("RosterHandover", 50, [duty("AvaDuty", 1, { person: "Ava", begin: 90, end: 190 })]);
  const { answers } = run([
    request("One", { priority: 5, assist: "Sign", choices: [choice("First", 100, "Gallery")] }),
    request("Two", { priority: 4, assist: "Sign", choices: [choice("Next", 145, "SmallHall")] }),
  ], roster);
  const second = answers.decisions[1];
  assert.equal(second.attempts[0].code, "staff_busy");
  const gap = second.attempts[0].staff!.conflicts![0];
  assert.deepEqual([gap.reason, gap.travel, gap.handover, gap.need, gap.have], ["handover_gap", 0, 10, 10, 5]);
  const tightWindow = run([
    request("Edge", { assist: "Sign", choices: [choice("Late", 145)] }),
  ], north("Short", 51, [duty("AvaDuty", 1, { person: "Ava", begin: 100, end: 179 })]));
  assert.equal(tightWindow.answers.decisions[0].attempts[0].code, "staff_busy");
  assert.equal(tightWindow.answers.decisions[0].attempts[0].staff?.visit.end, 180);
  const exact = run([
    request("Edge", { assist: "Sign", choices: [choice("Late", 145)] }),
  ], north("Exact", 51, [duty("AvaDuty", 1, { person: "Ava", begin: 100, end: 180 })]));
  assert.equal(exact.answers.decisions[0].outcome, "allocated");
});

test("missing roster and narrow availability report distinct staff causes", () => {
  const missing = run([
    request("Solo", { assist: "Sign", choices: [choice("Only", 110)] }),
  ], north("OtherPost", 50, [duty("Else", 1, { person: "Ava", post: "Other" })]));
  const attempt = missing.answers.decisions[0].attempts[0];
  assert.equal(attempt.code, "staff_missing");
  assert.equal(attempt.staff?.reason, "missing");
  assert.deepEqual(attempt.staff?.candidates, []);
  const early = run([
    request("LateShow", { assist: "Sign", choices: [choice("Late", 160)] }),
  ], north("Early", 50, [duty("AvaDuty", 1, { person: "Ava", begin: 90, end: 160 })]));
  assert.equal(early.answers.decisions[0].attempts[0].staff?.reason, "window");
  assert.equal(early.answers.decisions[0].attempts[0].staff?.candidates[0].person, "Ava");
});

test("duty revisions, cancellations and incomplete deliveries follow the same registry rules as grants", () => {
  const cancelled = north("Cancel", 60, [
    duty("AvaDuty", 2, { person: "Ava", begin: 95, end: 205 }),
    cancelDuty("AvaDuty", 3),
  ]);
  const registry = replay(catalogue, [source("Roster", north("Roster", 50, [duty("AvaDuty", 1)]), cancelled)], 100);
  assert.deepEqual(registry.decisions.map(row => row.outcome), ["applied", "revised", "cancelled"]);
  assert.deepEqual(registry.duties, []);
  const truncated = Buffer.from(north("Broken", 55, [duty("AvaDuty", 1)]).toString().split("CLOSE")[0]);
  const guarded = replay(catalogue, [source("Roster", truncated, north("Roster", 50, [duty("AvaDuty", 1)]))], 100);
  assert.equal(guarded.sources[0].status, "unclosed");
  assert.deepEqual(guarded.duties.map(row => row.origin.delivery), ["Roster"]);
  const restored = replay(catalogue, [source("Roster", truncated, north("Roster", 50, [duty("AvaDuty", 1)]), cancelled)], 100);
  assert.deepEqual(restored.duties, []);
});

test("unregistered posts and districts are refused even when the delivery closes cleanly", () => {
  const badPost = north("BadPost", 50, [duty("BadPost", 1, { person: "Ava", post: "Unknown" })]);
  const badDistrict = north("BadDistrict", 51, [duty("BadDistrict", 1, { person: "Ava", district: "South" })]);
  const registry = replay(catalogue, [source("Roster", badPost, badDistrict)], 100);
  assert.deepEqual(registry.decisions.map(row => row.detail), ["duty post is unregistered", "district is unregistered"]);
  assert.deepEqual(registry.duties, []);
  assert.throws(() => readProgramme({ requests: [request("X", { assist: "Unknown" })] , bookings: [] }, catalogue),
    /assist post is unregistered/);
});

test("duty notes keep quoted multi-line text through parsing and evidence stays traceable", () => {
  const note = '多行\n"引号", 逗号';
  const roster = north("RosterNote", 50, [duty("AvaDuty", 1, { person: "Ava", note })]);
  const parsed = readChunks("Roster", [roster]);
  assert.equal(parsed.deliveries[0].entries[0].cells.at(-1), note);
  const { registry, answers } = run([
    request("First", { assist: "Sign", choices: [choice("Morning", 110)] }),
  ], roster);
  assert.equal(registry.duties[0].note, note);
  assert.equal(answers.decisions[0].attempts[0].staff?.selected?.origin.delivery, "RosterNote");
});
